// What the server states about the proxies in the pool, read once for the three deploy checks
// (`verify-site.mjs` watch and check, `verify-page.mjs`; torrent-tv/meta#522).
//
// `GET /api/proxy-clients/health` answers `{ clients: [{ id }] }`, the pool. A missing proxy does not
// fail the deployment: the deployment does not change the proxies, and a proxy that stops itself is
// away for 202 s to 489 s (35 stops measured in meta#522), so the callers state a missing proxy and
// pass. A failed answer stays a failure: a status that is not 2xx, no answer within 10 s, a body that
// is not JSON and a body without `clients` all make `readPool` throw, because the route is the server's
// own HTTP and nginx retries the other slot on 503 (torrent-tv/meta#94). A pool with 0 listed proxies
// is a successful answer.
//
// This module prints nothing. The callers print only ids from their own `before` list, after a fixed
// prefix and through `printable`: an id is text a legacy proxy chose, so one such as `::error::boom`
// would start a GitHub Actions log command at the beginning of a line, and one with a line break would
// start a line of its own. Nothing the server sent is printed.

const nocache = (url) => `${url}${url.includes("?") ? "&" : "?"}verify=${Date.now()}`;

// A request that no cache answers: cache-busting query, `no-cache`, and 10 s to answer. Every request
// of the deploy checks to the site goes through it.
export const get = (url) => fetch(nocache(url), { headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(10_000) });

// `text` with every control character (line break, escape, DEL, ...) written as `\uXXXX`, so it stays in one line.
export const printable = (text) => String(text).replace(/[\p{Cc}\u2028\u2029]/gu, (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, "0")}`);

// The pool of `site`: the listed ids, in the order of the answer. Throws on a failed answer.
export async function readPool(site) {
  const response = await get(`${site}/api/proxy-clients/health`);
  if (!response.ok) throw new Error(`proxy health answered ${response.status}`);
  const answer = await response.json();
  return { ids: answer.clients.map((client) => client.id) };
}
