// Tests of the relay. Run:  node --test relay/test/
// GitHub is replaced by a small stand-in that keeps the file in memory.
import test from "node:test";
import assert from "node:assert/strict";
import worker, * as R from "../src/index.js";

// ---- a stand-in for the GitHub contents API
const gh = { text: null, sha: 0, reads: 0, writes: 0, conflictNext: 0, failNext: 0, messages: [] };
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  assert.ok(url.startsWith("https://api.github.com/repos/Andy-Hale/TiltRail-scores"), "only GitHub is called: " + url);
  assert.equal(init.headers.authorization, "Bearer test-token");
  if (!url.includes("/contents/")) return new Response(JSON.stringify({ full_name: R.REPO }), { status: 200 });
  if ((init.method || "GET") === "GET") {
    gh.reads++;
    if (gh.text === null) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ sha: "sha" + gh.sha, content: btoa(gh.text).replace(/(.{60})/g, "$1\n") }), { status: 200 });
  }
  const body = JSON.parse(init.body);
  if (gh.failNext) { gh.failNext--; return new Response("{}", { status: 500 }); }
  if (gh.conflictNext) { gh.conflictNext--; gh.sha++; return new Response("{}", { status: 409 }); }
  if (gh.text !== null && body.sha !== "sha" + gh.sha) return new Response("{}", { status: 409 });
  assert.equal(body.branch, "main");
  gh.text = atob(body.content); gh.sha++; gh.writes++; gh.messages.push(body.message);
  return new Response("{}", { status: 200 });
};
const reset = () => { gh.text = null; gh.sha = 0; gh.reads = gh.writes = gh.conflictNext = gh.failNext = 0; gh.messages = []; };

// ---- a stand-in for a TiltRail
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
async function device() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = await crypto.subtle.exportKey("raw", k.publicKey);
  const id = [...new Uint8Array(await crypto.subtle.digest("SHA-256", pub))].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
  return { k, pub: b64(pub), id };
}
async function submission(d, scores, o = {}) {
  const sub = { v: 1, tag: o.tag || "AJH", hw: o.hw || "G2", fw: o.fw || "v9.1.0", geom: o.geom || "g2", scores };
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, d.k.privateKey, new TextEncoder().encode(R.messageOf(sub)));
  return { ...sub, pub: d.pub, sig: b64(sig) };
}
const env = { GITHUB_TOKEN: "test-token" };
let now = Date.parse("2026-12-11T10:00:00Z");
R._setClock(() => now);
const tick = (s) => { now += s * 1000; };
async function post(body, e = env) {
  const r = await worker.fetch(new Request("https://relay.test/v1/score", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }), e, {});
  return { status: r.status, lines: (await r.text()).trim().split("\n") };
}
const board = (k) => JSON.parse(gh.text).boards[k];

test("a first score makes the file; the answer gives rank, board size, top score and top tag", async () => {
  reset();
  const a = await device();
  const r = await post(await submission(a, [["chase", 1, 120], ["summit", 1, 25]]));
  assert.equal(r.status, 200);
  assert.deepEqual(r.lines, ["ok", "chase 1 1 120 AJH", "summit 1 1 25 AJH"]);
  assert.equal(gh.writes, 1);
  assert.equal(board("chase.g2")[0].dev, a.id);
  assert.match(gh.messages[0], /^scores: AJH \(G2\) chase 120, summit 25$/);
  assert.equal(JSON.parse(gh.text).stats.new, 1);
});

test("only a better score replaces an entry; higher or lower as the game says; no write when nothing changes", async () => {
  reset();
  const a = await device();
  await post(await submission(a, [["chase", 1, 120], ["summit", 1, 25]]));
  tick(60);
  let r = await post(await submission(a, [["chase", 1, 100], ["summit", 1, 30]]));       // both worse
  assert.deepEqual(r.lines, ["ok", "chase 1 1 120 AJH", "summit 1 1 25 AJH"]);
  assert.equal(gh.writes, 1);
  r = await post(await submission(a, [["chase", 1, 150], ["summit", 1, 21]]));           // both better
  assert.deepEqual(r.lines, ["ok", "chase 1 1 150 AJH", "summit 1 1 21 AJH"]);
  assert.equal(gh.writes, 2);
  assert.equal(board("chase.g2").length, 1);
});

test("two devices are ranked; a tie goes to the earlier score; boards for other rails are separate", async () => {
  reset();
  const a = await device(), b = await device(), c = await device();
  await post(await submission(a, [["recall", 1, 9]], { tag: "AAA" }));
  tick(5);
  let r = await post(await submission(b, [["recall", 1, 9]], { tag: "BBB" }));
  assert.deepEqual(r.lines, ["ok", "recall 2 2 9 AAA"]);
  r = await post(await submission(c, [["recall", 1, 4]], { tag: "CCC", geom: "bench", hw: "BENCH" }));
  assert.deepEqual(r.lines, ["ok", "recall 1 1 4 CCC"]);
  assert.deepEqual(board("recall.g2").map((e) => e.tag), ["AAA", "BBB"]);
  assert.deepEqual(board("recall.bench").map((e) => e.tag), ["CCC"]);
});

test("a wrong signature, a changed score, or another device's key is refused", async () => {
  reset();
  const a = await device(), b = await device();
  const good = await submission(a, [["lava", 1, 300]]);
  let r = await post({ ...good, scores: [["lava", 1, 9999]] });
  assert.equal(r.status, 403); assert.equal(r.lines[0], "err sig signature is wrong");
  r = await post({ ...good, tag: "ZZZ" });
  assert.equal(r.status, 403);
  r = await post({ ...good, pub: b.pub });
  assert.equal(r.status, 403);
  assert.equal(gh.writes, 0); assert.equal(gh.reads, 0, "GitHub is not asked before the signature is right");
  r = await post(good);
  assert.equal(r.status, 200);
});

test("bad requests are refused with a short reason", async () => {
  reset();
  const a = await device();
  const cases = [
    ["not json", "{", 400],
    ["version", { ...(await submission(a, [["lava", 1, 5]])), v: 2 }, 400],
    ["tag form", await submission(a, [["lava", 1, 5]], { tag: "ab1" }), 400],
    ["tag word", await submission(a, [["lava", 1, 5]], { tag: "ASS" }), 400],
    ["game", await submission(a, [["pong", 1, 5]]), 400],
    ["same game twice", await submission(a, [["lava", 1, 5], ["lava", 1, 6]]), 400],
    ["too high", await submission(a, [["recall", 1, 1000]]), 400],
    ["too low", await submission(a, [["summit", 1, 8]]), 400],
    ["not whole", await submission(a, [["lava", 1, 5.5]]), 400],
    ["rails", await submission(a, [["lava", 1, 5]], { geom: "moon" }), 400],
    ["device kind", await submission(a, [["lava", 1, 5]], { hw: "X9" }), 400],
    ["firmware", await submission(a, [["lava", 1, 5]], { fw: "9.1" }), 400],
    ["no scores", await submission(a, []), 400],
    ["too big", "x".repeat(5000), 413],
  ];
  for (const [name, body, status] of cases) {
    const r = await post(body);
    assert.equal(r.status, status, name); assert.match(r.lines[0], /^err (bad|tag) /, name);
  }
  assert.equal((await post(await submission(a, [["lava", 1, 5]], { tag: "ASS" }))).lines[0], "err tag tag not allowed");
  assert.equal(gh.writes, 0);
  const r = await worker.fetch(new Request("https://relay.test/v1/score"), env, {});
  assert.equal(r.status, 404);
});

test("a board keeps the best 20, one entry for each device", async () => {
  reset();
  const devs = [];
  for (let i = 0; i < 22; i++) { const d = await device(); devs.push(d); await post(await submission(d, [["chase", 1, 100 + i]])); tick(1); }
  assert.equal(board("chase.g2").length, 20);
  assert.equal(board("chase.g2")[0].score, 121);
  assert.equal(board("chase.g2")[19].score, 102);
  const low = await device(); tick(1);
  const writes = gh.writes;
  const r = await post(await submission(low, [["chase", 1, 50]]));
  assert.deepEqual(r.lines, ["ok", "chase 0 20 121 AJH"], "rank 0 = not on the board");
  assert.equal(gh.writes, writes, "a score that does not reach the board is not written");
  assert.equal(JSON.parse(gh.text).stats.new, 22, "and it is not counted as a new device");
});

test("a new tag goes onto all of the device's entries", async () => {
  reset();
  const a = await device();
  await post(await submission(a, [["chase", 1, 120], ["lava", 1, 7]], { tag: "OLD" }));
  tick(30);
  const r = await post(await submission(a, [["chase", 1, 120]], { tag: "NEW" }));
  assert.deepEqual(r.lines, ["ok", "chase 1 1 120 NEW"]);
  assert.equal(board("chase.g2")[0].tag, "NEW"); assert.equal(board("lava.g2")[0].tag, "NEW");
});

test("limits: a pause between changes from one device, and a cap on new devices each day", async () => {
  reset();
  const a = await device();
  await post(await submission(a, [["chase", 1, 10]]));
  tick(3);
  let r = await post(await submission(a, [["chase", 1, 11]]));
  assert.equal(r.status, 429); assert.equal(r.lines[0], "err slow wait a little");
  tick(10);
  assert.equal((await post(await submission(a, [["chase", 1, 11]]))).status, 200);
  // the cap
  const d = JSON.parse(gh.text); d.stats.new = R.NEW_DEVICES_PER_DAY; gh.text = JSON.stringify(d);
  const b = await device();
  r = await post(await submission(b, [["chase", 1, 500]]));
  assert.equal(r.status, 429); assert.equal(r.lines[0], "err full try again tomorrow");
  tick(11); assert.equal((await post(await submission(a, [["chase", 1, 12]]))).status, 200, "a known device is not stopped by the cap");
  tick(86400);
  assert.equal((await post(await submission(b, [["chase", 1, 500]]))).status, 200, "the next day new devices are accepted again");
  assert.equal(JSON.parse(gh.text).stats.new, 1);
});

test("a blocked device is refused, and its entries leave the board", async () => {
  reset();
  const a = await device(), b = await device();
  await post(await submission(a, [["chase", 1, 10]])); await post(await submission(b, [["chase", 1, 20]]));
  const d = JSON.parse(gh.text); d.banned = [a.id]; gh.text = JSON.stringify(d);
  tick(60);
  const r = await post(await submission(a, [["chase", 1, 99]]));
  assert.equal(r.status, 403); assert.equal(r.lines[0], "err banned device is blocked");
  await post(await submission(b, [["chase", 1, 21]]));
  assert.deepEqual(board("chase.g2").map((e) => e.dev), [b.id]);
  assert.deepEqual(JSON.parse(gh.text).banned, [a.id]);
});

test("a game with other rules is skipped, the rest is kept", async () => {
  reset();
  const a = await device();
  const r = await post(await submission(a, [["chase", 2, 50], ["lava", 1, 60]]));
  assert.deepEqual(r.lines, ["ok", "chase old", "lava 1 1 60 AJH"]);
  assert.equal(board("chase.g2"), undefined);
});

test("when someone else wrote first, the relay reads again; when GitHub fails, it says so", async () => {
  reset();
  const a = await device(), b = await device();
  await post(await submission(a, [["chase", 1, 10]]));
  gh.conflictNext = 2;
  let r = await post(await submission(b, [["chase", 1, 20]]));
  assert.equal(r.status, 200); assert.equal(board("chase.g2").length, 2);
  gh.conflictNext = 9; tick(60);
  r = await post(await submission(b, [["chase", 1, 30]]));
  assert.equal(r.status, 503); assert.equal(r.lines[0], "err busy busy, try again");
  gh.conflictNext = 0; gh.failNext = 1;
  r = await post(await submission(b, [["chase", 1, 30]]));
  assert.equal(r.status, 502);
  r = await post(await submission(b, [["chase", 1, 30]]), {});
  assert.equal(r.status, 503); assert.equal(r.lines[0], "err setup relay has no token");
});

test("the file is valid JSON with one entry on each line, and a hand edit can not break the relay", async () => {
  reset();
  const a = await device(), b = await device();
  await post(await submission(a, [["chase", 1, 10], ["along3", 1, 251]])); await post(await submission(b, [["chase", 1, 20]], { tag: "BOB", hw: "E2" }));
  const lines = gh.text.trimEnd().split("\n");
  assert.equal(lines[0], "{"); assert.equal(lines[5], '"boards":{');
  assert.equal(lines[6], '"chase.g2":[');
  assert.match(lines[7], /^\{"tag":"BOB","score":20,"dev":"[0-9a-f]{12}","hw":"E2","fw":"v9\.1\.0","t":"2026-[\dT:-]+Z"\},$/);
  assert.match(lines[8], /^\{"tag":"AJH","score":10,.*\}$/);
  assert.equal(lines[9], "],"); assert.equal(lines[10], '"along3.g2":[');
  assert.equal(R.serialize(R.parseData(gh.text)), gh.text, "reading and writing again gives the same text");
  // hand edits: rubbish entries, an unknown board, a doubled device
  const d = JSON.parse(gh.text);
  d.boards["chase.g2"].push({ tag: "bad", score: 5, dev: "x" }, { ...d.boards["chase.g2"][0], score: 1 }, null, 7);
  d.boards["pong.g2"] = [{ tag: "AAA", score: 1, dev: "000000000000" }];
  d.stats = "x"; d.banned = "y";
  const clean = R.parseData(JSON.stringify(d));
  assert.equal(clean.boards["chase.g2"].length, 2); assert.equal(clean.boards["pong.g2"], undefined);
  assert.deepEqual(R.parseData("not json"), R.emptyData());
  tick(60);
  gh.text = "this is not JSON";
  assert.equal((await post(await submission(a, [["chase", 1, 11]]))).status, 200, "a broken file is started again");
});

test("GET / and /v1/health answer; the health check asks GitHub", async () => {
  let r = await worker.fetch(new Request("https://relay.test/"), env, {});
  assert.equal(r.status, 200); assert.match(await r.text(), /^TiltRail score relay, v1/);
  r = await worker.fetch(new Request("https://relay.test/v1/health"), env, {});
  assert.match(await r.text(), /token: GitHub accepts it/);
  r = await worker.fetch(new Request("https://relay.test/v1/health"), {}, {});
  assert.match(await r.text(), /token: missing/);
});
