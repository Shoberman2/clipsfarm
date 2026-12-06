# clipsfarm

[![CI](https://github.com/Shoberman2/clipsfarm/actions/workflows/ci.yml/badge.svg)](https://github.com/Shoberman2/clipsfarm/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/clipsfarm)](https://www.npmjs.com/package/clipsfarm) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Open-source, agent-native video clipping.** Point any number of AI agents at YouTube videos *or live streams*, and get ready-to-post viral shorts back: 9:16, a hook header, and word-by-word captions. Runs on your machine, with no API keys and no subscription.

<p align="center"><img src="docs/demo.gif" alt="A clipsfarm viral clip: a white header card reading 'Earth, from the way to the Moon' above the full video of a crescent Earth seen from the Orion spacecraft, with word-by-word captions below" width="300"></p>

<p align="center"><sub>Made with one command: <code>clipsfarm clip https://youtu.be/IfRqrrBbT-Y 47.45 52.8 --viral --title "Earth, from the way to the Moon"</code><br>Footage: NASA. No endorsement implied.</sub></p>

```
"Get me the 3 best moments from each of these 10 podcasts as shorts"
        │
        ├─ clipper agent 1 ─┐
        ├─ clipper agent 2 ─┼─► clipsfarm MCP ─► yt-dlp ─► ffmpeg ─► clips/*_viral.mp4
        └─ clipper agent N ─┘     shared queue, cached transcripts, retries
```

## What it makes

Ten real clips, all made with the commands in this README. Click one for the version with sound.

<table>
<tr>
<td align="center" valign="top"><a href="docs/gallery/mars-landing.mp4"><img src="docs/gallery/mars-landing.gif" width="140" alt="The last 20 meters of a Mars landing, with word-by-word captions"></a><br><sub>Radio call-outs fixed with <code>corrections</code></sub></td>
<td align="center" valign="top"><a href="docs/gallery/looking-back.mp4"><img src="docs/gallery/looking-back.gif" width="140" alt="A crescent Earth seen from the Orion spacecraft under the header Looking back at all of us"></a><br><sub>A quote as the header</sub></td>
<td align="center" valign="top"><a href="docs/gallery/moon-up-close.mp4"><img src="docs/gallery/moon-up-close.gif" width="140" alt="The Moon seen from Orion while an astronaut describes it"></a><br><sub>The whole frame, never cropped</sub></td>
<td align="center" valign="top"><a href="docs/gallery/last-message.mp4"><img src="docs/gallery/last-message.gif" width="140" alt="Orion and the Moon with a blurred background behind the video"></a><br><sub><code>background: "blur"</code></sub></td>
<td align="center" valign="top"><a href="docs/gallery/moon-in-3d.mp4"><img src="docs/gallery/moon-in-3d.gif" width="140" alt="The Moon's surface seen from Orion with blue caption highlights"></a><br><sub><code>accent: "#7CC4FF"</code></sub></td>
</tr>
<tr>
<td align="center" valign="top"><a href="docs/gallery/moon-speech.mp4"><img src="docs/gallery/moon-speech.gif" width="140" alt="President Kennedy speaking at Rice University in 1962: the whole frame on top and a close-up of the speaker below"></a><br><sub><code>layout: "stack"</code>, aimed with <code>focus</code></sub></td>
<td align="center" valign="top"><a href="docs/gallery/next-great-voyage.mp4"><img src="docs/gallery/next-great-voyage.gif" width="140" alt="The Artemis II rocket lifting off, filling the whole phone screen"></a><br><sub>A vertical source fills the screen</sub></td>
<td align="center" valign="top"><a href="docs/gallery/most-replayed.mp4"><img src="docs/gallery/most-replayed.gif" width="140" alt="NASA broadcast graphics as the crew nears the Apollo 13 distance record"></a><br><sub>The most replayed part of a 10-hour broadcast</sub></td>
<td align="center" valign="top"><a href="docs/gallery/roundup.mp4"><img src="docs/gallery/roundup.gif" width="140" alt="A rocket lifting off with the label Artemis I, 2022 in the corner"></a><br><sub>A roundup: three videos, one short</sub></td>
<td align="center" valign="top"><a href="docs/gallery/live-from-orbit.mp4"><img src="docs/gallery/live-from-orbit.gif" width="140" alt="Earth seen from the space station"></a><br><sub>Cut from a live stream, 6 seconds after asking</sub></td>
</tr>
</table>

<sub>Eight of them are one batch file, <a href="examples/gallery.json"><code>examples/gallery.json</code></a>. The roundup is <a href="examples/roundup.json"><code>examples/roundup.json</code></a>, and the live one is <code>clipsfarm clip https://www.youtube.com/@NASA/live -15 now --viral --title "Earth from the space station, seconds ago"</code>. Footage: NASA, including its film of President Kennedy's 1962 speech at Rice University. No endorsement implied.</sub>

## Why clipsfarm

OpusClip-style apps decide for you what's "viral". clipsfarm gives **your agent** the tools to decide, then does the production work:

- **Viral format built in**: 1080×1920, a hook header card, the **whole** video frame (never cropped or zoomed), and animated captions that highlight each word as it's spoken. The layout adapts to the source's shape.
- **YouTube videos *and* live streams**: clip what just happened on a live stream (`start: -60, end: "now"`), or what aired at 8:41pm.
- **Follows a live stream by itself**: `clipsfarm live <url> --when "interest rates"` listens as the stream airs and cuts a clip each time the phrase is said, or whenever the AI spots a strong moment. See [Follow a live stream](#follow-a-live-stream-and-clip-it-as-things-are-said).
- **Picks what viewers already flagged**: timestamped comments, bursts of live chat and the most-replayed parts, with the evidence shown next to every pick. See [What viewers already flagged](#what-viewers-already-flagged).
- **Learns your taste**: keep or kill clips on a small local page. Your decisions, your reasons and the view counts of what you posted steer the next picks. See [It learns what you keep](#it-learns-what-you-keep).
- **Roundups**: one short from moments in several videos, with a label on each part saying where it comes from. See [Roundups](#roundups-one-short-from-several-videos).
- **Fills the phone screen without cropping**: `--layout stack` puts a close-up of whoever is speaking under the full frame. See [Stack layout](#stack-layout-the-full-frame-plus-a-close-up-of-the-speaker).
- **Spells names right, and shows its work**: captions are corrected from the video's own title and description, and every clip comes with a preview strip so the agent that made it can check it. See [Captions that spell names right](#captions-that-spell-names-right).
- **Nothing to install but Node**: clipsfarm fetches and updates its own yt-dlp and ffmpeg. See [Nothing to install but Node](#nothing-to-install-but-node).
- **Captions from real word timings**: YouTube's auto-captions for regular videos, and local [whisper.cpp](https://github.com/ggml-org/whisper.cpp) for live streams. Free and offline.
- **Runs on autopilot**: give it a category and a schedule ("netflix stock, every 6h"), and it finds new videos, has AI pick the moments and write the hooks, and renders the clips in the background.
- **Built for swarms**: dozens of parallel jobs across many videos and many simultaneous agents, all through one shared queue. Transcripts are fetched once per video, and one bad job never sinks a batch.
- **Fast and frugal**: downloads only the seconds you clip (not the whole 3-hour stream), and uses hardware encoding on macOS. An 8-minute video became 3 captioned vertical clips in 66 seconds on a MacBook Pro: [how it was measured](docs/BENCHMARK.md).
- **Works with any ffmpeg**: text is rendered by clipsfarm itself, so stock builds without `drawtext`/`libass` (e.g. Homebrew's) work fine.

## Install

**1. Node 20 or newer is the only thing you need.**

```bash
npx -y clipsfarm setup     # checks everything, fetches what is missing, offers the caption model (~140MB)
```

To run the newest code straight from GitHub, or if npm does not have this version yet, write `github:Shoberman2/clipsfarm` wherever a command says `clipsfarm` after `npx -y`. That fetches and builds the code before each start (about ten seconds), so the npm package is the better choice for everyday use:

```bash
npx -y github:Shoberman2/clipsfarm setup
```

clipsfarm needs yt-dlp and ffmpeg, and it gets them itself the first time they are needed (details in [Nothing to install but Node](#nothing-to-install-but-node)). If you already have them, it uses yours:

```bash
brew install yt-dlp ffmpeg whisper-cpp     # macOS, optional
# Linux, optional: pip install -U yt-dlp && sudo apt install ffmpeg   (+ whisper.cpp for live captions)
```

`whisper-cpp` is optional and is the one tool clipsfarm does not fetch. Without it, everything works, but live-stream clips render without captions.

### Renamed from clipswarm

The project was renamed to clipsfarm in v0.2.0. The old `clipswarm` command, the `CLIPSWARM_*` environment variables and existing `~/.clipswarm` data keep working. New installs should use `clipsfarm`.

> YouTube regularly breaks older yt-dlp versions, and that used to be the #1 cause of failures. clipsfarm now notices that kind of error, updates its own yt-dlp and retries. If you manage yt-dlp yourself (`CLIPSFARM_YTDLP`, or `CLIPSFARM_NO_AUTO_INSTALL=1`), keep it up to date with `yt-dlp -U` / `brew upgrade yt-dlp`.

**2. Add it to your AI app:**

| App | How |
|---|---|
| **Claude Code** (recommended, includes the `clipper` agent) | `/plugin marketplace add Shoberman2/clipsfarm` then `/plugin install clipsfarm@clipsfarm` |
| Claude Code (MCP only) | `claude mcp add clipsfarm -- npx -y clipsfarm mcp --out ./clips` |
| **Claude Desktop** | Settings → Developer → Edit Config, add the JSON below |
| **ChatGPT desktop app / Codex** | `codex mcp add clipsfarm -- npx -y clipsfarm mcp` (shared by Codex CLI, the IDE extension and the ChatGPT desktop app) |
| Cursor | `~/.cursor/mcp.json`, JSON below |
| VS Code | `code --add-mcp '{"name":"clipsfarm","command":"npx","args":["-y","clipsfarm","mcp"]}'` |
| Gemini CLI | `gemini mcp add clipsfarm npx -y clipsfarm mcp` |

```json
{ "mcpServers": { "clipsfarm": { "command": "npx", "args": ["-y", "clipsfarm", "mcp", "--out", "/Users/you/clips"] } } }
```

> **Why not claude.ai or ChatGPT on the web?** Those only connect to *hosted* servers. Hosting a YouTube downloader means datacenter IP blocks, Terms of Service exposure, and shipping 50MB videos through a chat window. clipsfarm runs locally, where all three problems disappear.

## Use it

In Claude Code with the plugin installed:

> Spawn a clipper agent for each of these videos in parallel and get me the 3 strongest moments from each as viral shorts: <url1> <url2> <url3>

> Clip the last 60 seconds of https://www.youtube.com/@aljazeeraenglish/live as a viral short.

Each `clipper` agent reads its video's transcript, picks self-contained moments, writes a hook for each, and calls `create_clips`. They all run at once.

## The viral format

| Option | Default | |
|---|---|---|
| `style` | `"plain"` | `"viral"` for the 9:16 format |
| `title` | video title | The header hook. Agents should write a punchy one (≤10 words); `""` for no header |
| `background` | `"#000000"` | Colour behind the video (or `"blur"`) |
| `captions` | `true` | Word-by-word captions, 1–3 words at a time, current word highlighted |
| `accent` | `"#FFE600"` | Highlight colour |
| `layout` | `"fit"` | `"stack"` adds a close-up of the speaker under the full frame (see [Stack layout](#stack-layout-the-full-frame-plus-a-close-up-of-the-speaker)) |
| `focus` | automatic | Stack only: aim the close-up by hand with `"left"`, `"center"`, `"right"` or `{x, y}` |
| `corrections` | none | Spelling fixes for the burned-in captions, e.g. `[{"from": "invidious", "to": "NVIDIA's"}]` |
| `autoFix` | `true` | Correct names in the captions from the video's title, channel and description |
| `preview` | `true` | Write a `<name>.jpg` strip of 4 frames next to the clip |
| `description` | none | Post text to paste when uploading (any style). Saved next to the clip as `<name>.txt`, followed by a credit line to the source video that clipsfarm builds from its metadata. Scheduled watches write one for every AI-picked clip |

**The full frame is always shown.** clipsfarm never crops or zooms, because what matters in a video (a spreadsheet, a chart, a second speaker) can be anywhere in the frame. The layout follows the source:

| Source | Layout |
|---|---|
| Widescreen (16:9, screen recordings, podcasts) | Full width, header above, captions below, centred on black |
| Vertical (9:16 Shorts, phone video) | Fills the frame; header and captions sit over the video |
| Square / 4:3 / anything else | Scaled as large as fits, nothing cut off |

Captions come from YouTube's auto-captions (exact per-word timing) for regular videos, and from local whisper.cpp for live streams or videos without captions. If neither is available, the clip still renders and the result includes a `warnings` entry explaining why.

### Stack layout: the full frame plus a close-up of the speaker

A normal viral clip from a widescreen video fills about a third of the phone screen and leaves the rest black. The `stack` layout uses that space for a second panel: a close-up of whoever is talking. The whole frame is still shown in full on top, so charts, screens and second speakers are never hidden. Captions sit on the seam between the two panels.

```bash
clipsfarm clip https://youtu.be/WZyRbnpGyzQ 9:13.2 9:21.6 --viral --layout stack --focus 0.52,0.36 \
  --title '"We choose to go to the Moon"'
```

That shot has a crowd of faces behind the speaker, so the example aims the close-up by hand with `--focus`. Leave `--focus` off and the close-up finds faces by itself. When a shot has several people it follows the one whose mouth moves most, and it re-aims at every camera cut. A speaker who walks across the shot is followed with a smooth pan; one who stays put gets a steady close-up. If the automatic choice is wrong, aim it by hand, which skips face detection:

```bash
clipsfarm clip <url> 6 14.4 --viral --layout stack --focus left        # left | center | right
clipsfarm clip <url> 6 14.4 --viral --layout stack --focus 0.3,0.4     # x,y as fractions of the frame
```

In a batch file or over MCP: `"layout": "stack"`, and optionally `"focus": "left"` or `"focus": { "x": 0.3, "y": 0.4 }`.

Small faces are found too. In a wide shot of two people at a table the faces are only 4 to 6% of the frame width, so a shot where the normal pass finds nobody gets a second, finer pass. A shot that still has no face (b-roll, a chart) centres the close-up when it lasts a second or longer; a shorter one keeps the last position. The detector finds faces that look at the camera or are slightly turned: two people facing each other in profile are found only now and then, and the close-up then follows whichever one it found.

Use it for talking heads, interviews and podcasts. Leave it off for screen recordings, charts and gameplay. When stack does not fit (the video is vertical or square, or no face was found and no `focus` was given), the clip is rendered with the normal layout and `warnings` says why. Face detection runs on your machine with a small built-in detector ([pico](https://github.com/nenadmarkus/pico), MIT licence), so nothing is uploaded and nothing needs installing.

### Captions that spell names right

Auto-captions get names wrong, and a misspelled name burned into a video is the fastest way to look careless. clipsfarm cleans the caption words before it draws them:

1. **Sound tags are removed**: `[snorts]`, `[laughter]`, `[music]`, `(applause)`, `♪`, `>>` and the like. A tag glued to a word loses only the tag: `[Music]Welcome` shows as WELCOME.
2. **Your corrections** replace words: `--fix "open ai=OpenAI"` on the command line (repeat the flag, or separate pairs with `;`), or `corrections` in a job. Matching ignores case and punctuation, and `from` may be several words.
3. **Double quotes are removed.** whisper writes them into its text, and because captions show one to three words at a time they would dangle (`"GENSON,`). Apostrophes stay.
4. **Names are fixed automatically** from the video's title, channel, chapters, tags and the start of its description. YouTube wrote "invidious" where the speaker said "NVIDIA's", and whisper wrote "Genson" for "Jensen"; with a title like "How NVIDIA's Jensen Huang…" the captions read NVIDIA'S and JENSEN. It is conservative on purpose: it only touches words that sound like one of those names, never common English words ("apply" stays "apply" next to "Apple"), and it skips ties. Real names get extra protection: a word on a list of common US surnames and given names is only rewritten when it is spelled almost the same, so "Johnson" never becomes "Jensen". Turn it off with `--no-autofix` or `autoFix: false`.

Only the burned-in captions change. `get_transcript` and `search_transcript` still return YouTube's text exactly as it is. Every replacement is reported in the result as `captionFixes` (`from`, `to`, `count`, `auto`), so a wrong fix is easy to spot and undo. When whisper makes the captions, the same names are given to it as a hint (for the whole clip with whisper.cpp 1.8 or newer, for the first 30 seconds with older builds).

### A preview of every clip

Each clip gets `<name>.jpg` next to it: a strip of 4 frames from across the clip (about 90 KB). Check it before posting: is the header whole, are the names right, is the close-up on the right person? Over MCP, `create_clips` and `get_clips` return the strip as an image after the usual JSON, so the agent that made the clip can look at its own work and re-render what is wrong. Skip the file with `--no-preview` or `preview: false`; keep the file but leave the images out of MCP responses with `previews: false`.

## Live streams

Paste a link to a stream that's live right now (a `watch?v=` or a channel's `/live` link). Times are relative to the live edge:

| You want | `start` | `end` |
|---|---|---|
| The last 30 seconds | `-30` | `"now"` |
| 2 minutes ago, 20s long | `"-2:00"` | `"-1:40"` |
| What aired at a specific moment | `"2026-10-08T00:51:00Z"` | `"2026-10-08T00:51:30Z"` |

- About the **last hour** is available (YouTube's DVR window).
- Plain live clips are stream-copied for speed and start on the previous keyframe (≤5s early). `live.from` / `live.to` in the result give the exact wall-clock range. Use `precise: true` for frame-accurate cuts. Viral clips are always frame-accurate.
- `end` can't be in the future. Retry once it has aired.

### Follow a live stream and clip it as things are said

`clipsfarm live` listens to a stream that is live right now, keeps a rolling transcript of it on your machine (whisper.cpp, nothing is uploaded) and cuts a clip by itself each time a phrase you named is said. Run `clipsfarm setup` once first so whisper.cpp's model is in place.

```bash
clipsfarm live https://www.youtube.com/@NASA/live --when "liftoff" --when "touchdown confirmed" --for 2h
clipsfarm live <url> --when "breaking news" --before 25 --after 10 --out ~/clips/live
clipsfarm live <url> --ai --for 90m          # also clip strong moments the AI picker finds (uses your Claude Code account)
```

It prints one line per event: how much it has heard, each trigger, and each finished clip with its path. It stops when the time is up (`--for`, default 60m, at most 12h), when the stream ends, at `--max-clips` (default 20), or on Ctrl+C, which first finishes clips already triggered.

- A phrase matches when its words are said one after another, ignoring case and punctuation. Words of five or more letters may be off by one letter, because whisper's small model mishears.
- The clip runs from `--before` seconds (default 20) before the phrase to `--after` seconds (default 10) after it. clipsfarm waits until that end has aired, then cuts a viral 9:16 clip (`--plain` for no header or captions). Expect the file 30 to 60 seconds after the phrase was said.
- The header is `--title` if you gave one. Otherwise it is the sentence the phrase was said in, at most 10 words. AI clips use the picker's own hook and edges.
- The same phrase does not trigger again within `--cooldown` seconds (default 90), and triggers that overlap merge into one clip.
- Every clip lands in the watch inbox (`clipsfarm watch inbox`) under `live:<videoId>`, with the same desktop notification watches use.

With `--ai`, every 2 minutes the last 3 minutes of transcript go to the local Claude Code CLI, the same picker and the same 7-out-of-10 bar that watches use.

Agents get this as four tools. `follow_live` starts a follow in the background, `list_follows` and `stop_follow` manage it, and `get_live_transcript` lets an agent read what was just said on a stream that is still live:

```text
get_live_transcript { url, seconds: 120 }
[-2:03] If someone lost their job to AI, would you...
[-1:58] We don't want to be a party of wealth.

create_clips { clips: [{ url, start: "-1:58", end: "-1:49", style: "viral" }] }
```

The offsets count back from the live edge, and the edge keeps moving, so cut soon after reading. A follow started by an agent lives inside the MCP server, so it ends when that session closes; use the `clipsfarm live` command for long unattended runs.

## Watches: clips that find themselves

Give clipsfarm a category and a schedule. It searches YouTube for new videos, picks the best moments, and renders them as viral clips while you're away. A Mac notification appears when new clips land.

```bash
clipsfarm watch add "netflix stock analysis" --every 6h          # what to look for, how often
clipsfarm watch install                                          # background job (launchd on macOS)
clipsfarm watch run --force                                      # or run it right now
clipsfarm watch inbox                                            # what it found and clipped
```

Or just ask your agent: *"Watch for new AI agent news videos every 12 hours and clip the best moments."* (MCP tools: `create_watch`, `list_watches`, `run_watch`, `get_inbox`, `update_inbox_item`, `delete_watch`, `watch_scheduler`.)

**How it picks moments**, best first:

1. **AI.** If the [Claude Code](https://claude.com/claude-code) CLI is installed, Claude reads the transcript looking for entertaining moments (humor, conflict, surprise, a story with a payoff, raw emotion, or something new to learn that a viewer would repeat), scores each candidate from 1 to 10, cuts it to open on the hook and end on the payoff, and writes a short header hook that names the subject and stakes without giving away the twist (e.g. *"Netflix at $67, but this model says $127"*). Only moments scoring 7 or more are clipped; if nothing in a video clears that bar, it goes to the inbox as `dismissed` with the best score in its note, rather than being clipped anyway. This runs on your own Claude account.
2. **What viewers flagged.** Comments with timestamps, bursts of live chat and the most-replayed parts (see [What viewers already flagged](#what-viewers-already-flagged)). The AI picker is shown these too, and judges them by the same rules as any other moment.
3. **Most replayed.** YouTube's replay peaks, on videos old enough to have them (usually several days).
4. **Transcript heuristic.** Free and offline: it scores stretches for laughter and applause, emotional and story words, banter, questions, numbers, strong claims and energy, and marks down lecture-style explanations.

If YouTube's captions are missing or rate-limited, the watcher downloads just the audio and transcribes it with whisper.cpp. Anything it can't clip lands in the inbox as `needs_agent` for your agent to handle.

| Option | Default | |
|---|---|---|
| `--every` | `6h` | `30m`, `6h`, `1d`… (min 5m) |
| `--max-age` | `72h` | Only videos uploaded within this window |
| `--min-views` | none | Skip small videos |
| `--videos` | `3` | New videos per run |
| `--clips` / `--seconds` | `2` / `45` | Clips per video, target length |
| `--picker` | `auto` | `ai`, `audience`, `heatmap` or `transcript` to force one |
| `--live` | off | Also list streams that are live right now in the inbox |
| `--no-auto` | off | Only collect videos; don't clip |
| `--out` | `~/clipsfarm/<id>` | Where clips go |

State lives in `~/.clipsfarm/` (`CLIPSFARM_HOME` to move it; `CLIPSWARM_HOME` remains accepted). Each video is only processed once. On Linux, `watch install` prints a crontab line, and `clipsfarm watch daemon` runs a foreground loop anywhere.

Every clip a watch makes records why it was picked. Each inbox item carries a `picks` list (hook, score, reason and what viewers flagged there), in the same order as its `clips`.

## What viewers already flagged

Viewers mark the best moments for free. They comment with timestamps ("12:34 this part killed me"), they flood the chat at the good parts of a live stream, and YouTube tracks which parts get replayed most. clipsfarm collects all three and shows the evidence next to each moment:

```bash
clipsfarm signals "https://www.youtube.com/watch?v=9wq3VHsL_bE"
```

```
Strongest: 1:03:20 (★0.89), 1:15:00 (★0.78), 1:10:30 (★0.73)
[38:20-39:15] ★0.39 chat: chat ran at 5.7x its usual rate
[43:23-43:53] ★0.19 replays: one of the most replayed parts
...
[1:03:20-1:08:55] ★0.89 chat+replays: chat ran at 10.6x its usual rate, busiest at 1:07:30; one of the most replayed parts
[1:10:30-1:11:33] ★0.73 chat+replays: chat ran at 3.3x its usual rate; one of the most replayed parts
[1:15:00-1:16:25] ★0.78 chat+replays: chat ran at 4.5x its usual rate, busiest at 1:15:20; one of the most replayed parts
...
Sources: 0 comments fetched, 0 with timestamps; chat 10871 messages; most-replayed curve yes
```

That is a past NASA launch broadcast (comments are off on NASA's videos, so chat and replays carry it). The strongest line covers the countdown: the chat ran at ten times its usual rate, the same stretch is among the most replayed, and the chat peaked at 1:07:30, 15 seconds after liftoff. Each line is `[start-end] ★strength sources: evidence`. Strength runs from 0 to 1, and a moment two sources agree on always outranks a moment with one. A chat signal longer than a minute says where the chat was busiest, and the `audience` picker cuts around that point instead of starting at the beginning of the signal. At most 12 are returned, in time order.

- **Comments.** The top 300 comments (`--comments N` to change that). Comments with four or more timestamps are chapter lists and are ignored. Mentions within 12 seconds of each other count as one moment, and a comment weighs more the more likes it has. Videos with comments turned off add nothing here.
- **Live chat.** For videos that were live streams, up to 4 hours long. A 10-second stretch is a burst when it has at least 8 messages and at least 3 times the usual number.
- **Most replayed.** YouTube's replay curve, when the video has one.

These are leads, not verdicts: read the transcript at that spot before cutting. Agents get the same lines from the `get_audience_signals` tool. In watches, `--picker audience` clips the strongest signals directly with no AI.

## Roundups: one short from several videos

A roundup joins moments from several videos (or several moments from one) into a single 9:16 short: "what eight channels said about the Fed today" in 60 seconds. One header stays on screen the whole time, each part carries a small label in the corner of the video saying where it comes from, captions run throughout, and a credits file lists every source.

Write a job file. The repo has a working one made from NASA footage, [`examples/roundup.json`](examples/roundup.json):

```json
{
  "title": "Three moments mission control held its breath",
  "description": "Liftoff, touchdown and parachutes, in mission control's own words.",
  "segments": [
    { "url": "https://www.youtube.com/watch?v=mYTvg2abusc", "start": "0:53", "end": "1:05.8", "source": "Artemis I, 2022" },
    { "url": "https://www.youtube.com/watch?v=4czjS9h4Fpg", "start": "2:54.9", "end": "3:10.4", "source": "Mars 2020",
      "corrections": [{ "from": "tengo", "to": "Tango" }, { "from": "tato confirmed", "to": "Touchdown confirmed" }] },
    { "url": "https://www.youtube.com/watch?v=IfRqrrBbT-Y", "start": "2:34.6", "end": "2:50.4", "source": "Artemis II, 2026" }
  ]
}
```

The file in the repo carries a few more `corrections` per part: mission-control radio is hard for the small whisper model, and a fix is one line.

```bash
clipsfarm roundup examples/roundup.json --out clips
```

- 2 to 12 parts, at most 180 seconds in all, played in the order given.
- Every part is cut and captioned like a normal viral clip (the same caption cleaning, name fixes and `corrections`), with the roundup's `title` as the header.
- The label is the channel name unless a part sets `source`.
- `layout: "stack"` applies to every part.
- With a `description`, `<name>_roundup.txt` holds it followed by one credit line per part, in play order, built from the videos' own metadata.
- If any part fails, the whole roundup fails and the error names the part. A roundup with a hole in it is not what you asked for.

Agents use `create_roundup` with the same fields, and collect the result with `get_clips` like any other batch.

## It learns what you keep

Every clipping tool hands out one generic "virality score". clipsfarm remembers which clips you keep, which you kill and why, and how the ones you posted did, and feeds that back to whoever picks the next clips: the AI picker in your watches, or your own agent.

Review clips on a small page that runs on your computer:

```bash
clipsfarm review              # opens the page in your browser; Ctrl+C stops it
```

<img src="docs/review.png" alt="The clipsfarm review page: one clip, why it was picked, its post text, and Keep and Kill buttons" width="760">

It shows one clip at a time, with why it was picked and what viewers flagged there. Press **K** to keep, **X** to kill, **Space** to play, **Z** to undo. A short reason ("too slow to start") is saved with your choice. On the Kept tab, add the link where you posted a clip and clipsfarm reads its public view count (YouTube, TikTok, Instagram, X and others), so the picker can see what actually got views. Clips from watches and live follows show up by themselves.

The page listens only on `127.0.0.1`, its address contains a random token, and it makes no request to anything outside your computer. Dark mode is in Settings.

```bash
clipsfarm taste               # what the picker is told about your taste, plus counts
clipsfarm taste sync          # read view counts now (clips read in the last 6 hours are skipped; --force reads all)
```

The summary only starts once you have made 3 decisions. Everything is in `taste.json` in the data folder (`~/.clipsfarm`, or `CLIPSFARM_HOME`). Watches read it on every run and refresh up to 10 view counts first. Agents use the same memory through `get_taste`, `review_clip` and `sync_views`.

## How it works

1. **Find the moment.** The agent calls `get_video_info`, `search_transcript` and `get_transcript`. Transcripts come from YouTube's captions via yt-dlp and are cached.
2. **Cut it.**
   - **Regular videos:** yt-dlp downloads only the requested section.
   - **Live streams:** clipsfarm reads YouTube's rolling HLS playlist (5-second segments with wall-clock stamps) and fetches just the segments covering your range.
3. **Make it viral.** clipsfarm gets word timings and draws the header and caption frames (font → vector paths → PNG). ffmpeg composites them with the full, uncropped video on a 9:16 canvas.
4. **Share the machine.** Every job from every agent goes through one concurrency limiter, with retries for YouTube's intermittent 403s.

Contributors: see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for a full walkthrough of the code.

## MCP tools

| Tool | What it does |
|---|---|
| `get_video_info` | Title, channel, duration, chapters, `liveStatus` |
| `get_transcript` | Timestamped transcript as compact `[m:ss] text` lines, optionally windowed with `from`/`to` |
| `search_transcript` | Where a phrase is said, as padded time windows ready to clip |
| `get_live_transcript` | What was just said on a stream that is live now, as `[-1:32] text` lines whose offsets go straight into `create_clips` |
| `follow_live`, `list_follows`, `stop_follow` | Clip a live stream by itself when a phrase is said (or when the AI picker spots a moment); clips land in the inbox |
| `get_audience_signals` | Where viewers pointed: timestamped comments, live-chat bursts and most-replayed parts, each with its evidence |
| `create_clips` | Cuts many clips in parallel across any number of videos, live or not. Options: `style`, `title`, `captions`, `accent`, `background`, `layout`, `focus`, `corrections`, `autoFix`, `description`, `label`, `vertical`, `maxHeight`, `precise`. Returns a preview strip of each clip as an image |
| `create_roundup` | One 9:16 short stitched from moments in several videos, with one header, a source label on each part and a credits file |
| `get_clips` | Collects results from a batch still rendering. `create_clips` returns after ~40s with a `jobId` so MCP clients' ~60s timeouts never kill long batches |
| `get_taste`, `review_clip`, `sync_views` | What the user keeps, kills and posts: read it before picking, record a keep or kill with the user's reason, refresh view counts |
| `create_watch`, `list_watches`, `delete_watch`, `run_watch` | Manage scheduled YouTube topic searches and optional automatic clipping |
| `get_inbox`, `update_inbox_item`, `watch_scheduler` | Review videos that need an agent and manage the opt-in background scheduler |

## CLI

```bash
clipsfarm clip <url> 13:53 14:28 --viral --title "His best advice in 30 seconds"
clipsfarm clip <live-url> -60 now --viral --title "This just happened live"
clipsfarm live <live-url> --when "breaking news" --for 2h         # clip by itself whenever the phrase is said
clipsfarm clip <url> 13:53 14:28 --viral --layout stack           # full frame on top, speaker close-up below
clipsfarm clip <url> 13:53 14:28 --viral --fix "jenson=Jensen"    # fix a name in the captions
clipsfarm clip <url> 1:23 1:58 --label raw-cut                    # plain clip
clipsfarm batch jobs.json --out clips                             # many jobs at once, writes clips/manifest.json
clipsfarm roundup examples/roundup.json --out clips               # one short stitched from several videos
clipsfarm search <url> stay hungry
clipsfarm transcript <url>
clipsfarm signals <url>                                           # what viewers flagged, with the evidence
clipsfarm review                                                  # keep or kill clips on a local page; picks learn from it
clipsfarm taste                                                   # what has been learned so far
clipsfarm setup                                                   # check tools, fetch what is missing
```

## Scheduled watches

Watches search YouTube for recently uploaded videos in a category and can clip their strongest moments. Video searches and clipping happen only when you run a watch or install the background scheduler; adding a watch only saves its settings.

```bash
clipsfarm watch add "AI research" --every 6h
clipsfarm watch list
clipsfarm watch run ai-research
clipsfarm watch inbox
clipsfarm watch remove ai-research
```

Automatic clipping is on by default. The default `--picker auto` uses the local Claude Code CLI when available, then falls back to YouTube replay peaks or a transcript heuristic. That Claude CLI call uses its configured account and may consume its usage allowance; use `--picker heatmap` or `--picker transcript` to avoid it. Use `--no-auto` to put discovered videos in the inbox for an AI agent to review instead. Videos that cannot be picked automatically, plus live streams when `--live` is enabled, go to the inbox. `clipsfarm watch install` opts into a macOS launchd job that checks for due watches every five minutes; `clipsfarm watch uninstall` removes that job. Watch state is stored in `~/.clipsfarm/state.json` (set `CLIPSFARM_HOME` to use another location; `CLIPSWARM_HOME` remains accepted).

## Nothing to install but Node

clipsfarm needs yt-dlp and ffmpeg. You don't have to install either: `npx -y clipsfarm …` fetches what is missing the first time it is needed, into `~/.clipsfarm/bin/`.

- **yt-dlp.** The official standalone build from yt-dlp's GitHub releases, checked against the release's `SHA2-256SUMS` file before it is ever run. If you also have yt-dlp installed, clipsfarm uses whichever copy is newer.
- **It repairs itself.** YouTube breaks old yt-dlp versions every few weeks. When a call fails with that kind of error (403, "nsig", "Sign in to confirm", "Unable to extract" and similar), clipsfarm installs the newest stable release and retries once, then tries the newest nightly build once. If nothing helps you get the original error plus a note saying which version ran and that it is already the newest, which usually means YouTube is rate limiting your network. Rate limiting (HTTP 429) never triggers an update, because an update can't fix it.
- **ffmpeg, only if you have none.** A static build for macOS (Apple silicon and Intel), Linux (x64, arm64) and Windows (x64), with its SHA-256 pinned in the source. If ffmpeg is already installed, clipsfarm always uses yours. ffprobe is not needed.
- **Turn it off** with `CLIPSFARM_NO_AUTO_INSTALL=1`. Then clipsfarm never downloads or updates anything, and a missing tool is an error that names the install command.
- **`clipsfarm setup`** prints one line per tool (found or missing, version, your copy or clipsfarm's), installs what is missing, updates clipsfarm's yt-dlp, then offers the caption model.

Downloads are announced on stderr, never stdout, so the MCP channel stays clean.

The ffmpeg builds clipsfarm can download are GPL builds made by third parties ([ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) release `b6.1.1`). clipsfarm does not bundle or redistribute them; it downloads one onto your machine when you have no ffmpeg. The macOS Apple-silicon build is configured with `--enable-nonfree`, so it may be used but not redistributed. If that matters to you, install your own ffmpeg and clipsfarm will use it.

## Configuration

| Env var | Default | |
|---|---|---|
| `CLIPSFARM_CONCURRENCY` | `min(6, cpus)` | Max simultaneous download/encode jobs, shared across all callers; must be a positive integer (`CLIPSWARM_CONCURRENCY` alias) |
| `CLIPSFARM_MAX_CLIP_SEC` | `600` | Guards against accidentally downloading whole videos; must be greater than 0 (`CLIPSWARM_MAX_CLIP_SEC` alias) |
| `CLIPSFARM_RETRIES` | `3` | Retries for transient YouTube errors; must be a non-negative integer (`CLIPSWARM_RETRIES` alias) |
| `CLIPSFARM_WHISPER_MODEL` | `~/.cache/clipsfarm/ggml-base.en.bin` | Any whisper.cpp model, e.g. a multilingual one (`CLIPSWARM_WHISPER_MODEL` alias) |
| `CLIPSFARM_FONT` | bundled Montserrat Black | Any TTF/OTF for headers and captions (`CLIPSWARM_FONT` alias) |
| `CLIPSFARM_NO_AUTO_INSTALL` | off | `1` stops every automatic download and update of yt-dlp and ffmpeg |
| `CLIPSFARM_YTDLP` | automatic | Path to the yt-dlp to use. Skips detection, downloads and self-repair |
| `CLIPSFARM_FFMPEG`, `CLIPSFARM_FFPROBE` | automatic | Paths to the ffmpeg and ffprobe to use |
| `CLIPSFARM_YTDLP_CHANNEL` | `stable` | `stable` or `nightly`: which yt-dlp builds clipsfarm installs |

## Platform support

| | macOS | Linux | Windows |
|---|---|---|---|
| Clips, viral format, live streams | ✓ (hardware encoding) | ✓ | ✓ |
| Watches | ✓ launchd | ✓ cron line printed by `watch install` | ✓ Task Scheduler |
| Notifications | ✓ | – | – |

CI runs the test suite (including a real ffmpeg render) on all three.

## Known limitations

- **YouTube changes break downloaders.** clipsfarm updates its own yt-dlp and retries when that happens. If you manage yt-dlp yourself, update it first when clips start failing (`yt-dlp -U`). clipsfarm's error messages say so.
- **Heavy use can get rate-limited.** YouTube sometimes returns HTTP 429 for captions after many requests. clipsfarm retries, and falls back to transcribing audio locally with whisper.cpp.
- **Live streams:** only about the last hour is available. YouTube has no captions for a stream that is still live, so live transcripts and live captions come from whisper.cpp on your machine. Its small English model mishears names and loses words under music or noise.
- **"Most replayed" data** only appears on videos a few days old, so watches use AI picking first.
- **Wide videos are small on a phone** in the default layout, because clipsfarm never crops the main frame. This is deliberate: nothing relevant gets cut off. `--layout stack` fills the rest of the screen with a close-up of the speaker.
- **The stack close-up guesses who is speaking** from mouth movement. It can pick the wrong person when faces are small, turned away or moving a lot. `focus` overrides it.
- **Small faces need a shot of about 2.5 seconds.** In a wide shot shorter than that, faces under 6% of the frame width are not found, so a fast montage of wide shots is rendered with the normal layout (and a warning says so).

## Responsible use

Only clip content you have the rights to use: your own videos, content you've licensed, or uses covered by fair use in your jurisdiction. Downloading may be restricted by YouTube's Terms of Service. You are responsible for how you use this tool.

## Roadmap (help wanted)

Driven by what users ask for. Open an issue.

- [ ] More caption styles (karaoke boxes, emoji, per-word pop)
- [ ] Local files and other platforms (most yt-dlp sites already work)
- [ ] Optional hosted mode / HTTP transport for remote agents

## License

MIT. The bundled Montserrat font is under the [SIL Open Font License](assets/fonts/OFL.txt). Also bundled: the Geist fonts on the review page ([SIL Open Font License](assets/review/fonts/OFL.txt)), the pico face detector cascade ([MIT](assets/pico/LICENSE), Nenad Markuš), a common-words list from SCOWL ([its licence](assets/words/SCOWL-LICENSE.txt)), and a list of common US names built from US Census Bureau and Social Security Administration files (public domain). See [CONTRIBUTING.md](CONTRIBUTING.md) to help out.
