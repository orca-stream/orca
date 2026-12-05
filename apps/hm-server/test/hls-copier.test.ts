import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { UrlGuard } from "../src/application/ports.ts";
import { PermanentError } from "../src/domain/errors.ts";
import {
  alignWebVtt,
  firstPtsSeconds,
  HlsCopier,
  localMediaPlaylist,
  parseAttributes,
  repairWebVtt,
} from "../src/infrastructure/download/hls-copier.ts";

const CDN = "https://cdn.example/hls";
const allowAll: UrlGuard = { assertUrl: async (url) => new URL(url) };

const MASTER = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Español",LANGUAGE="es",DEFAULT=YES,URI="a-es.m3u8?t=1"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="a-en.m3u8?t=1"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="other",NAME="Other",LANGUAGE="fr",URI="a-fr.m3u8?t=1"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Español",LANGUAGE="es",URI="s-es.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,AUDIO="aud",SUBTITLES="subs"
v480.m3u8?t=1
#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,AUDIO="aud",SUBTITLES="subs"
v720.m3u8?t=1
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="subs"
v1080.m3u8?t=1
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=50000,URI="iframes.m3u8"
`;

const media = (prefix: string, count: number, extension = "ts") =>
  [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    ...Array.from({ length: count }, (_, i) => [
      "#EXTINF:10.0,",
      `${prefix}-${i}.${extension}?t=1`,
    ]).flat(),
    "#EXT-X-ENDLIST",
  ].join("\n");

/** A CDN answering from a map; anything else is a 404. Remembers what was asked. */
function fakeCdn(
  files: Record<string, string | Uint8Array>,
  options: { failOnce?: Set<string>; delayMs?: number } = {},
) {
  const asked: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    const key = url.pathname.replace("/hls/", "");
    asked.push(key);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 0));
      if (options.failOnce?.delete(key)) return new Response("busy", { status: 502 });
      const body = files[key];
      return body === undefined
        ? new Response("missing", { status: 404 })
        : new Response(body, { status: 200 });
    } finally {
      inFlight--;
    }
  }) as typeof fetch;
  return { fetchImpl, asked, maxInFlight: () => maxInFlight };
}

/**
 * One MPEG-TS packet: a PES header with this PTS (90 kHz) when `pts` is given, else a table (no PES).
 */
function tsPacket(pts?: number): Uint8Array {
  const packet = new Uint8Array(188).fill(0xff);
  packet.set([0x47, 0x40, pts === undefined ? 0x00 : 0x100 >> 8, 0x10]);
  if (pts === undefined) {
    packet.set([0x00, 0x00, 0xb0, 0x0d], 4);
    return packet;
  }
  packet.set([0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05], 4);
  packet.set(
    [
      0x21 | (Math.floor(pts / 2 ** 30) << 1),
      (pts >> 22) & 0xff,
      (((pts >> 15) & 0x7f) << 1) | 1,
      (pts >> 7) & 0xff,
      ((pts & 0x7f) << 1) | 1,
    ],
    13,
  );
  return packet;
}

const tsSegment = (...packets: Uint8Array[]) => {
  const out = new Uint8Array(packets.length * 188);
  packets.forEach((packet, i) => out.set(packet, i * 188));
  return out;
};

const library: Record<string, string | Uint8Array> = {
  "master.m3u8": MASTER,
  "v480.m3u8": media("v480", 2),
  "v720.m3u8": media("v720", 3),
  "v1080.m3u8": media("v1080", 2),
  "a-es.m3u8": media("aes", 3, "aac"),
  "a-en.m3u8": media("aen", 3, "aac"),
  "a-fr.m3u8": media("afr", 3, "aac"),
  "s-es.m3u8": media("ses", 1, "vtt"),
  ...Object.fromEntries(
    ["v480", "v720", "v1080", "aes", "aen", "afr"].flatMap((prefix) =>
      [0, 1, 2].map((i) => [
        `${prefix}-${i}.${prefix.startsWith("a") ? "aac" : "ts"}`,
        `${prefix}${i}`,
      ]),
    ),
  ),
  "ses-0.vtt": "WEBVTT\n",
};

const source = {
  kind: "hls" as const,
  url: `${CDN}/master.m3u8?t=1`,
  headers: { Referer: "https://player.example/", "Sec-Fetch-Mode": "cors" },
};

function context(maxHeight?: number) {
  const progress: { bytes: number; fraction?: number }[] = [];
  return {
    signal: new AbortController().signal,
    ...(maxHeight !== undefined ? { prefs: { maxHeight } } : {}),
    onProgress: (p: { bytes: number; fraction?: number }) => void progress.push(p),
    progress,
  };
}

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "hm-hls-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("HLS playlists", () => {
  it("reads attributes, quoted commas included", () => {
    const attributes = parseAttributes('TYPE=AUDIO,NAME="Latino, dual",URI="a.m3u8"');
    expect(Object.fromEntries(attributes)).toEqual({
      TYPE: "AUDIO",
      NAME: "Latino, dual",
      URI: "a.m3u8",
    });
  });

  it("names local files for segments, AES keys and init sections, and drops what points elsewhere", () => {
    const local = localMediaPlaylist(
      [
        "#EXTM3U",
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k?id=1",IV=0x01',
        "#EXTINF:4,",
        "seg-1.jpg",
        '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="next.m4s"',
        "#EXTINF:4,",
        "/abs/seg-2.m4s",
        "#EXT-X-ENDLIST",
      ].join("\n"),
      `${CDN}/v/index.m3u8`,
      "/copy/v",
      ".ts",
    );
    expect(local?.text).toBe(
      [
        "#EXTM3U",
        '#EXT-X-MAP:URI="init0.mp4"',
        '#EXT-X-KEY:METHOD=AES-128,URI="key0.key",IV=0x01',
        "#EXTINF:4,",
        // A disguised extension is not kept.
        "00000.ts",
        "#EXTINF:4,",
        "00001.m4s",
        "#EXT-X-ENDLIST",
        "",
      ].join("\n"),
    );
    expect(local?.files.map((file) => file.url)).toEqual([
      `${CDN}/v/init.mp4`,
      "https://keys.example/k?id=1",
      `${CDN}/v/seg-1.jpg`,
      "https://cdn.example/abs/seg-2.m4s",
    ]);
  });

  it.each([
    ["a live playlist", "#EXTM3U\n#EXTINF:4,\na.ts\n"],
    ["byte ranges", "#EXTM3U\n#EXT-X-BYTERANGE:100@0\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n"],
    [
      "SAMPLE-AES",
      '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n',
    ],
  ])("cannot copy %s", (_name, text) => {
    expect(localMediaPlaylist(text, `${CDN}/x.m3u8`, "/copy/v", ".ts")).toBeNull();
  });
});

describe("WebVTT alignment", () => {
  // Measured on a real stream: the video's first frame at PTS 137261 (1.525 s), every cue 1.5 s
  // early in the .srt ffmpeg wrote, because it ignores this header.
  const segment = [
    "WEBVTT",
    "X-TIMESTAMP-MAP=MPEGTS:137261,LOCAL:00:00:00.000",
    "",
    "00:32.689 --> 00:34.010",
    "Two minutes left.",
    "",
    "19:29.180 --> 19:30.020 align:middle line:90%",
    "What?",
    "",
    "1:02:03.000 --> 1:02:04.500",
    "<00:01.000>karaoke",
    "",
  ].join("\n");

  it("moves every cue onto the video's clock and says so in the header", () => {
    const aligned = alignWebVtt(segment);
    expect(aligned).not.toContain("MPEGTS:137261");
    expect(aligned.startsWith("WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n")).toBe(
      true,
    );
    expect(aligned).toContain("00:00:34.214 --> 00:00:35.535\nTwo minutes left.");
    // Cue settings stay as they were.
    expect(aligned).toContain("00:19:30.705 --> 00:19:31.545 align:middle line:90%\nWhat?");
    expect(aligned).toContain("01:02:04.525 --> 01:02:06.025");
    expect(aligned).toContain("<00:00:02.525>karaoke");
  });

  it("counts LOCAL against MPEGTS, and leaves alone what has no map", () => {
    const later = segment.replace("LOCAL:00:00:00.000", "LOCAL:00:00:10.000");
    expect(alignWebVtt(later)).toContain("00:00:24.214 --> 00:00:25.535");
    const plain = "WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n";
    expect(alignWebVtt(plain)).toBe(plain);
    // Aligning twice is aligning once: a resumed copy rewrites nothing.
    expect(alignWebVtt(alignWebVtt(segment))).toBe(alignWebVtt(segment));
    expect(alignWebVtt(alignWebVtt(segment), 1.4)).toBe(alignWebVtt(segment));
  });

  it("counts the cues of a segment without a map from the stream's start", () => {
    // Measured on a real stream: no map, audio from PTS 126000 (1.4 s), and the cues land on the
    // pauses in the audio only once moved by it.
    const plain = "WEBVTT\n\n00:02.310 --> 00:04.650\nMagna!\n";
    const aligned = alignWebVtt(plain, 1.4);
    expect(aligned).toBe(
      "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:03.710 --> 00:00:06.050\nMagna!\n",
    );
    expect(alignWebVtt(aligned, 1.4)).toBe(aligned);
    expect(alignWebVtt(plain, 0)).toBe(plain);
    expect(alignWebVtt("not a subtitle", 1.4)).toBe("not a subtitle");
  });

  it("does not take a map that only appears in a cue's text", () => {
    const inCue =
      "WEBVTT\n\n00:01.000 --> 00:02.000\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00.000\n";
    expect(alignWebVtt(inCue)).toBe(inCue);
  });
});

describe("WebVTT repair", () => {
  // Shaped like a real track converted from ASS: a sign's lines split by a blank line, which left
  // its last two lines in a block of their own, and ffmpeg dropped every cue after it.
  const cut = [
    "WEBVTT",
    "X-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00.000",
    "",
    "05:57.210 --> 05:59.960",
    "<i>Or… um…?</i>",
    "",
    "06:03.670 --> 06:05.510",
    "<b>m 0 0 l 100 0 100 100 0 100</b>",
    "",
    "06:03.670 --> 06:05.510",
    "<b></b>Message\\h\\h\\h\\h\\hNow",
    "",
    "",
    "Sora",
    "I'm off to Lisbon",
    "",
    "06:04.300 --> 06:05.510",
    "<i>To Lisbon!</i>",
    "",
    "06:14.440 --> 06:17.220",
    "Looks like you two get along.",
    "",
  ].join("\n");

  it("puts the lines a blank line cut off back into their cue, and drops what ASS leaves behind", () => {
    expect(repairWebVtt(cut)).toBe(
      [
        "WEBVTT",
        "X-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00.000",
        "",
        "05:57.210 --> 05:59.960",
        "<i>Or… um…?</i>",
        "",
        "06:03.670 --> 06:05.510",
        "<b></b>Message Now",
        "Sora",
        "I'm off to Lisbon",
        "",
        "06:04.300 --> 06:05.510",
        "<i>To Lisbon!</i>",
        "",
        "06:14.440 --> 06:17.220",
        "Looks like you two get along.",
        "",
      ].join("\n"),
    );
  });

  it("keeps identifiers, notes and the text of a cue that also draws, and drops what cannot be placed", () => {
    const text = [
      "WEBVTT",
      "",
      "Stray line before any cue",
      "",
      "NOTE converted from ASS",
      "",
      "intro",
      "00:01.000 --> 00:02.000 line:90%",
      "{m 0 0 l 1 1} is not a drawing",
      "<b>m -10 -10 l 180 -10 l 180 70 l -10 70</b>",
      "Sign text",
      "",
      "00:03.000 --> 4.000",
      "Broken timing",
      "",
      "1:00:05.000 --> 1:00:06.000",
      "Last",
    ].join("\r\n");
    expect(repairWebVtt(text)).toBe(
      [
        "WEBVTT",
        "",
        "NOTE converted from ASS",
        "",
        "intro",
        "00:01.000 --> 00:02.000 line:90%",
        "{m 0 0 l 1 1} is not a drawing",
        "Sign text",
        "",
        "1:00:05.000 --> 1:00:06.000",
        "Last",
        "",
      ].join("\n"),
    );
  });

  it("leaves alone what needs nothing, so repairing twice is repairing once", () => {
    const clean = "WEBVTT\r\n\r\n00:01.000 --> 00:02.000\r\nHi\r\n";
    expect(repairWebVtt(clean)).toBe(clean);
    // A byte order mark before the header is still WebVTT.
    expect(repairWebVtt(`\uFEFF${cut}`)).toBe(`\uFEFF${repairWebVtt(cut)}`);
    expect(repairWebVtt("not a subtitle\n\nfoo")).toBe("not a subtitle\n\nfoo");
    expect(repairWebVtt(repairWebVtt(cut))).toBe(repairWebVtt(cut));
    // Aligned after repairing, as the copier does: the cues move, the repair holds.
    expect(alignWebVtt(repairWebVtt(cut))).toContain(
      "00:06:05.070 --> 00:06:06.910\n<b></b>Message Now\nSora\nI'm off to Lisbon",
    );
  });

  describe.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)(
    "with the real ffmpeg (opt-in: needs ffmpeg)",
    () => {
      /** How many cues ffmpeg writes to an .srt from this WebVTT, as H&M runs it. */
      async function srtCues(vtt: string): Promise<number> {
        let count = 0;
        await withDir(async (dir) => {
          await writeFile(join(dir, "in.vtt"), vtt);
          const run = spawnSync("ffmpeg", [
            ...["-hide_banner", "-loglevel", "error", "-i", join(dir, "in.vtt")],
            ...["-c:s", "srt", "-f", "srt", "-y", join(dir, "out.srt")],
          ]);
          expect(run.status).toBe(0);
          count = (await readFile(join(dir, "out.srt"), "utf8")).match(/ --> /g)?.length ?? 0;
        });
        return count;
      }

      it("stops at the stray block and loses every cue after it, unless repaired", async () => {
        // The file as the site serves it: the three cues before the stray block, then nothing,
        // and ffmpeg still exits with 0.
        expect(await srtCues(cut)).toBe(3);
        expect(await srtCues(repairWebVtt(cut))).toBe(4);
      });
    },
  );
});

describe("MPEG-TS start", () => {
  it("is the earliest PTS of the segment, tables and later frames aside", () => {
    const segment = tsSegment(tsPacket(), tsPacket(133513), tsPacket(126000), tsPacket(137266));
    expect(firstPtsSeconds(segment)).toBeCloseTo(1.4, 6);
    // Beyond 2^32 / 2 the top bit counts too.
    expect(firstPtsSeconds(tsSegment(tsPacket(2 ** 32 + 90_000)))).toBeCloseTo(
      2 ** 32 / 90_000 + 1,
      6,
    );
  });

  it("is unknown for what is not a transport stream", () => {
    expect(firstPtsSeconds(new TextEncoder().encode("aen2"))).toBeUndefined();
    expect(firstPtsSeconds(tsSegment(tsPacket()))).toBeUndefined();
    expect(firstPtsSeconds(new Uint8Array())).toBeUndefined();
  });
});

describe("HlsCopier", () => {
  it("copies the tallest variant that fits, its audio and subtitles, and writes playlists that read them", async () => {
    await withDir(async (dir) => {
      const cdn = fakeCdn(library);
      const copier = new HlsCopier({ userAgent: "x", guard: allowAll, fetch: cdn.fetchImpl });
      const ctx = context(720);
      const entry = await copier.copy(source, dir, ctx);

      expect(entry).toBe(join(dir, "master.m3u8"));
      const master = await readFile(entry as string, "utf8");
      expect(master).toContain('LANGUAGE="es",DEFAULT=YES,URI="r0/index.m3u8"');
      expect(master).toContain('LANGUAGE="en",URI="r1/index.m3u8"');
      expect(master).toContain(
        'TYPE=SUBTITLES,GROUP-ID="subs",NAME="Español",LANGUAGE="es",URI="r2/index.m3u8"',
      );
      expect(master).toMatch(/RESOLUTION=1280x720.*\nv\/index\.m3u8\n$/);
      // Nothing in it still points at the network.
      expect(master).not.toMatch(/https?:|a-fr|iframes|v1080|v480/);
      expect(await readFile(join(dir, "v", "index.m3u8"), "utf8")).toContain("00002.ts");
      expect(await readFile(join(dir, "v", "00001.ts"), "utf8")).toBe("v7201");
      expect(await readFile(join(dir, "r1", "00002.aac"), "utf8")).toBe("aen2");
      expect(await readFile(join(dir, "r2", "00000.vtt"), "utf8")).toBe("WEBVTT\n");
      // The other variants and the other group's audio are never fetched.
      expect(cdn.asked.filter((key) => /v480|v1080|afr/.test(key))).toEqual([]);
      expect(ctx.progress.at(-1)?.fraction).toBe(1);
    });
  });

  it("aligns the subtitle segments it copied to the video", async () => {
    await withDir(async (dir) => {
      const cdn = fakeCdn({
        ...library,
        "ses-0.vtt":
          "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:01.000 --> 00:02.000\nHi\n",
      });
      const copier = new HlsCopier({ userAgent: "x", guard: allowAll, fetch: cdn.fetchImpl });
      await copier.copy(source, dir, context(720));
      expect(await readFile(join(dir, "r2", "00000.vtt"), "utf8")).toBe(
        "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:11.000 --> 00:00:12.000\nHi\n",
      );
      // Audio and video segments are never read as subtitles.
      expect(await readFile(join(dir, "r1", "00002.aac"), "utf8")).toBe("aen2");
    });
  });

  it("repairs the subtitle segments it copied, so that ffmpeg reads them to the end", async () => {
    await withDir(async (dir) => {
      const cdn = fakeCdn({
        ...library,
        "ses-0.vtt":
          "WEBVTT\n\n00:01.000 --> 00:02.000\nA sign\n\n\nits second line\n\n00:03.000 --> 00:04.000\nNext\n",
      });
      const copier = new HlsCopier({ userAgent: "x", guard: allowAll, fetch: cdn.fetchImpl });
      await copier.copy(source, dir, context(720));
      expect(await readFile(join(dir, "r2", "00000.vtt"), "utf8")).toBe(
        "WEBVTT\n\n00:01.000 --> 00:02.000\nA sign\nits second line\n\n00:03.000 --> 00:04.000\nNext\n",
      );
    });
  });

  it("moves subtitles without a map by where the video and audio start", async () => {
    await withDir(async (dir) => {
      const cdn = fakeCdn({
        ...library,
        "v720-0.ts": tsSegment(tsPacket(), tsPacket(133513)),
        "aes-0.aac": tsSegment(tsPacket(126000)),
        "ses-0.vtt": "WEBVTT\n\n00:02.310 --> 00:04.650\nMagna!\n",
      });
      const copier = new HlsCopier({ userAgent: "x", guard: allowAll, fetch: cdn.fetchImpl });
      await copier.copy(source, dir, context(720));
      expect(await readFile(join(dir, "r2", "00000.vtt"), "utf8")).toContain(
        "00:00:03.710 --> 00:00:06.050\nMagna!",
      );
    });
  });

  it("takes the shortest variant when none fits, and the tallest when nothing is asked", async () => {
    await withDir(async (dir) => {
      const cdn = fakeCdn(library);
      const copier = new HlsCopier({ userAgent: "x", guard: allowAll, fetch: cdn.fetchImpl });
      await copier.copy(source, join(dir, "a"), context(360));
      expect(await readFile(join(dir, "a", "v", "00000.ts"), "utf8")).toBe("v4800");
      await copier.copy(source, join(dir, "b"), context());
      expect(await readFile(join(dir, "b", "v", "00000.ts"), "utf8")).toBe("v10800");
    });
  });

  it("sends the player's referer, never headers a page could use to steer the request", async () => {
    await withDir(async (dir) => {
      const seen: Record<string, string>[] = [];
      const cdn = fakeCdn(library);
      const fetchImpl = ((input: string | URL, init?: RequestInit) => {
        seen.push(init?.headers as Record<string, string>);
        return cdn.fetchImpl(input, init);
      }) as typeof fetch;
      const copier = new HlsCopier({ userAgent: "OrcaHM/test", guard: allowAll, fetch: fetchImpl });
      await copier.copy(source, dir, context(720));
      expect(seen[0]).toEqual({ "user-agent": "OrcaHM/test", referer: "https://player.example/" });
    });
  });

  it("sends the player's own token on every request, but no header that could steer one", async () => {
    await withDir(async (dir) => {
      const seen: Record<string, string>[] = [];
      const cdn = fakeCdn(library);
      // A CDN that answers 403 to every playlist, segment or key asked for without the token.
      const fetchImpl = ((input: string | URL, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        seen.push(headers);
        return headers["x-playback"] === "t1"
          ? cdn.fetchImpl(input, init)
          : Promise.resolve(new Response("forbidden", { status: 403 }));
      }) as typeof fetch;
      const copier = new HlsCopier({ userAgent: "OrcaHM/test", guard: allowAll, fetch: fetchImpl });
      await copier.copy(
        {
          ...source,
          headers: {
            ...source.headers,
            "X-Playback": "t1",
            "X-Forwarded-For": "1.2.3.4",
            "X-Original-URL": "/admin",
          },
        },
        dir,
        context(720),
      );
      expect(seen.length).toBeGreaterThan(3);
      for (const headers of seen) {
        expect(headers).toEqual({
          "user-agent": "OrcaHM/test",
          referer: "https://player.example/",
          "x-playback": "t1",
        });
      }
    });
  });

  it("fetches over several connections at once, never more than asked", async () => {
    await withDir(async (dir) => {
      const cdn = fakeCdn(library, { delayMs: 5 });
      const copier = new HlsCopier({
        userAgent: "x",
        guard: allowAll,
        fetch: cdn.fetchImpl,
        connectionsFor: (host) => (host === "cdn.example" ? 3 : 1),
      });
      await copier.copy(source, dir, context(720));
      expect(cdn.maxInFlight()).toBe(3);
    });
  });

  it("retries a segment the server failed once", async () => {
    await withDir(async (dir) => {
      const cdn = fakeCdn(library, { failOnce: new Set(["v720-1.ts"]) });
      const copier = new HlsCopier({
        userAgent: "x",
        guard: allowAll,
        fetch: cdn.fetchImpl,
        retryDelayMs: 1,
      });
      await copier.copy(source, dir, context(720));
      expect(cdn.asked.filter((key) => key === "v720-1.ts")).toHaveLength(2);
      expect(await readFile(join(dir, "v", "00001.ts"), "utf8")).toBe("v7201");
      expect((await readdir(join(dir, "v"))).some((name) => name.endsWith(".part"))).toBe(false);
    });
  });

  it("resumes what an earlier attempt fetched, and starts over when the stream is another one", async () => {
    await withDir(async (dir) => {
      const first = fakeCdn(library);
      const copier = (fetchImpl: typeof fetch) =>
        new HlsCopier({ userAgent: "x", guard: allowAll, fetch: fetchImpl });
      await copier(first.fetchImpl).copy(source, dir, context(720));

      const again = fakeCdn(library);
      await copier(again.fetchImpl).copy(source, dir, context(720));
      // Only the playlists: every file was already there.
      expect(again.asked.every((key) => key.endsWith(".m3u8"))).toBe(true);

      await writeFile(join(dir, "v", "stale.ts"), "x");
      const other = fakeCdn(library);
      await copier(other.fetchImpl).copy(source, dir, context(480));
      expect(await readFile(join(dir, "v", "00000.ts"), "utf8")).toBe("v4800");
      expect(await readdir(join(dir, "v"))).not.toContain("stale.ts");
    });
  });

  it("stops for good on a file the guard refuses", async () => {
    await withDir(async (dir) => {
      const guard: UrlGuard = {
        assertUrl: async (url) => {
          if (url.includes("aen-1")) throw new PermanentError("Blocked address");
          return new URL(url);
        },
      };
      const copier = new HlsCopier({ userAgent: "x", guard, fetch: fakeCdn(library).fetchImpl });
      await expect(copier.copy(source, dir, context(720))).rejects.toBeInstanceOf(PermanentError);
    });
  });

  it("says a live stream cannot be copied, so that ffmpeg reads it from the network", async () => {
    await withDir(async (dir) => {
      const live = { ...library, "v720.m3u8": "#EXTM3U\n#EXTINF:4,\nv720-0.ts?t=1\n" };
      const copier = new HlsCopier({
        userAgent: "x",
        guard: allowAll,
        fetch: fakeCdn(live).fetchImpl,
      });
      expect(await copier.copy(source, dir, context(720))).toBeNull();
    });
  });

  it("copies a stream that is a single media playlist", async () => {
    await withDir(async (dir) => {
      const copier = new HlsCopier({
        userAgent: "x",
        guard: allowAll,
        fetch: fakeCdn(library).fetchImpl,
      });
      const entry = await copier.copy({ ...source, url: `${CDN}/v720.m3u8?t=1` }, dir, context());
      expect(entry).toBe(join(dir, "v", "index.m3u8"));
      expect(await readFile(join(dir, "v", "00002.ts"), "utf8")).toBe("v7202");
    });
  });

  it("fetches the tracks side by side and measures progress in bytes, not files", async () => {
    await withDir(async (dir) => {
      // Tiny audio segments and big video ones, as on a real player.
      const cdn = fakeCdn({
        "master.m3u8": `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Español",LANGUAGE="es",URI="a.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,AUDIO="aud"
v.m3u8
`,
        "a.m3u8": media("a", 4, "aac"),
        "v.m3u8": media("v", 4),
        ...Object.fromEntries(
          [0, 1, 2, 3].flatMap((i) => [
            [`a-${i}.aac`, "a".repeat(10)],
            [`v-${i}.ts`, "v".repeat(1000)],
          ]),
        ),
      });
      const copier = new HlsCopier({ userAgent: "x", guard: allowAll, fetch: cdn.fetchImpl });
      const ctx = context();
      await copier.copy({ ...source, url: `${CDN}/master.m3u8` }, dir, ctx);

      expect(cdn.asked.filter((key) => /\.(aac|ts)$/.test(key))).toEqual([
        ...["a-0.aac", "v-0.ts", "a-1.aac", "v-1.ts", "a-2.aac", "v-2.ts", "a-3.aac", "v-3.ts"],
      ]);
      // Three files of eight in, but only a quarter of the bytes (1020 of 4040): a quarter of the bar.
      expect(ctx.progress.findLast((p) => p.bytes === 1020)?.fraction).toBeCloseTo(1020 / 4040, 4);
      const fractions = ctx.progress.map((p) => p.fraction ?? 0);
      expect(fractions).toEqual([...fractions].sort((a, b) => a - b));
      expect(fractions.at(-1)).toBe(1);
    });
  });
});
