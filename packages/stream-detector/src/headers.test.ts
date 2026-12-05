import { describe, expect, it } from "vite-plus/test";
import { forwardedHeaderName, forwardedHeaders } from "./headers.ts";

describe("forwarded headers", () => {
  it("keeps what a CDN checks, under its usual name", () => {
    expect(forwardedHeaderName("referer")).toBe("Referer");
    expect(forwardedHeaderName("COOKIE")).toBe("Cookie");
    expect(forwardedHeaderName("origin")).toBe("Origin");
    expect(forwardedHeaderName("user-agent")).toBe("User-Agent");
  });

  it("keeps a player's own header, lower-cased", () => {
    expect(forwardedHeaderName("X-Playback-Token")).toBe("x-playback-token");
    expect(forwardedHeaderName("x-requested-with")).toBe("x-requested-with");
  });

  it("drops browser noise and whatever could steer the request", () => {
    for (const name of [
      "accept",
      "sec-fetch-mode",
      "host",
      "authorization",
      "X-Forwarded-For",
      "x-forwarded-host",
      "x-real-ip",
      "x-client-ip",
      "x-original-url",
      "x-rewrite-url",
      "x-host",
      "x-http-method-override",
      "x-remote-addr",
      "x-",
      "x-bad name",
      "Bad\r\nName",
    ]) {
      expect(forwardedHeaderName(name), name).toBeNull();
    }
  });

  it("drops a value that would break out of its line", () => {
    expect(
      forwardedHeaders({ referer: "https://site.test/", "x-playback": "t1\r\nHost: evil.test" }),
    ).toEqual({ Referer: "https://site.test/" });
  });
});
