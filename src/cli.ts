#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClips, exitWhenPrinted, formatTime, hasCommand, getTranscript, getVideoInfo, searchTranscript, type ClipJob } from "./core.js";
import { parseFixes } from "./captions.js";
import { parseFocus } from "./stack.js";
import { startMcpServer } from "./mcp.js";

const HELP = `clipsfarm — parallel YouTube clipping for humans and AI agents

Usage:
  clipsfarm clip <url> <start> <end> [--label name] [--out dir]
      [--viral] [--title "hook text"] [--no-captions] [--accent "#FFE600"] [--background "#000000"|blur]
      [--fix "from=to"]... [--no-autofix] [--no-preview] [--vertical] [--precise]
      [--layout fit|stack] [--focus left|center|right|x,y]
  clipsfarm batch <jobs.json> [--out dir]       Run many clips concurrently
  clipsfarm roundup <job.json> [--out dir]      Join moments from several videos into one short (see below)
  clipsfarm info <url>                          Title, duration, chapters
  clipsfarm transcript <url> [--lang en]        Timestamped transcript
  clipsfarm search <url> <query...>             Find where something is said
  clipsfarm signals <url> [--comments 300]      What viewers flagged: timestamped comments, chat bursts, most replayed
  clipsfarm review [--port N] [--no-open]       Keep or kill clips on a local page; clipsfarm learns your taste
  clipsfarm taste [sync]                        What you keep and kill, posted view counts; sync reads the counts now
  clipsfarm mcp [--out dir]                     Start the MCP server (stdio)
  clipsfarm setup                               Check yt-dlp and ffmpeg, fetch what is missing, download the caption model

Live streams, clipped as they happen (needs whisper.cpp, see setup):
  clipsfarm live <url> --when "phrase" [--when "another"] [--ai] [--for 60m] [--before 20] [--after 10]
      [--title "hook text"] [--plain] [--max-clips 20] [--cooldown 90] [--out dir]
      Listens to a stream that is live now and cuts a clip each time a phrase is said (--when may be repeated or hold
      comma-separated phrases). --ai also clips strong moments the AI picker finds. Ctrl+C finishes clips already triggered.

Watches (find new videos on a schedule and auto-clip them):
  clipsfarm watch add "<category>" --every 6h [--max-age 72h] [--min-views 1000]
      [--clips 2] [--seconds 45] [--videos 3] [--picker auto|ai|audience|heatmap|transcript]
      [--plain] [--no-auto] [--live] [--name id] [--out dir]
  clipsfarm watch list | remove <id> | run [id] [--force] | inbox [--status s]
  clipsfarm watch install | uninstall | status    Background job (launchd on macOS)
  clipsfarm watch daemon                          Or keep a foreground loop running

jobs.json: [{ "url": "...", "start": "1:23", "end": "1:58", "label": "hook", "vertical": true }, ...]
  (viral jobs also take "corrections": [{"from": "invidious", "to": "NVIDIA's"}], "autoFix": false, "preview": false,
   "layout": "stack", "focus": "left" | {"x": 0.3, "y": 0.4})
roundup job.json: { "title": "one header for all parts", "segments": [{ "url": "...", "start": "0:53", "end": "1:06", "source": "label" }, ...
  2 to 12 segments, 180s at most], "description": "...", "label": "name", "layout": "stack" } (see examples/roundup.json)
--layout stack (viral, widescreen videos): the whole frame on top, a close-up of the speaker below it. The close-up finds
faces by itself; --focus left|center|right|x,y (fractions 0..1 of the frame) aims it by hand instead.
--fix "open ai=OpenAI" fixes a caption word (repeat the flag, or separate pairs with ";"). Captions are also auto-corrected
from the video's title and description unless --no-autofix. Each clip gets a <name>.jpg preview strip unless --no-preview.

Live streams: times are relative to now, e.g. \`clipsfarm clip <live-url> -60 now\` = the last minute.
Negative times on regular videos count back from the end.

Env: CLIPSFARM_CONCURRENCY (default min(6, cpus)), CLIPSFARM_MAX_CLIP_SEC (default 600)
Legacy CLIPSWARM_* environment names and the clipswarm command remain supported.`;

const BOOLEAN_FLAGS = new Set(["--ai", "--vertical", "--precise", "--viral", "--no-captions", "--plain", "--no-auto", "--live", "--force", "--no-autofix", "--no-preview", "--no-open"]);

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.has(a)) {
        // --fix may be repeated: keep every value, joined with ";". --when too, joined with a newline.
        const prev = flags[a.slice(2)];
        flags[a.slice(2)] =
          (a === "--fix" || a === "--when") && typeof prev === "string" ? `${prev}${a === "--fix" ? ";" : "\n"}${argv[++i]}` : argv[++i];
      }
      else flags[a.slice(2)] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

function layoutFlag(v: string | undefined): "fit" | "stack" | undefined {
  if (v === undefined || v === "fit" || v === "stack") return v;
  throw new Error('--layout must be "fit" or "stack"');
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  // "clipsfarm review --help" must print the help, never start the server (or a follow, a watch, a render).
  if ("help" in flags || rest[0] === "-h") return console.log(HELP);
  const outDir = path.resolve(typeof flags.out === "string" ? flags.out : "clips");
  const lang = typeof flags.lang === "string" ? flags.lang : undefined;

  switch (cmd) {
    case "mcp":
      return startMcpServer(outDir);

    case "clip": {
      const [url, start, end] = pos;
      if (!url || start === undefined || end === undefined) throw new Error("usage: clipsfarm clip <url> <start> <end>");
      const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
      const job: ClipJob = {
        url, start, end,
        label: str("label"),
        vertical: !!flags.vertical,
        precise: !!flags.precise,
        style: flags.viral ? "viral" : undefined,
        title: str("title"),
        captions: flags["no-captions"] ? false : undefined,
        background: str("background"),
        accent: str("accent"),
        corrections: parseFixes(str("fix")),
        autoFix: flags["no-autofix"] ? false : undefined,
        preview: flags["no-preview"] ? false : undefined,
        layout: layoutFlag(str("layout")),
        focus: parseFocus(str("focus")),
      };
      return report(await createClips([job], outDir), outDir);
    }

    case "batch": {
      if (!pos[0]) throw new Error("usage: clipsfarm batch <jobs.json>");
      const jobs = JSON.parse(await readFile(pos[0], "utf8")) as ClipJob[];
      return report(await createClips(jobs, outDir), outDir);
    }

    case "roundup":
      return (await import("./roundup.js")).roundupCommand(pos, flags, outDir);

    case "setup":
      return setup();

    case "live":
      return (await import("./live.js")).liveCommand(pos, flags, outDir);

    case "watch":
      return watchCmd(pos, flags);

    case "info":
      return console.log(JSON.stringify(await getVideoInfo(pos[0]), null, 2));

    case "transcript":
      for (const s of await getTranscript(pos[0], lang)) console.log(`[${formatTime(s.start)}] ${s.text}`);
      return;

    case "search": {
      const [url, ...q] = pos;
      for (const h of await searchTranscript(url, q.join(" "), { lang }))
        console.log(`${h.timestamp}  (${formatTime(h.start)}-${formatTime(h.end)})  ${h.text}\n`);
      return;
    }

    case "signals": {
      if (!pos[0]) throw new Error("usage: clipsfarm signals <url> [--comments 300]");
      const { getAudienceSignals, formatSignals } = await import("./signals.js");
      const max = typeof flags.comments === "string" ? Number(flags.comments) : undefined;
      return console.log(formatSignals(await getAudienceSignals(pos[0], { maxComments: max && max > 0 ? max : undefined })));
    }

    case "review": {
      const port = typeof flags.port === "string" ? Number(flags.port) : undefined;
      if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) throw new Error("--port must be a number from 0 to 65535");
      return (await import("./review.js")).runReview({ port, open: !flags["no-open"] });
    }

    case "taste": {
      const t = await import("./taste.js");
      if (pos[0] === "sync") return console.log(t.formatSync(await t.syncViews({ force: !!flags.force })));
      if (pos[0] !== undefined) throw new Error('usage: clipsfarm taste [sync]');
      console.log((await t.tasteSummary()) || "Not enough decisions yet to learn from (needs 3 kept or killed clips). Run: clipsfarm review");
      return console.log(`\n${t.formatCounts(await t.tasteCounts())}`);
    }

    default:
      console.log(HELP);
      if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 1;
  }
}

async function watchCmd(pos: string[], flags: Record<string, string | true>) {
  const w = await import("./watch.js");
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const num = (k: string) => (str(k) !== undefined ? Number(str(k)) : undefined);
  const [sub, arg] = pos;
  switch (sub) {
    case "add": {
      if (!arg) throw new Error('usage: clipsfarm watch add "<category>" --every 6h');
      const maxAge = str("max-age");
      const watch = await w.addWatch({
        query: arg,
        id: str("name"),
        everyMinutes: w.parseInterval(str("every") ?? "6h"),
        maxAgeHours: maxAge ? w.parseInterval(maxAge.match(/^\d+$/) ? `${maxAge}h` : maxAge) / 60 : undefined,
        minViews: num("min-views"),
        clipsPerVideo: num("clips"),
        clipSeconds: num("seconds"),
        maxVideosPerRun: num("videos"),
        style: flags.plain ? "plain" : undefined,
        autoClip: flags["no-auto"] ? false : undefined,
        includeLive: flags.live ? true : undefined,
        picker: str("picker") as never,
        outDir: str("out") ? path.resolve(str("out")!) : undefined,
      });
      console.log(`✓ Watching "${watch.query}" every ${watch.everyMinutes} min (id: ${watch.id})`);
      const { installed } = await w.schedulerStatus();
      if (!installed) console.log("  Start the background job with: clipsfarm watch install   (or run now: clipsfarm watch run --force)");
      return;
    }
    case "list":
    case undefined: {
      const list = await w.listWatches();
      if (!list.length) return console.log('No watches. Add one: clipsfarm watch add "ai news" --every 6h');
      for (const x of list)
        console.log(`${x.id}  "${x.query}"  every ${x.everyMinutes}m  last: ${x.lastRunAt ?? "never"}  next: ${x.nextRunAt}`);
      console.log(`\nScheduler: ${(await w.schedulerStatus()).detail}`);
      return;
    }
    case "remove":
      return console.log((await w.removeWatch(arg)) ? `✓ Removed ${arg}` : `No watch "${arg}"`);
    case "run": {
      const reports = arg ? [await w.runWatch(arg)] : await w.runDue(!!flags.force);
      if (!reports.length) console.log(`[${new Date().toISOString()}] nothing due`);
      for (const r of reports) {
        console.log(`[${new Date().toISOString()}] ${r.watchId}: ${r.found} new video(s), ${r.clipped} clip(s)`);
        for (const i of r.inbox) console.log(`  ${i.status.padEnd(15)} ${i.title}${i.clips ? `\n${i.clips.map((c) => `                  → ${c}`).join("\n")}` : ""}${i.note ? `\n                  ${i.note}` : ""}`);
        for (const e of r.errors) console.log(`  ✗ ${e}`);
      }
      return;
    }
    case "inbox": {
      const items = await w.getInbox({ status: str("status") as never, watchId: arg });
      for (const i of items) console.log(`${i.status.padEnd(15)} [${i.watchId}] ${i.title}  ${i.url}${i.clips ? `\n${i.clips.map((c) => `                → ${c}`).join("\n")}` : ""}`);
      if (!items.length) console.log("Inbox is empty.");
      return;
    }
    case "install":
      return console.log(await w.installScheduler(fileURLToPath(import.meta.url)));
    case "uninstall":
      return console.log(await w.uninstallScheduler());
    case "status":
      console.log((await w.schedulerStatus()).detail);
      await w.listWatches(); // an installed job still does nothing when the saved watches can't be read: fail with why
      return;
    case "daemon":
      console.log("clipsfarm watch daemon: checking every minute (Ctrl+C to stop)");
      for (;;) {
        // Saved watches that can't be read may be repaired while this runs: say so and look again.
        const reports = await w.runDue().catch((e: Error) => (console.error(`[${new Date().toISOString()}] Error: ${e.message}`), []));
        for (const r of reports) console.log(`[${new Date().toISOString()}] ${r.watchId}: ${r.found} new, ${r.clipped} clips${r.errors.length ? `, ${r.errors.length} errors` : ""}`);
        await new Promise((r) => setTimeout(r, 60_000));
      }
    default:
      throw new Error(`Unknown watch command "${sub}". Try: add, list, remove, run, inbox, install, uninstall, status, daemon`);
  }
}

async function setup() {
  const { WHISPER_MODEL } = await import("./viral.js");
  const { existsSync } = await import("node:fs");
  const { mkdir, rename } = await import("node:fs/promises");
  const win = process.platform === "win32";
  // yt-dlp, ffmpeg and ffprobe: report each, install what is missing, update the managed yt-dlp.
  const { setupTools } = await import("./tools.js");
  let missing = !(await setupTools(console.log));
  const checks: [string, string, boolean][] = [
    ["whisper-cli", win ? "download a whisper.cpp release (optional: captions for live streams)" : "brew install whisper-cpp  (optional: captions for live streams)", false],
    ["claude", "npm i -g @anthropic-ai/claude-code  (optional: AI-picked moments for watches)", false],
  ];
  for (const [bin, hint, required] of checks) {
    const ok = hasCommand(bin);
    if (!ok && required) missing = true;
    console.log(`${ok ? "✓" : required ? "✗" : "–"} ${bin}${ok ? "" : `  →  ${hint}`}`);
  }
  if (missing) process.exitCode = 1;
  if (!hasCommand("whisper-cli") && !hasCommand("whisper-cpp")) return console.log("Skipping the whisper model (whisper.cpp not installed).");
  if (existsSync(WHISPER_MODEL)) return console.log(`✓ whisper model at ${WHISPER_MODEL}`);
  console.log(`Downloading whisper model (~140MB) to ${WHISPER_MODEL} ...`);
  const res = await fetch("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin");
  if (!res.ok) throw new Error(`Model download failed: HTTP ${res.status}`);
  await mkdir(path.dirname(WHISPER_MODEL), { recursive: true });
  await writeFile(WHISPER_MODEL + ".part", Buffer.from(await res.arrayBuffer()));
  await rename(WHISPER_MODEL + ".part", WHISPER_MODEL);
  console.log("✓ whisper model ready");
}

async function report(results: Awaited<ReturnType<typeof createClips>>, outDir: string) {
  for (const r of results)
    console.log(
      r.ok
        ? `✓ ${r.path}  (${(r.elapsedMs / 1000).toFixed(1)}s)` +
          (r.previewPath ? `\n  preview: ${r.previewPath}` : "") +
          (r.captionFixes?.length
            ? `\n  caption fixes: ${r.captionFixes.map((f) => `"${f.from}" → "${f.to}"${f.count > 1 ? ` ×${f.count}` : ""} (${f.auto ? "auto" : "yours"})`).join(", ")}`
            : "") +
          (r.warnings ? `\n  ⚠ ${r.warnings.join("\n  ⚠ ")}` : "")
        : `✗ ${r.job.url} ${r.job.start}-${r.job.end}: ${r.error}`,
    );
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(results, null, 2)).catch(() => {});
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  return exitWhenPrinted(1);
});
