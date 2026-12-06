import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startReviewServer, type ReviewServer } from "../src/review.js";
import { createTasteStore, type TasteEntry, type TasteStore } from "../src/taste.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-review-"));
const BYTES = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
const clipPath = path.join(dir, "clip.mp4");
const secretPath = path.join(dir, "secret.txt");
let store: TasteStore;
let srv: ReviewServer;

const entry = (id: string, p: string, over: Partial<TasteEntry> = {}): TasteEntry => ({ id, path: p, source: "watch:x", createdAt: `2026-12-0${id.length}T00:00:00Z`, hook: `Hook ${id}`, ...over });

before(async () => {
  writeFileSync(clipPath, BYTES);
  writeFileSync(secretPath, "do not serve");
  writeFileSync(path.join(dir, "clip.jpg"), "jpegbytes");
  writeFileSync(path.join(dir, "clip.txt"), "Post text here.\n\nSource: the original video https://youtu.be/x\n");
  store = createTasteStore({ home: dir, fetchViews: async () => 99 });
  await store.add([entry("a", clipPath, { previewPath: path.join(dir, "clip.jpg") }), entry("bb", path.join(dir, "gone.mp4"))]);
  srv = await startReviewServer({ store, token: "tok123" });
});
after(() => srv.close());

interface Res { status: number; headers: http.IncomingHttpHeaders; body: Buffer; text: string }
function call(p: string, o: { method?: string; headers?: Record<string, string>; body?: unknown; host?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = http.request(
      { host: "127.0.0.1", port: srv.port, path: p, method: o.method ?? "GET", headers: { Host: o.host ?? `127.0.0.1:${srv.port}`, ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...o.headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => { const body = Buffer.concat(chunks); resolve({ status: res.statusCode!, headers: res.headers, body, text: body.toString("utf8") }); });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}
const r = (rest: string) => `/r/tok123/${rest}`;

test("binds to the loopback address only and prints a tokened address", () => {
  assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+\/r\/tok123\/$/);
});

test("every path needs the token", async () => {
  assert.equal((await call("/")).status, 404);
  assert.equal((await call("/api/clips")).status, 404);
  assert.equal((await call("/r/wrong/api/clips")).status, 404);
  assert.equal((await call("/r/tok12/api/clips")).status, 404);
  assert.equal((await call(r("api/clips"))).status, 200);
  assert.equal((await call("/r/tok123")).status, 308);
});

test("a bad Host header is rejected, also with the token", async () => {
  assert.equal((await call(r("api/clips"), { host: "evil.example" })).status, 403);
  assert.equal((await call(r("api/clips"), { host: `evil.example:${srv.port}` })).status, 403);
  assert.equal((await call(r("api/clips"), { host: `localhost:${srv.port}` })).status, 200);
  assert.equal((await call(r("api/clips"), { host: "127.0.0.1:1" })).status, 403);
});

test("the page and its files are served, with no way out of the assets folder", async () => {
  const page = await call(r(""));
  assert.equal(page.status, 200);
  assert.match(page.text, /Review Clips/);
  assert.match(String(page.headers["content-security-policy"]), /default-src 'none'/);
  assert.equal((await call(r("review.css"))).status, 200);
  assert.equal((await call(r("review.js"))).headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal((await call(r("fonts/Geist-Variable.woff2"))).headers["content-type"], "font/woff2");
  assert.equal((await call(r("..%2F..%2Fpackage.json"))).status, 404);
  assert.equal((await call(r("fonts/..%2Findex.html"))).status, 404);
  assert.equal((await call(r("nothing.js"))).status, 404);
  assert.equal((await call(r("fonts/nothing.woff2"))).status, 404);
});

test("clips list newest first, without file paths", async () => {
  const body = JSON.parse((await call(r("api/clips"))).text);
  assert.deepEqual(body.entries.map((e: { id: string }) => e.id), ["bb", "a"]);
  assert.equal(body.entries[1].hasPreview, true);
  assert.equal(body.entries[1].postText, "Post text here.\n\nSource: the original video https://youtu.be/x");
  assert.equal(body.entries[0].missing, true);
  assert.ok(!("path" in body.entries[0]) && !("previewPath" in body.entries[1]));
  assert.equal(body.counts.undecided, 2);
});

test("media is only served for ids in the store", async () => {
  assert.equal((await call(r("media/a"))).text, BYTES.toString());
  assert.equal((await call(r("media/bb"))).status, 404, "listed but the file is gone");
  assert.equal((await call(r("media/unknown"))).status, 404);
  assert.equal((await call(r(`media/${encodeURIComponent(secretPath)}`))).status, 404);
  assert.equal((await call(r(`media/${encodeURIComponent(clipPath)}`))).status, 404, "by path is not allowed either");
  assert.equal((await call(r("media/%E0%A4%A"))).status, 404);
  assert.equal((await call(r("preview/a"))).text, "jpegbytes");
  assert.equal((await call(r("preview/bb"))).status, 404);
});

test("range requests return 206 with the right bytes", async () => {
  const mid = await call(r("media/a"), { headers: { Range: "bytes=5-9" } });
  assert.equal(mid.status, 206);
  assert.equal(mid.body.toString(), "56789");
  assert.equal(mid.headers["content-range"], `bytes 5-9/${BYTES.length}`);
  assert.equal(mid.headers["accept-ranges"], "bytes");
  const open = await call(r("media/a"), { headers: { Range: "bytes=30-" } });
  assert.equal(open.status, 206);
  assert.equal(open.body.toString(), BYTES.subarray(30).toString());
  const tail = await call(r("media/a"), { headers: { Range: "bytes=-4" } });
  assert.equal(tail.body.toString(), BYTES.subarray(-4).toString());
  assert.equal((await call(r("media/a"), { headers: { Range: "bytes=500-600" } })).status, 416);
  assert.equal((await call(r("media/a"), { headers: { Range: "bytes=9-3" } })).status, 416);
  assert.equal((await call(r("media/a"), { headers: { Range: "bytes=0-9999" } })).body.length, BYTES.length);
});

test("state-changing requests need the page's own origin and JSON", async () => {
  const body = { id: "a", decision: "keep" };
  assert.equal((await call(r("api/decide"), { method: "POST", body, headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await call(r("api/decide"), { method: "POST", body, headers: { Origin: "null" } })).status, 403);
  assert.equal((await call(r("api/decide"), { method: "POST", body, headers: { Origin: `http://127.0.0.1:${srv.port}`, "Content-Type": "text/plain" } })).status, 415);
  assert.equal((await store.get("a"))?.decision, undefined, "nothing changed");
  assert.equal((await call(r("api/decide"), { method: "POST", body, host: "evil.example" })).status, 403);
});

test("decide, undo and posted round-trip through the store", async () => {
  const origin = { Origin: `http://127.0.0.1:${srv.port}` };
  const post = (rest: string, body: unknown) => call(r(rest), { method: "POST", body, headers: origin });
  const kept = await post("api/decide", { id: "a", decision: "keep", note: "great pacing" });
  assert.equal(kept.status, 200);
  assert.equal(JSON.parse(kept.text).decision, "keep");
  assert.equal((await store.get("a"))?.note, "great pacing");
  assert.equal((await post("api/decide", { id: "a", decision: "maybe" })).status, 400);
  assert.equal((await post("api/decide", { id: "zzz", decision: "keep" })).status, 404);
  assert.equal((await post("api/posted", { id: "a", url: "https://youtu.be/75-H-i9ctkE" })).status, 200);
  assert.equal((await post("api/posted", { id: "a", url: "ftp://x" })).status, 400);
  assert.equal((await store.get("a"))?.postedUrl, "https://youtu.be/75-H-i9ctkE");
  const undone = await post("api/undo", { id: "a" });
  assert.equal(JSON.parse(undone.text).decision, undefined);
  assert.equal((await store.get("a"))?.decision, undefined);
  assert.equal((await call(r("api/decide"), { method: "POST", body: {}, headers: origin })).status, 400);
});

test("refresh-views runs in the background and reports progress", async () => {
  const origin = { Origin: `http://127.0.0.1:${srv.port}` };
  await call(r("api/decide"), { method: "POST", body: { id: "a", decision: "keep" }, headers: origin });
  const started = await call(r("api/refresh-views"), { method: "POST", body: {}, headers: origin });
  assert.equal(started.status, 202);
  let status = JSON.parse((await call(r("api/views-status"))).text);
  for (let i = 0; status.running && i < 50; i++) {
    await new Promise((res) => setTimeout(res, 20));
    status = JSON.parse((await call(r("api/views-status"))).text);
  }
  assert.equal(status.running, false);
  assert.equal(status.finished, true);
  assert.equal((await store.get("a"))?.views, 99);
});

test("other methods are refused", async () => {
  assert.equal((await call(r("api/clips"), { method: "DELETE" })).status, 405);
});
