/**
 * `clipsfarm review`: a small local web page for keeping and killing clips.
 *
 * Plain Node `http`, bound to 127.0.0.1 only. Every path starts with a random
 * token (`/r/<token>/...`), the Host header must be the loopback address and
 * the port we listen on, and state-changing requests must come from the page
 * itself, so no other web page on this machine can read or change anything.
 * Media is only ever served for clips listed in taste.json.
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countEntries, tasteStore, type TasteEntry, type TasteStore } from "./taste.js";

const ASSETS = fileURLToPath(new URL("../assets/review/", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const MAX_BODY = 64 * 1024;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface ReviewServer {
  port: number;
  token: string;
  /** The address to open, with the token. */
  url: string;
  close(): Promise<void>;
}

export interface ReviewOptions {
  store?: TasteStore;
  /** 0 (default) lets the OS pick a free port. */
  port?: number;
  assetsDir?: string;
  token?: string;
}

/** What the page gets for one entry: no file paths, and whether the files are there. */
export async function publicEntry(e: TasteEntry): Promise<Record<string, unknown>> {
  const { path: file, previewPath, ...rest } = e;
  const missing = !(await stat(file).then((s) => s.isFile(), () => false));
  const hasPreview = !!previewPath && (await stat(previewPath).then((s) => s.isFile(), () => false));
  // What gets pasted under the video: the .txt next to the clip (post text plus the credit line), else the description.
  const sidecar = await readFile(file.replace(/\.[^./\\]+$/, "") + ".txt", "utf8").catch(() => undefined);
  const postText = sidecar?.trim() ? sidecar.trim() : e.description;
  return { ...rest, missing, hasPreview, ...(postText ? { postText } : {}) };
}

function parseRange(header: string, size: number): { start: number; end: number } | "invalid" | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return header ? "invalid" : undefined;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start > end || start >= size ? "invalid" : { start, end };
}

export async function startReviewServer(opts: ReviewOptions = {}): Promise<ReviewServer> {
  const store = opts.store ?? tasteStore();
  const assets = path.resolve(opts.assetsDir ?? ASSETS);
  const token = opts.token ?? randomBytes(18).toString("base64url");
  const tokenBuf = Buffer.from(token);
  let port = 0;

  const views = { running: false, done: 0, total: 0, warnings: 0, finished: false };

  const send = (res: http.ServerResponse, status: number, body: string | Buffer, type = "application/json; charset=utf-8", extra: http.OutgoingHttpHeaders = {}) => {
    res.writeHead(status, {
      "Content-Type": type,
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": CSP,
      ...extra,
    });
    res.end(body);
  };
  const json = (res: http.ServerResponse, status: number, data: unknown) => send(res, status, JSON.stringify(data));
  const notFound = (res: http.ServerResponse) => send(res, 404, "Not found", "text/plain; charset=utf-8");

  const allowedHosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];

  async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) throw Object.assign(new Error("Request too large"), { status: 413 });
      chunks.push(c as Buffer);
    }
    if (!chunks.length) return {};
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
      throw Object.assign(new Error("The request body is not valid JSON"), { status: 400 });
    }
  }

  async function serveFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string) {
    const st = await stat(file).catch(() => undefined);
    if (!st?.isFile()) return notFound(res);
    const range = parseRange(String(req.headers.range ?? ""), st.size);
    const base: http.OutgoingHttpHeaders = {
      "Content-Type": type,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": CSP,
    };
    if (range === "invalid") {
      res.writeHead(416, { ...base, "Content-Range": `bytes */${st.size}` });
      return void res.end();
    }
    const { start, end } = range ?? { start: 0, end: st.size - 1 };
    res.writeHead(range ? 206 : 200, {
      ...base,
      "Content-Length": st.size === 0 ? 0 : end - start + 1,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${st.size}` } : {}),
    });
    if (req.method === "HEAD" || st.size === 0) return void res.end();
    const stream = createReadStream(file, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const host = String(req.headers.host ?? "").toLowerCase();
    if (!allowedHosts().includes(host)) return send(res, 403, "Forbidden", "text/plain; charset=utf-8");
    const url = new URL(req.url ?? "/", `http://${host}`);
    const m = /^\/r\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const given = Buffer.from(m?.[1] ?? "");
    if (!m || given.length !== tokenBuf.length || !timingSafeEqual(given, tokenBuf)) return notFound(res);
    const rest = m[2] ?? "";
    if (rest === "") {
      res.writeHead(308, { Location: `/r/${token}/`, "Cache-Control": "no-store" });
      return void res.end();
    }
    const sub = rest.slice(1);
    const method = req.method ?? "GET";

    if (method === "POST") {
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedHosts().some((h) => origin === `http://${h}`)) return send(res, 403, "Forbidden", "text/plain; charset=utf-8");
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "Send JSON." });
      const body = await readBody(req);
      const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : undefined);
      const id = str("id");
      try {
        switch (sub) {
          case "api/decide": {
            if (!id || (body.decision !== "keep" && body.decision !== "kill")) return json(res, 400, { error: "Needs an id and a decision of keep or kill." });
            if (!(await store.get(id))) return json(res, 404, { error: "No such clip." });
            return json(res, 200, await publicEntry(await store.decide(id, body.decision, str("note"))));
          }
          case "api/undo": {
            if (!id) return json(res, 400, { error: "Needs an id." });
            if (!(await store.get(id))) return json(res, 404, { error: "No such clip." });
            return json(res, 200, await publicEntry(await store.undecide(id)));
          }
          case "api/posted": {
            if (!id || str("url") === undefined) return json(res, 400, { error: "Needs an id and a url." });
            if (!(await store.get(id))) return json(res, 404, { error: "No such clip." });
            return json(res, 200, await publicEntry(await store.setPosted(id, str("url")!)));
          }
          case "api/refresh-views": {
            if (!views.running) {
              Object.assign(views, { running: true, done: 0, total: 0, warnings: 0, finished: false });
              void store
                .syncViews({ force: true, onProgress: (done, total) => Object.assign(views, { done, total }) })
                .then((r) => (views.warnings = r.warnings.length))
                .catch(() => (views.warnings += 1))
                .finally(() => Object.assign(views, { running: false, finished: true }));
            }
            return json(res, 202, views);
          }
          default:
            return notFound(res);
        }
      } catch (e) {
        // Bad input the store refuses (a posted link that isn't http or https, say) is the caller's mistake.
        return json(res, 400, { error: (e as Error).message });
      }
    }

    if (method !== "GET" && method !== "HEAD") return send(res, 405, "Method not allowed", "text/plain; charset=utf-8", { Allow: "GET, HEAD, POST" });

    if (sub === "api/clips") {
      const entries = await store.list();
      return json(res, 200, { entries: await Promise.all(entries.map(publicEntry)), counts: countEntries(entries) });
    }
    if (sub === "api/views-status") return json(res, 200, views);

    const media = /^(media|preview)\/([^/]+)$/.exec(sub);
    if (media) {
      let key = "";
      try {
        key = decodeURIComponent(media[2]).slice(0, 200);
      } catch {
        return notFound(res);
      }
      const entry = await store.get(key);
      if (!entry || entry.id !== key) return notFound(res);
      if (media[1] === "media") return serveFile(req, res, entry.path, "video/mp4");
      return entry.previewPath ? serveFile(req, res, entry.previewPath, "image/jpeg") : notFound(res);
    }

    // Static files shipped with the package: a short whitelist of names, never a path taken from the request as is.
    const file = sub === "" ? "index.html" : sub;
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?$/.test(file) || file.includes("..")) return notFound(res);
    const full = path.join(assets, file);
    const type = TYPES[path.extname(file)];
    if (!type || !full.startsWith(assets + path.sep)) return notFound(res);
    return serveFile(req, res, full, type);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: Error & { status?: number }) => {
      if (res.headersSent) return void res.destroy();
      json(res, e.status ?? 500, { error: e.message });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  const sockets = new Set<import("node:net").Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  return {
    port,
    token,
    url: `http://127.0.0.1:${port}/r/${token}/`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      }),
  };
}

/** Opens a page in the default browser. Never throws. */
export function openInBrowser(url: string): void {
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const p = spawn(cmd, args, { stdio: "ignore", detached: true });
    p.on("error", () => {});
    p.unref();
  } catch {
    /* the address is printed anyway */
  }
}

/** The `clipsfarm review` command: runs until Ctrl+C. */
export async function runReview(opts: { port?: number; open?: boolean } = {}): Promise<void> {
  if (!existsSync(path.join(ASSETS, "index.html"))) throw new Error(`The review page files are missing (${ASSETS}).`);
  const s = await startReviewServer({ port: opts.port });
  console.log(`Review page: ${s.url}`);
  console.log("Press Ctrl+C to stop.");
  if (opts.open !== false) openInBrowser(s.url);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await s.close();
}
