/** What a CDN checks of the request that played the stream; the rest is browser noise. */
const STANDARD = new Map(
  ["Referer", "Cookie", "Origin", "User-Agent"].map((n) => [n.toLowerCase(), n]),
);

/** A header of the player's own (`X-…`, a playback token some CDNs ask for on every request). */
const CUSTOM = /^x-[a-z0-9-]+$/;

/**
 * Custom headers that tell a proxy who is asking, where the request goes or what it does: a page
 * could use them to steer the request, so they are never handed on.
 */
const STEERING =
  /^x-(forwarded|real-ip|client-ip|cluster-client-ip|remote-|originating-|original-|rewrite-|host$|http-method|method-override)/;

/**
 * The name to send `name` under when a downloader asks for the stream again, or `null` when the
 * header is not worth sending on (or could steer the request).
 */
export function forwardedHeaderName(name: string): string | null {
  const lower = name.toLowerCase();
  const standard = STANDARD.get(lower);
  if (standard) return standard;
  return CUSTOM.test(lower) && !STEERING.test(lower) ? lower : null;
}

/** The headers of a request that a downloader must send to be let through, CR/LF never among them. */
export function forwardedHeaders(all: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(all)) {
    const forwarded = forwardedHeaderName(name);
    if (forwarded && !/[\r\n]/.test(value)) out[forwarded] = value;
  }
  return out;
}
