// TiltRail score relay (a Cloudflare Worker).
//
// A TiltRail sends its best scores here. The relay checks them and writes the
// leaderboard file docs/scores.json in this repository, through the GitHub API.
// The relay holds the only GitHub token (the secret GITHUB_TOKEN). No TiltRail holds one.
//
//   POST /v1/score   a TiltRail reports its best scores (JSON, signed by the device)
//   GET  /           says that the relay runs
//   GET  /v1/health  says whether GitHub accepts the relay's token
//
// What the relay checks
//   - the shape and the size of the request, and each score against the game's limits;
//   - the signature: each TiltRail makes its own P-256 key pair. Its public name on the
//     board ("dev") is a hash of its public key, so only that device can change its entries;
//   - one entry for each device on each board, and only a better score replaces it;
//   - limits: a pause between changes from one device, and a cap on new devices each day;
//   - a ban list (the "banned" list in docs/scores.json).
// What it can not check: whether a score was really played. Someone with a device and this
// source code can send a made-up score from their own key. Removing it is one edit of
// docs/scores.json (and adding the "dev" to "banned").
//
// The relay stores no IP address and writes no log.

export const REPO = "Andy-Hale/TiltRail-scores";
export const FILE = "docs/scores.json";
export const BRANCH = "main";

export const TOP_N = 20;                 // entries kept on each board
export const NEW_DEVICES_PER_DAY = 100;  // new devices accepted each day (UTC)
export const MIN_GAP_S = 10;             // seconds between two changes from one device
export const MAX_BODY = 4096;            // bytes
export const CACHE_S = 20;               // how long one Cloudflare location may reuse the file it read

// The games with a board. "lower" = a lower score is better. "rules" goes up when a game's
// scoring changes; a device with other rules is told so and its score for that game is skipped.
// The device sends the same ids (see SCORE SYNC in TiltRailOS.ino).
export const GAMES = {
  chase:  { title: "Lumen Chase",                lower: false, min: 1,  max: 99999, rules: 1 },
  lava:   { title: "Lava",                       lower: false, min: 1,  max: 99999, rules: 1 },
  recall: { title: "Recall",                     lower: false, min: 1,  max: 999,   rules: 1 },
  summit: { title: "Summit Putt (strokes)",      lower: true,  min: 9,  max: 98,    rules: 1 },
  tracer: { title: "Tracer (team score)",        lower: false, min: 1,  max: 99999, rules: 1 },
  along0: { title: "Play Along: Hot Cross Buns", lower: true,  min: 20, max: 9999,  rules: 1 },
  along1: { title: "Play Along: Mary's Lamb",    lower: true,  min: 20, max: 9999,  rules: 1 },
  along2: { title: "Play Along: Twinkle",        lower: true,  min: 20, max: 9999,  rules: 1 },
  along3: { title: "Play Along: Ode to Joy",     lower: true,  min: 20, max: 9999,  rules: 1 },
  along4: { title: "Play Along: London Bridge",  lower: true,  min: 20, max: 9999,  rules: 1 },
  along5: { title: "Play Along: Jingle Bells",   lower: true,  min: 20, max: 9999,  rules: 1 },
};
// Rails of different length do not share a board.
export const GEOMS = { g2: "G2 and E2", bench: "bench board" };
export const HW = ["G2", "E2", "BENCH"];

// Three-letter tags that are not accepted.
const BAD_TAGS = new Set(["ASS", "CUM", "FAG", "FUC", "FUK", "FUQ", "FCK", "JEW", "JIZ", "KKK", "NIG", "NGR", "SEX", "TIT", "WOP", "KYK", "KIK", "GOK", "POO", "PEE", "DIK", "DIC", "COK", "COC", "CNT", "VAG", "PUS", "SUK", "SUC", "FAP", "HOR", "HOE", "NAZ", "SHT", "PIS", "ANL"]);

let clock = () => Date.now();
export function _setClock(f) { clock = f || (() => Date.now()); }   // for the tests

class Refuse extends Error {
  constructor(status, code, say) { super(code); this.status = status; this.code = code; this.say = say; }
}
const text = (status, body) => new Response(body + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      if (e instanceof Refuse) return text(e.status, `err ${e.code} ${e.say}`);
      return text(500, "err server relay error");
    }
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/") {
    return text(200, "TiltRail score relay, v1\nLeaderboard: https://andy-hale.github.io/TiltRail-scores/\nSource: https://github.com/Andy-Hale/TiltRail-scores");
  }
  if (request.method === "GET" && url.pathname === "/v1/health") return health(env);
  if (request.method === "POST" && url.pathname === "/v1/score") return postScore(request, env, ctx);
  throw new Refuse(404, "notfound", "no such address");
}

// ---------------------------------------------------------------- the request

function b64ToBytes(s, wantLen) {
  if (typeof s !== "string" || s.length > 200 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  let bin;
  try { bin = atob(s); } catch { return null; }
  if (bin.length !== wantLen) return null;
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// The text a device signs. The device builds the same text (see syncMessage in TiltRailOS.ino).
export function messageOf(sub) {
  return `tiltrail-score-v1|${sub.tag}|${sub.hw}|${sub.fw}|${sub.geom}|` + sub.scores.map((s) => `${s[0]}:${s[1]}:${s[2]}`).join(",");
}

// Checks the request's shape. Returns the cleaned submission, or throws Refuse.
export function parseSubmission(body) {
  const bad = (say) => new Refuse(400, "bad", say);
  let j;
  try { j = JSON.parse(body); } catch { throw bad("not JSON"); }
  if (!j || typeof j !== "object" || j.v !== 1) throw bad("wrong version");
  if (typeof j.tag !== "string" || !/^[A-Z]{3}$/.test(j.tag)) throw bad("tag must be 3 letters");
  if (BAD_TAGS.has(j.tag)) throw new Refuse(400, "tag", "tag not allowed");
  if (!HW.includes(j.hw)) throw bad("unknown device kind");
  if (typeof j.geom !== "string" || !Object.hasOwn(GEOMS, j.geom)) throw bad("unknown rails");
  if (typeof j.fw !== "string" || !/^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(j.fw)) throw bad("bad firmware name");
  const pub = b64ToBytes(j.pub, 65), sig = b64ToBytes(j.sig, 64);
  if (!pub || pub[0] !== 4) throw bad("bad key");
  if (!sig) throw bad("bad signature form");
  if (!Array.isArray(j.scores) || j.scores.length < 1 || j.scores.length > 16) throw bad("bad score list");
  const seen = new Set(), scores = [];
  for (const s of j.scores) {
    if (!Array.isArray(s) || s.length !== 3) throw bad("bad score");
    const [game, rules, score] = s;
    if (typeof game !== "string" || !Object.hasOwn(GAMES, game) || seen.has(game)) throw bad("unknown game");
    if (!Number.isInteger(rules) || rules < 1 || rules > 999) throw bad("bad rules number");
    if (!Number.isInteger(score) || score < GAMES[game].min || score > GAMES[game].max) throw bad("score out of range");
    seen.add(game); scores.push([game, rules, score]);
  }
  return { tag: j.tag, hw: j.hw, geom: j.geom, fw: j.fw, pub, sig, scores };
}

async function verify(sub) {
  let key;
  try {
    key = await crypto.subtle.importKey("raw", sub.pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch { throw new Refuse(400, "bad", "bad key"); }
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sub.sig, new TextEncoder().encode(messageOf(sub)));
  if (!ok) throw new Refuse(403, "sig", "signature is wrong");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", sub.pub));
  return hex(digest.slice(0, 6));          // the device's public id: 12 hex digits
}

// ---------------------------------------------------------------- the leaderboard file

export function emptyData() { return { v: 1, updated: "", banned: [], stats: { day: "", new: 0 }, boards: {} }; }

// Reads the file's text. Anything that is not as expected is dropped, so a hand edit can not break the relay.
export function parseData(textIn) {
  const d = emptyData();
  let j;
  try { j = JSON.parse(textIn); } catch { return d; }
  if (!j || typeof j !== "object") return d;
  if (Array.isArray(j.banned)) d.banned = j.banned.filter((x) => typeof x === "string" && /^[0-9a-f]{12}$/.test(x));
  if (j.stats && typeof j.stats.day === "string" && Number.isInteger(j.stats.new)) d.stats = { day: j.stats.day.slice(0, 10), new: j.stats.new };
  if (typeof j.updated === "string") d.updated = j.updated.slice(0, 24);
  for (const game of Object.keys(GAMES)) for (const geom of Object.keys(GEOMS)) {
    const list = j.boards && j.boards[`${game}.${geom}`];
    if (!Array.isArray(list)) continue;
    const out = [];
    for (const e of list) {
      if (!e || typeof e !== "object") continue;
      if (typeof e.tag !== "string" || !/^[A-Z]{3}$/.test(e.tag)) continue;
      if (!Number.isInteger(e.score) || typeof e.dev !== "string" || !/^[0-9a-f]{12}$/.test(e.dev)) continue;
      if (d.banned.includes(e.dev) || out.some((o) => o.dev === e.dev)) continue;
      out.push({ tag: e.tag, score: e.score, dev: e.dev, hw: HW.includes(e.hw) ? e.hw : "G2",
                 fw: typeof e.fw === "string" && /^v[\d.]{1,12}$/.test(e.fw) ? e.fw : "v0.0.0",
                 t: typeof e.t === "string" && /^[\dTZ:.-]{10,24}$/.test(e.t) ? e.t : "2026-01-01T00:00:00Z" });
    }
    sortBoard(out, game);
    if (out.length) d.boards[`${game}.${geom}`] = out.slice(0, TOP_N);
  }
  return d;
}

function sortBoard(list, game) {
  const dir = GAMES[game].lower ? 1 : -1;
  list.sort((a, b) => (a.score - b.score) * dir || (a.t < b.t ? -1 : a.t > b.t ? 1 : 0) || (a.dev < b.dev ? -1 : 1));
}

// Writes the file's text: valid JSON with ONE ENTRY ON EACH LINE. A TiltRail reads this file
// line by line (see syncReadBoards in TiltRailOS.ino), so keep this layout.
export function serialize(d) {
  const L = ["{", `"v":1,`, `"updated":"${d.updated}",`, `"banned":${JSON.stringify(d.banned)},`, `"stats":{"day":"${d.stats.day}","new":${d.stats.new}},`, `"boards":{`];
  const keys = [];
  for (const game of Object.keys(GAMES)) for (const geom of Object.keys(GEOMS)) if (d.boards[`${game}.${geom}`]?.length) keys.push(`${game}.${geom}`);
  keys.forEach((k, ki) => {
    L.push(`"${k}":[`);
    d.boards[k].forEach((e, i, a) => L.push(`{"tag":"${e.tag}","score":${e.score},"dev":"${e.dev}","hw":"${e.hw}","fw":"${e.fw}","t":"${e.t}"}${i < a.length - 1 ? "," : ""}`));
    L.push(ki < keys.length - 1 ? "]," : "]");
  });
  L.push("}", "}");
  return L.join("\n") + "\n";
}

// Puts a submission into the data. Returns { changed, results }. Throws Refuse for a ban or a limit.
export function apply(d, sub, dev, nowMs) {
  if (d.banned.includes(dev)) throw new Refuse(403, "banned", "device is blocked");
  const nowIso = new Date(nowMs).toISOString().slice(0, 19) + "Z", today = nowIso.slice(0, 10);
  let known = false, lastT = "";
  for (const list of Object.values(d.boards)) for (const e of list) if (e.dev === dev) { known = true; if (e.t > lastT) lastT = e.t; }

  let changed = false, stored = false;
  // a new tag goes onto every entry of this device
  for (const list of Object.values(d.boards)) for (const e of list) if (e.dev === dev && e.tag !== sub.tag) { e.tag = sub.tag; changed = true; }
  const results = [];
  for (const [game, rules, score] of sub.scores) {
    if (rules !== GAMES[game].rules) { results.push(`${game} old`); continue; }
    const key = `${game}.${sub.geom}`, lower = GAMES[game].lower;
    const list = d.boards[key] ? d.boards[key].slice() : [];
    const mine = list.find((e) => e.dev === dev);
    if (!mine || (lower ? score < mine.score : score > mine.score)) {
      const next = list.filter((e) => e.dev !== dev);
      next.push({ tag: sub.tag, score, dev, hw: sub.hw, fw: sub.fw, t: nowIso });
      sortBoard(next, game);
      const kept = next.slice(0, TOP_N);
      if (kept.some((e) => e.dev === dev)) { d.boards[key] = kept; changed = true; stored = true; }
    }
    const now = d.boards[key] || [];
    const rank = now.findIndex((e) => e.dev === dev) + 1;
    results.push(now.length ? `${game} ${rank} ${now.length} ${now[0].score} ${now[0].tag}` : `${game} 0 0 0 ---`);
  }
  if (changed) {
    if (lastT && nowMs - Date.parse(lastT) < MIN_GAP_S * 1000) throw new Refuse(429, "slow", "wait a little");
    if (!known && stored) {
      if (d.stats.day !== today) d.stats = { day: today, new: 0 };
      if (d.stats.new >= NEW_DEVICES_PER_DAY) throw new Refuse(429, "full", "try again tomorrow");
      d.stats.new++;
    }
    d.updated = nowIso;
  }
  return { changed, results };
}

// ---------------------------------------------------------------- GitHub

const API = `https://api.github.com/repos/${REPO}/contents/${FILE}`;
function ghHeaders(env) {
  return { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "tiltrail-score-relay" };
}
async function ghRead(env) {
  const r = await fetch(`${API}?ref=${BRANCH}`, { headers: ghHeaders(env) });
  if (r.status === 404) return { data: emptyData(), sha: undefined };
  if (!r.ok) throw new Refuse(502, "github", "leaderboard not reachable");
  const j = await r.json();
  return { data: parseData(atob(String(j.content || "").replace(/\s/g, ""))), sha: j.sha };
}
async function ghWrite(env, data, sha, message) {
  const body = { message, content: btoa(serialize(data)), branch: BRANCH, committer: { name: "TiltRail score relay", email: "tiltrail-score-relay@users.noreply.github.com" } };
  if (sha) body.sha = sha;
  const r = await fetch(API, { method: "PUT", headers: { ...ghHeaders(env), "content-type": "application/json" }, body: JSON.stringify(body) });
  if (r.status === 409 || r.status === 422) return false;       // someone else wrote first: read again
  if (!r.ok) throw new Refuse(502, "github", "leaderboard not writable");
  return true;
}

// One Cloudflare location reuses the file for CACHE_S seconds, to answer requests that change nothing
// without asking GitHub. A request that changes something always reads the file fresh.
const CACHE_KEY = "https://tiltrail-scores.invalid/cache/scores-v1";
async function cacheGet() {
  if (typeof caches === "undefined" || !caches.default) return null;
  const r = await caches.default.match(CACHE_KEY);
  return r ? parseData(await r.text()) : null;
}
async function cachePut(data) {
  if (typeof caches === "undefined" || !caches.default) return;
  await caches.default.put(CACHE_KEY, new Response(serialize(data), { headers: { "cache-control": `max-age=${CACHE_S}` } }));
}

async function postScore(request, env, ctx) {
  if (!env.GITHUB_TOKEN) throw new Refuse(503, "setup", "relay has no token");
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY) throw new Refuse(413, "bad", "request too big");
  const body = await request.text();
  if (body.length > MAX_BODY) throw new Refuse(413, "bad", "request too big");
  const sub = parseSubmission(body);
  const dev = await verify(sub);
  const now = clock();

  // 1. would it change anything? (cheap: may use the cached file)
  let data = await cacheGet();
  if (data) {
    const r = apply(data, sub, dev, now);
    if (!r.changed) return text(200, ["ok", ...r.results].join("\n"));
  }
  // 2. it changes something (or nothing is cached): read fresh, write, and try again if someone else wrote first
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await ghRead(env);
    const r = apply(cur.data, sub, dev, now);
    if (!r.changed) { await cachePut(cur.data); return text(200, ["ok", ...r.results].join("\n")); }
    const what = sub.scores.map((s) => `${s[0]} ${s[2]}`).join(", ");
    if (await ghWrite(env, cur.data, cur.sha, `scores: ${sub.tag} (${sub.hw}) ${what}`.slice(0, 120))) {
      await cachePut(cur.data);
      return text(200, ["ok", ...r.results].join("\n"));
    }
  }
  throw new Refuse(503, "busy", "busy, try again");
}

// Says whether GitHub accepts the token. It can not test writing; the first score does that.
// The answer is reused for a minute, so this address can not be used to wear out the token's limit.
const HEALTH_KEY = "https://tiltrail-scores.invalid/cache/health-v1";
async function health(env) {
  if (!env.GITHUB_TOKEN) return text(200, "relay ok\ntoken: missing (set the secret GITHUB_TOKEN)");
  const hasCache = typeof caches !== "undefined" && caches.default;
  if (hasCache) { const c = await caches.default.match(HEALTH_KEY); if (c) return text(200, await c.text()); }
  const r = await fetch(`https://api.github.com/repos/${REPO}`, { headers: ghHeaders(env) });
  const say = r.ok ? "relay ok\ntoken: GitHub accepts it" : `relay ok\ntoken: GitHub says ${r.status} (the token is wrong or has expired)`;
  if (hasCache) await caches.default.put(HEALTH_KEY, new Response(say, { headers: { "cache-control": "max-age=60" } }));
  return text(200, say);
}
