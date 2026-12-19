// What the server states about the proxies in the pool, read once for the three deploy checks
// (`verify-site.mjs` watch and check, `verify-page.mjs`; torrent-tv/meta#522).
//
// `GET /api/proxy-clients/health` answers `{ clients: [{ id }], left: [{ id, code, ownStop }] }`.
// `clients` is the pool. `left` is how each proxy that the server knows by record last closed its
// tunnel: `ownStop` is true only for the closes the proxy sends when it stops itself (SIGTERM, or its
// torrent worker ending). A proxy that left by its own stop was away for 202 s to 489 s in the 35
// stops measured in meta#522, longer than the 120 s that `check` and the page check wait, so a
// missing proxy with such a statement is stated and not failed. Only `ownStop === true` with an
// integer `code` counts: a missing `left` (a server older than the field), another value of
// `ownStop` or any other shape is no evidence, and the proxy fails as before.
//
// This module prints nothing. The callers print only ids from their own `before` list and integer
// codes, never the text of an entry the server sent, and an id only after a fixed prefix and through
// `printable`: an id is text a legacy proxy chose, so one such as `::error::boom` would start a GitHub
// Actions log command at the beginning of a line, and one with a line break would start a line of its own.

const nocache = (url) => `${url}${url.includes("?") ? "&" : "?"}verify=${Date.now()}`;

// A request that no cache answers: cache-busting query, `no-cache`, and 10 s to answer. Every request
// of the deploy checks to the site goes through it.
export const get = (url) => fetch(nocache(url), { headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(10_000) });

// `text` with every control character (line break, escape, DEL, ...) written as `\uXXXX`, so it stays in one line.
export const printable = (text) => String(text).replace(/[\p{Cc}\u2028\u2029]/gu, (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, "0")}`);

const isOwnStop = (entry) => entry !== null && typeof entry === "object" && typeof entry.id === "string" && entry.ownStop === true && Number.isInteger(entry.code);

// The pool of `site`: the listed ids, in the order of the answer; `ownStops`, a map from the id of
// each proxy that left by its own stop to the code of that close; and `onlyOwnStops`, whether
// `left` is a non-empty array of such entries and nothing else.
export async function readPool(site) {
  const response = await get(`${site}/api/proxy-clients/health`);
  if (!response.ok) throw new Error(`proxy health answered ${response.status}`);
  const answer = await response.json();
  const left = Array.isArray(answer.left) ? answer.left : [];
  return {
    ids: answer.clients.map((client) => client.id),
    ownStops: new Map(left.filter(isOwnStop).map((entry) => [entry.id, entry.code])),
    onlyOwnStops: left.length > 0 && left.every(isOwnStop),
  };
}

// The ids of `before` that are not listed and have no own stop in `left`, in the order of `before`.
export function unexplained(before, pool) {
  return before.filter((id) => !pool.ids.includes(id) && !pool.ownStops.has(id));
}

// No proxy is listed and every proxy the server knows to have left stopped itself.
export function stoppedAlone(pool) {
  return pool.ids.length === 0 && pool.onlyOwnStops;
}
