// What the server states about the proxies in the pool, read once for the three deploy checks
// (`verify-site.mjs` watch and check, `verify-page.mjs`; torrent-tv/meta#522).
//
// `GET /api/proxy-clients/health` answers `{ clients: [{ id }], left: [{ id, code, cause }] }`.
// `clients` is the pool. `left` is who closed the current tunnel of each proxy that the server knows by
// record and that is not listed: `cause` is `proxy` (the proxy sent 1000 `shutdown` or 1011
// `torrent-worker-ended`), `server` (the server process started the close) or `lost` (anything else).
// A proxy that restarts by itself was away for 202 s to 489 s in the 35 stops measured in meta#522,
// longer than the 120 s that `check` and the page check wait, so a missing proxy that the server did not
// close is stated and not failed. An entry counts only when it is an object with a string `id`, an
// integer `code` and a `cause` strictly equal to a word of the allowlist: `proxy` and `lost`, and only
// `proxy` while a deployment acts on nginx, that is when any of `NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE`
// and `NGINX_RELOAD` in `env` is `"true"`, because nginx's own cuts of a tunnel look like `lost`; the
// allowances of `verify-site.mjs` for nginx rule those. `server`, a missing or any other `cause`, a missing
// `left` (a server older than the field), the entry of the field before `cause` and any other shape are no
// evidence, and the proxy fails as before.
//
// This module prints nothing. The callers print only ids from their own `before` list, integer codes and
// the allowlist word that matched, never the text of an entry the server sent, and an id only after a
// fixed prefix and through `printable`: an id is text a legacy proxy chose, so one such as `::error::boom`
// would start a GitHub Actions log command at the beginning of a line, and one with a line break would
// start a line of its own.

const nocache = (url) => `${url}${url.includes("?") ? "&" : "?"}verify=${Date.now()}`;

// A request that no cache answers: cache-busting query, `no-cache`, and 10 s to answer. Every request
// of the deploy checks to the site goes through it.
export const get = (url) => fetch(nocache(url), { headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(10_000) });

// `text` with every control character (line break, escape, DEL, ...) written as `\uXXXX`, so it stays in one line.
export const printable = (text) => String(text).replace(/[\p{Cc}\u2028\u2029]/gu, (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, "0")}`);

const NGINX_FLAGS = ["NGINX_BOOTSTRAP", "NGINX_LIVE_UPGRADE", "NGINX_RELOAD"];

// The words of `cause` that excuse a missing proxy in a deployment with this `env`.
const excusing = (env) => (NGINX_FLAGS.some((flag) => env[flag] === "true") ? ["proxy"] : ["proxy", "lost"]);

// The word of `causes` that `entry` states as its `cause`, or null when the entry is no evidence.
const excusedBy = (entry, causes) => {
  if (entry === null || typeof entry !== "object" || typeof entry.id !== "string" || !Number.isInteger(entry.code)) return null;
  return causes.find((word) => word === entry.cause) ?? null;
};

// The pool of `site` read with `env`: the listed ids, in the order of the answer; `excused`, a map from
// the id of each proxy that left without the server closing its tunnel to `{ cause, code }`; and
// `onlyExcused`, whether `left` is a non-empty array of such entries and nothing else.
export async function readPool(site, env) {
  const response = await get(`${site}/api/proxy-clients/health`);
  if (!response.ok) throw new Error(`proxy health answered ${response.status}`);
  const answer = await response.json();
  const left = Array.isArray(answer.left) ? answer.left : [];
  const causes = excusing(env);
  const excused = left.map((entry) => [entry, excusedBy(entry, causes)]).filter(([, cause]) => cause !== null);
  return {
    ids: answer.clients.map((client) => client.id),
    excused: new Map(excused.map(([entry, cause]) => [entry.id, { cause, code: entry.code }])),
    onlyExcused: left.length > 0 && excused.length === left.length,
  };
}

// The ids of `before` that are not listed and are not excused in `left`, in the order of `before`.
export function unexplained(before, pool) {
  return before.filter((id) => !pool.ids.includes(id) && !pool.excused.has(id));
}

// No proxy is listed and every proxy the server knows to have left is excused.
export function leftAlone(pool) {
  return pool.ids.length === 0 && pool.onlyExcused;
}
