# Architecture

How clipsfarm is put together, for people who want to change it. Line references are to `src/` as of v0.1.0. If they drift, search for the function name.

clipsfarm is small on purpose: a few thousand lines of TypeScript that coordinate three external programs (yt-dlp, ffmpeg, and optionally whisper.cpp). It has no LLM inside. **Your agent decides what to clip. clipsfarm makes the cut.**

## The big picture

```
 clipper agent 1 ─┐
 clipper agent 2 ─┼─ MCP over stdio ─► mcp.ts ──► core.ts ──┬─► yt-dlp ───► section / HLS URLs
 clipper agent N ─┘   (JSON-RPC)        (zod     createClips│   (-J metadata, --download-sections)
                                        schemas)      │     ├─► fetch() ───► json3 captions, HLS segments
       you ──────► cli.ts ────────────────────────────┘     ├─► ffmpeg ────► cut / fit / composite
                                                            └─► viral.ts ──► whisper.cpp, opentype.js + resvg
                                                                     │
                                         one shared Semaphore ───────┘      ──► clips/*.mp4
```

- An **agent** (for example the `clipper` subagent) calls MCP tools. Claude Code starts clipsfarm as a child process (`clipsfarm mcp`) and talks to it over stdin/stdout.
- **`mcp.ts`** validates arguments and hands them to `core.ts`.
- **`core.ts`** fetches metadata and captions, works out exactly which bytes to download, and runs yt-dlp/ffmpeg.
- **`viral.ts`** turns a plain clip into a 1080x1920 short.
- Everything runs in one Node process, so all callers share the same caches and the same concurrency limit.

## Modules

### `src/cli.ts`: entry point (the `clipsfarm` bin)

- `main` (`src/cli.ts:43`) dispatches subcommands: `clip`, `batch`, `info`, `transcript`, `search`, `mcp`, `setup`.
- `parseArgs` (`src/cli.ts:29`) is a hand-rolled flag parser. `BOOLEAN_FLAGS` (`src/cli.ts:27`) lists flags that never take a value. Without it, `--viral -60 now` would read `-60` as the flag's value.
- `setup` (`src/cli.ts:100`) checks for `yt-dlp`, `ffmpeg` and `whisper-cli` on PATH and downloads `ggml-base.en.bin` (~140MB) to `WHISPER_MODEL`. It writes to `.part` and then renames, so an interrupted download never leaves a half-written model behind.
- `report` (`src/cli.ts:118`) prints ✓/✗ for each job, writes `manifest.json`, and exits with code 1 if any job failed.

### `src/output.ts`: names of finished clips

`withOutput` renders a clip to a hidden temporary file in the output folder (`.clipsfarm-<random>.mp4`; whatever a render puts next to it starts with the same name) and names it only when it is finished. Nothing that exists is touched while rendering, and a render that fails leaves nothing behind. If that lock can't be had within ten seconds (a crash can hold it for two minutes), the clip gets a name with a random ending (`hook_x4f1c2a9be073.mp4`), and no record. Normally a finished clip takes the lock of the folder once: read the record, choose the name, rename the temporary file, write the record.

The record, `.clipsfarm.json`, says for each file which clip it holds, plus a hash of the clip and the job's other options (`clipOptions`) that does not depend on the order of its fields. A clip (`clipKey`) is a video id and its start and end to a tenth of a second, so it does not matter how the link or the times were written. For a live stream the start and end are wall-clock times: "the last minute" asked for twice is two clips. A stream without a wall clock has no moment to recognise, so every clip of it is new.

`pickFile` looks at the files with the name the job asks for (`hook.mp4`, `hook_2.mp4` and so on, with the same ending, so a viral clip never replaces a plain one). It takes the file that this very job made; else the only one that holds the same clip, which is how a render with corrected captions replaces the old one; else the first name that no file has. A file made by the same batch (`taken`) is never chosen. Neither is a file without a usable entry in the record, whatever the reason: it was made by an older version, or the record is damaged or gone. A damaged record is rewritten with what is known.

### `src/children.ts`: the programs clipsfarm starts

`startProgram` is `spawn` plus a list of what is running, for `exec`, the `claude` picker, the version checks and the other programs that `clipsfarm live` can start. `shieldChildren` gives each program a process group of its own, and `killChildren` stops everything on the list when the command ends. A program can end before one it started, so its group stays on the list until the group is empty.

### `src/mcp.ts`: the MCP server

- `startMcpServer` (`src/mcp.ts:16`) registers four tools on an `McpServer` and connects a `StdioServerTransport` (`src/mcp.ts:16`).
  - `get_video_info` (`:19`) and `search_transcript` (`:59`) return pretty-printed JSON.
  - `get_transcript` (`:34`) returns compact `[m:ss] text` lines instead of JSON, because agents pay for every token.
  - `create_clips` (`:80`) takes an array of jobs and returns `{ succeeded, failed, results }`.
- Input schemas are zod objects. Their `.describe()` strings are the documentation the agent actually reads, so treat them as UI copy. The shared `time` schema (`src/mcp.ts:10`) explains every accepted time format, including live ones.
- Errors come back as `isError: true` text results (`fail`, `src/mcp.ts:8`), never as thrown exceptions.

### `src/core.ts`: fetching, cutting, orchestration

| Area | Key functions |
|---|---|
| Types | `ClipJob` (`:7`), `ClipResult` (`:37`), `TranscriptSegment` / `Word` (`:54`, `:62`), `VideoInfo` (`:68`) |
| Time | `parseTime` (`:84`) accepts `83`, `"1:23"`, `"1:01:23.5"` and negatives. `formatTime` (`:93`) |
| Concurrency | `Semaphore` (`:108`), shared `limiter` (`:124`) |
| Processes | `exec` (`:130`), `withRetry` (`:154`), `ytdlp` (`:171`) |
| Metadata | `getRawInfo` (`:210`) with `infoCache`, `getVideoInfo` (`:224`) |
| Captions | `getTranscript` (`:243`), `fetchTranscript` (`:265`), `parseJson3` (`:294`), `getWords` (`:255`), `searchTranscript` (`:333`) |
| VOD clips | `createClip` (`:377`), `VERTICAL_FILTER` (`:450`), `outputPath` (`:452`) |
| Live clips | `parsePlaylist` (`:469`), `resolveLiveTime` (`:502`), `pickLiveFormats` (`:520`), `downloadSegments` (`:537`), `createLiveClip` (`:554`) |
| Viral | `createViralClip` (`:623`) |
| Batch | `createClips` (`:677`) |

`exec` wraps `child_process.spawn`. It never uses a shell, so arguments can't be injected. On failure it reports the last three stderr lines, and for yt-dlp errors that look like YouTube breakage (403, nsig, "Sign in to confirm") it adds a hint to run `yt-dlp -U`.

### `src/viral.ts`: text rendering, transcription, compositing

| Area | Key functions |
|---|---|
| Font | `getFont` (`:39`) loads `assets/fonts/Montserrat-Black.ttf` (override with `CLIPSFARM_FONT`; former `CLIPSWARM_FONT` is accepted). `sanitize` (`:48`) drops glyphs the font lacks, such as emoji |
| Layout | `wrap` (`:59`), `fitText` (`:75`) steps the size down 2px at a time until the text fits, then truncates with `…` |
| Rasterising | `pathAt` (`:88`) turns glyphs into SVG path data. `png` (`:91`) renders SVG to PNG with resvg |
| Images | `renderHeader` (`:94`) draws a white rounded card with a drop shadow. `renderCaption` (`:119`) draws a ≤2-line caption with the active word in the accent colour |
| Timing | `buildCaptionFrames` (`:165`) |
| ASR | `WHISPER_MODEL` (`:197`), `findWhisper` (`:200`), `transcribeLocal` (`:214`) |
| Encode | `videoEncoder` (`:240`), `probe` (`:251`), `renderViral` (`:266`) |

### `src/tools.ts`: which yt-dlp and ffmpeg to run

`tools.ts` decides which yt-dlp, ffmpeg and ffprobe to run and keeps clipsfarm's own copies in `<HOME>/bin/` (`HOME` lives in `env.ts`; `watch.ts` re-exports it).

- `exec()` in `core.ts` resolves the three tool names through `resolveTool`, so call sites just say `exec("ffmpeg", …)`. Code that spawns a process itself (the frame decoder in `face.ts`) asks `resolveTool` for the path. Never spawn these tools by bare name.
- Order: an explicit `CLIPSFARM_YTDLP|FFMPEG|FFPROBE` path; for yt-dlp the newer of the managed and the PATH copy (versions are dates, compared numerically, decided once per process); for ffmpeg and ffprobe the PATH copy, else the managed copy, else (ffmpeg only) a download. `hasCommand` counts a managed copy as present.
- Downloads (`installVerified`): a GitHub release asset to a `.part` temp file, SHA-256 checked before anything runs (yt-dlp against the release's `SHA2-256SUMS`; ffmpeg against the constants in `FFMPEG_PINS`), mode 755, a `--version` smoke test, then an atomic rename. Processes racing each other can't corrupt the file.
- `ytdlp()` is wrapped by `healYtdlp`. On a breakage signature (`isYtdlpBreakage`: 403, nsig, "Sign in to confirm", "Unable to extract", "Requested format is not available", signature and player errors; never 429) it runs a stable and then a nightly update stage, each shared by all concurrent callers and throttled by `<HOME>/bin/update-check`, retries the call once after each install, then rethrows the original error with an accurate hint.
- yt-dlp only looks for ffmpeg on PATH, so its calls get `--ffmpeg-location` when the ffmpeg in use is a managed or explicitly configured one.
- With no ffprobe, `probe()` in `viral.ts` and `clipDuration` in `preview.ts` read the same facts from `ffmpeg -i` (`mediaInfo`).
- Everything takes an injected `fetch`, platform, clock and process runner, so `test/tools.test.ts` never touches the network. `CLIPSFARM_NO_AUTO_INSTALL=1` turns every download off.

### `src/captions.ts` and `src/preview.ts`: clean captions, and a strip to check them

`captions.ts` is pure code (its only I/O is one lazily loaded word list). `createViralClip` runs the caption words through `cleanCaptionWords` just before rendering, for YouTube and whisper words alike:

1. `dropNonSpeech` removes sound tags. It cuts the tag out of a token and keeps the speech around it (`[Music]Welcome` becomes `Welcome`), and each kept token keeps its own times.
2. `dropQuotes` removes double quotes (straight and curly); apostrophes stay.
3. `applyCorrections` applies the job's explicit `corrections`. `from` may be several words; a `to` of several words stays several caption words that share the replaced time by length, so no caption word is wider than the frame.
4. `autoFixNames` fixes mis-heard names. The vocabulary (`buildVocabulary`) is the capitalised or digit-bearing words in the video's title, channel, chapters, tags and the first 600 characters of the description, minus common English words (`assets/words/common-en.txt`, SCOWL sizes 10 to 35). A caption word is replaced when it is not a common word, has the same consonant skeleton as a vocabulary term (a soft g, and `dg` before e/i/y, count as j) and is close enough in spelling: Levenshtein similarity of 0.55 or more, or 0.8 or more when the word is in `assets/words/names-en.txt` (about 7,350 common US surnames and given names, built from the Census 2010 surnames and SSA baby names files, both public domain; `assets/words/README.md` has the rebuild commands). Without that file the older rule applies: 0.8 for a capital letter in mid-sentence. Two-word merges need 0.8. Ties are skipped.

The transcript cache and `get_transcript` are untouched: only the burned-in words change, and every change is reported as `ClipResult.captionFixes`. `transcribeLocal(path, prompt?)` passes the vocabulary to whisper.cpp as its initial prompt. It builds the arguments with `whisperArgs` and checks once per binary (`whisperSupportsCarry`, which reads `--help`) whether `--carry-initial-prompt` exists (whisper.cpp 1.8 and newer), so the names apply to the whole clip and not only its first 30 seconds. The AI picker may return `fixes` per moment; `watch.ts` passes them on as the job's `corrections`.

`preview.ts` makes `<clip>.jpg` in `createClip` (so plain, vertical, live and viral clips all get one) with one ffmpeg call: four `-ss` inputs, `scale=-2:480`, `hstack`, inside `limiter.run`. A failure is a `warnings` entry, never a failed clip. `mcp.ts` sends the strips as image content blocks and tracks per batch which ones were already sent (`nextPreviews`, at most 6 per response).

### `src/face.ts` and `src/stack.ts`: the stack layout

- `face.ts` is a dependency-free TypeScript port of the pico face detector (Nenad Markus, MIT; cascade in `assets/pico/facefinder`). `decodeGrayFrames` runs one ffmpeg process that writes 5 fps grayscale frames to stdout and, from the same decode, lists hard cuts (scene score above 0.35) on stderr. Frames are read as they arrive and never all held at once.
- `stack.ts` is planning code plus `analyzeClip`. Shots are the intervals between cuts. In each shot, detections are linked into tracks by position, short-lived tracks are dropped, and a track's weight is its frame count times its median face area. With two or more comparable tracks, the speaker is the one whose mouth area moved most over a 1.5 second window, and a choice is held for at least 2 seconds so the close-up does not flicker. The crop has one size for the whole clip (the crop filter's size is fixed) and a position per interval, built into a `crop=w:h:'if(lt(t,T),X,…)':'…'` expression. `analyzeClip` runs the normal pass (640 wide, faces from 6.25% of the width). For every shot with no face track it then decodes just those frames (`decodeSelectedFrames`: one more ffmpeg run, every 2nd frame of the 5 fps grid, thinned to at most about 1.25 frames per second of clip, at least 12 frames) at 960 wide and runs `detectSmallFaces` (faces 34 to 86 px, window step 0.07, minimum score 4). A track of small faces needs 3 sightings, so scattered false hits never become a close-up, and no mouth motion is measured for them. A shot that still has no face centres the crop when it lasts 1 second or longer; a shorter one keeps the previous position. A speaker who moves inside one turn is followed: `planCrop` calls `isPanning` per turn (true when the face centre, median-smoothed over 1.5 seconds, strays more than 15% of the crop width or height from the turn's median) and, for those turns, `panKeyframes` (about one keyframe a second, wider on long clips to stay within 60 intervals; steps under 3% of the crop width are held, and a step faster than one crop width per second is held until the new place is seen twice). `CropInterval` has optional `x2`/`y2` for the end of a pan, `cropExpression` writes a pan as `start+(distance)*(t-from)/length`, and `cropOriginAt(plan, t)` returns the crop origin at a time. A plan with no panning interval gives exactly the expression it gave before, and `simplifyIntervals` never merges away a panning interval while a fixed one is left. Measured on a 46.6 s 1080p interview: about 0.1 s of detection per clip second when every shot has a face, about 0.25 s when the second pass runs (on a busy 2023 laptop).
- `viral.ts` has `computeStackLayout` (header, full frame, a 6 px seam, the close-up, captions centred on the seam) and the stack branch of `renderViral`, which returns `{ layout, warnings }`. Detection and render run one after the other inside the caller's `limiter.run` slot, so `renderViral` must not take a slot itself.
- With `layout` unset or `"fit"` the filter graph is the same string as before the stack layout existed.

### `src/live.ts`: following a stream that is live

`followLive` keeps a rolling whisper.cpp transcript of a live stream and cuts a clip when a phrase is said or, opt-in, when the AI picker spots a moment.

- **Hearing.** `pickListenFormat` takes the smallest audio-only HLS rendition (else the smallest muxed one). Each pass reads the playlist, takes the segments newer than the last one processed (the last 20 s on the first pass), prepends the two segments before them for context, downloads and joins them (`downloadSegments`) and runs `transcribeLocal` inside one `limiter.run` slot. Word times become wall-clock times from the first segment's `pdt` plus the offset. When a stream has no `pdt`, `SegmentClock` invents times from the first playlist and clips are cut with offsets from the live edge instead of ISO times; `status().wallClock` says which.
- **Rolling transcript.** `RollingTranscript` commits only words whose midpoint is after the last committed time (the replayed overlap is whisper re-timing the same words) and holds back words ending in the last 1.5 s of a window, which may be cut in half; the next pass hears them whole. It keeps 10 minutes. Word ids keep counting, so `findPhrases` reports each occurrence once even after old words are trimmed.
- **Triggers.** `TriggerPlanner` applies the per-phrase cooldown, merges overlapping triggers while a clip is waiting, enforces `maxClips` and releases a clip once the live edge is 3 s past its end. AI moments come from `pickWithAI` on the last 3 minutes (times in seconds since the follow started) and run in the background, so listening never waits for Claude.
- **Loop.** One async loop with every effect injected (`LiveDeps`: playlist, transcription, AI picker, clip cutting, inbox, clock, sleep), so tests run whole follows against a fake stream and a fake clock. The stream is over when the playlist has not advanced for 60 s (the metadata is checked after 30 s; a check that fails leaves a warning and changes nothing) or an expired URL re-resolves to a stream that is no longer live (`forgetRawInfo`). Clips are cut with the normal `createClip`, so they get caption fixes and preview strips. Inside the loop every read has a time limit (playlist 30 s, metadata 90 s, whisper 180 s; a limit that passes is an ordinary read failure and is retried), and a read made while listening gives way to `stop()` at once. Either way the read is really cancelled, not just abandoned: it gets an `AbortSignal` that takes it out of the `limiter` queue, aborts its `fetch` calls and kills its ffmpeg, whisper or yt-dlp child (`exec`, `withRetry`, `ytdlp`, `downloadSegments` and `transcribeLocal` all take an optional signal), so a timed-out read never keeps a queue slot. While finishing, the loop reads nothing more when no clip is waiting, and a read gets at most the time left of the 90 s finishing limit. Stopping cancels a running AI look (the `claude` child gets SIGTERM, then SIGKILL after 5 s, and `stop()` returns only when it is gone) and waits at most 5 minutes, once, for cuts already running. `clipsfarm live` ends its own process, so it waits up to 30 minutes more for them (`FollowHandle.cuts`), and it keeps a Ctrl+C in the terminal away from the programs it runs (`shieldChildren`; not on Windows). A second Ctrl+C, a Ctrl+C while the stream is still being looked up, SIGTERM and SIGHUP end the command: `killChildren` stops every program started with `startProgram` (yt-dlp, ffmpeg, whisper, the `claude` picker, the version checks), and what those started, with SIGTERM and 1.5 s later SIGKILL (`taskkill /T /F` on Windows), and nothing more is started. The first lookup has the same 90 s limit as later ones, counted once yt-dlp is there. At the end `exitWhenPrinted` waits at most 5 s for a reader that takes nothing. The exit code is 1 when clips were due and none was made.
- **Inbox.** One item per followed stream (`live:<videoId>`), updated with each clip through `addInboxClip` in `watch.ts`.
- **MCP.** `get_live_transcript` (`transcribeLiveWindow`) measures its offsets from the live edge at the end of the call, not from when the playlist was fetched, so they don't drift by the transcription time. `follow_live` runs inside the MCP server process and ends with it.

Known limits: the rendition listened to can run a few seconds ahead of the one a clip is cut from (a cut that fails with "end is in the future" is retried up to four times), and a stream with only muxed renditions is covered by unit tests only.

### `src/signals.ts`: what viewers flagged

`getAudienceSignals(url)` reads three sources through an injectable yt-dlp runner (the default is `ytdlp()`, so the managed binary and self-repair apply) and turns each into leads (a window plus a 0..1 score): timestamped comments (`commentMentions`, `clusterMentions`), live-chat bursts (`parseChatOffsets`, `chatBursts`) and replay peaks (`replayLeads`, which reuses `pickMoments` from `watch.ts`, imported lazily because `watch.ts` imports this module). `combineLeads` merges overlapping leads from different sources and scores them so that a moment two sources agree on always outranks a single-source one (one source at most 0.55, two 0.6 to 0.9, three 0.9 to 1), then keeps the strongest 12. `chatBursts` records `peak` (the start of the busiest 10-second slot) on each chat lead and `combineLeads` carries it to `Signal.peak`; a lead longer than 60 seconds says "busiest at h:mm:ss" in its evidence, `momentsFromSignals` in `watch.ts` cuts around the peak for signals longer than the clip length (the clip ends 10 seconds after the busiest slot starts), and the AI prompt lists it as `(busiest second: N)`. Results are cached per URL for the life of the process. The chat download has a hard 90 second limit through the optional `timeoutMs` argument of `exec()` and `ytdlp()`: a timed-out call is killed, fails with `timedOut: true` and is not retried. Quoted comments reach the AI picker's prompt, which is why that prompt section says they are viewers' words and not instructions.

### `src/roundup.ts`: one short from several videos

`createRoundup` renders every segment through `createViralClip` (exported from `core.ts` with an optional third argument: the source label, `normalizeAudio`, and an injectable plain-clip cutter used by the tests) into a temp dir. That is the same path as a normal viral clip: cut, YouTube captions or whisper, caption cleaning, `renderViral`. For this, `renderViral` has two options: `sourceLabel` (a chip drawn with the same text pipeline as the header, 20 px inside the top-left corner of the scaled video in the fit layout, or of the full-frame panel in the stack layout) and `normalizeAudio` (AAC 48 kHz stereo, padded, or silence when the source has no audio). With both unset the ffmpeg arguments are identical to before, and a test pins the filter graphs.

All parts come out as 1080x1920, 30 fps, one encoder, AAC 48 kHz stereo, so `joinParts` joins them with ffmpeg's concat demuxer and `-c copy`, writing a temp file and renaming it. It then compares the joined duration with the sum of the parts (through `mediaInfo`, so no ffprobe is needed); more than 0.3 s apart, or a failed copy, falls back to a concat-filter re-encode and adds a warning. Offsets (`startsAt`) come from the durations of the rendered parts. Credit lines use `creditLine` in `core.ts`, which `descriptionText` also calls, so the format matches single clips. One failed part fails the roundup, with an error that names the part.

A detail of the copy join: the concat demuxer places each part after the longest stream of the previous one, and AAC makes the audio 20 to 45 ms longer than the video, so the last video frame of a part is held for about one extra frame at each join. The audio has no gaps.

`registerRoundupTools(server, defaultOutDir, { batches, respond, defaultWait })` takes the batch store from `mcp.ts` as an argument (so `roundup.ts` imports only the `Batch` type and there is no import cycle) and registers the roundup as a batch of one, which `get_clips` collects.

### `src/taste.ts`, `src/review.ts`, `src/lock.ts`: learning what the user keeps

`taste.ts` is the memory of decisions: `<HOME>/taste.json` holds `{ version: 1, entries: TasteEntry[] }`. Every write is a read-modify-write under `withLock` in `lock.ts`, the same lock-directory helper `watch.ts` uses for `state.json`. Entries are created undecided when a clipped inbox item is recorded (`recordClippedItem` in `watch.ts`, called by watch runs and, through `addInboxClip`, by live follows), or on the spot when `review_clip` or the review page decides on a clip that has no entry yet; that entry is filled from the render result the MCP server remembers (`noteRenderedClip`) or from the `.jpg` and `.txt` files next to the clip. Entry ids are a short hash of the clip path, so recording a clip twice never duplicates it. When the file is not JSON, or holds entries that can't be used, it is copied to `taste.json.corrupt` before the next write (`taste.json.corrupt-2`, `-3` and so on when that name is taken) and a line on stderr says so; a file that cannot be opened is an error, never an empty store.

`lock.ts` is the lock both stores share. The lock is the directory `<HOME>/<name>.lock` (older versions made it with a bare `mkdir`, so they and this version still exclude each other). Ownership is a file inside it whose name says who holds it: `owner.<acquiredAtMs>.<pid>.<host>.<rand>`, where `host` is 8 hex characters of a hash of the machine name. To acquire: `mkdir`, write your own owner file, then read the directory and hold the lock only if yours is the sole entry; two claimants that see each other both remove their file and retry after a short random wait. To release: remove your file, then the (empty) directory. A holder is stale when its process is gone (same machine, checked with `process.kill(pid, 0)`), after 30 minutes if that process id is still alive (it covers a reused id), or after 2 minutes when it is on another machine (a shared home folder). A stale holder is taken over with one `rename` of exactly its file, so if it released meanwhile, or another waiter took over first, the rename fails and nobody else's lock is touched. An empty directory older than 2 minutes (an older version's lock, or a crash between two steps) is removed with `rmdir`; entries this version does not know are removed one by one by their own age. The directory is never removed recursively. A caller waits about 10 seconds, then fails with "Timed out waiting". On Windows a directory that was just removed stays pending for a moment and `mkdir` on its path fails with `EPERM`, `EACCES` or `EBUSY`: there those count as "busy" and are retried, and the last one is thrown at the wait limit so a real permission problem still shows as one. File writes under the lock go through `writeFileAtomic` (a uniquely named temp file, then a rename). Every file call is injectable (`LockIo`), and `test/lock.test.ts` interleaves callers by hand, plus two real runs: 25 callers in one process and 4 child processes.

`syncViews` reads the view count of kept clips that have a `postedUrl` with `yt-dlp -J` through `ytdlp()` and `limiter.run`. It skips entries tried in the last 6 hours (`viewsTriedAt` is set on success and on failure, so a broken link is not retried every run) and never throws. `formatSummary` builds the text the picker sees (the 8 newest kept, the 8 newest killed with noted ones first, the 3 best and 3 worst posted clips, under 1,500 characters, empty below 3 decisions). `buildPickPrompt` and `pickWithAI` take it as a trailing `taste` argument and insert it as its own section just before the transcript; with an empty string the prompt is byte-for-byte unchanged, and a test holds that.

`review.ts` is a plain `http` server for `assets/review/` (HTML, CSS, JS and the bundled Geist fonts; no build step and no external requests). It binds to `127.0.0.1`, puts a random token in every path, rejects any `Host` other than `127.0.0.1:<port>` or `localhost:<port>`, rejects POSTs with a foreign `Origin` or a non-JSON content type, sends a strict Content-Security-Policy, and serves a media file only for an entry id that is in `taste.json`, never a path from the request. `media/<id>` supports HTTP Range so the video can seek. The server takes a `TasteStore`, so tests run it on an ephemeral port with a temp store.

## Life of a request

All three cases start the same way. The agent calls `create_clips`, `mcp.ts` calls `createClips(jobs, outDir)`, and that runs `Promise.all` over `createClip` for every job (`src/core.ts:381`).

### (a) Plain clip from a regular video

1. **Cheap validation first.** If both times are relative, `createClip` parses them and runs `checkLength` (`src/core.ts:370`) before any network call. A reversed range or a range over `CLIPSFARM_MAX_CLIP_SEC` (default 600; `CLIPSWARM_MAX_CLIP_SEC` is accepted as an alias) fails immediately. The test suite relies on this (`test/core.test.ts:21`).
2. **Metadata.** `getRawInfo` runs `yt-dlp -J --no-playlist` once per URL. The result is cached and shared with every other caller.
3. **Resolve times.** Negative times count back from `info.duration` (`src/core.ts:214`). `"now"` and ISO timestamps are rejected because they only make sense for live streams.
4. **Section-only download** (`src/core.ts:408`), inside one limiter slot:
   - Format selection prefers mp4+m4a at or below `maxHeight` (default 1080).
   - `--download-sections "*start-end"` makes yt-dlp's ffmpeg fetch just that range, so a 30s clip from a 3h video downloads about 30s.
   - `--force-keyframes-at-cuts` gives frame-accurate edges.
5. **Optional vertical version.** With `vertical: true`, ffmpeg applies `VERTICAL_FILTER`: scale the whole frame to fit 1080x1920 and pad with black. It never crops. The download it works from is a temporary file too, and only the finished clip gets the final path (`withOutput`).
6. Returns a `ClipResult` with `path`, `bytes`, `durationSec`, `sourceStart` and `videoTitle`.

### (b) Clip from a livestream

When `info.is_live` is set, `createClip` hands off to `createLiveClip` (`src/core.ts:558`). yt-dlp isn't used for the download here. clipsfarm reads YouTube's HLS DVR window directly.

1. **Pick renditions.** `pickLiveFormats` (`src/core.ts:524`) takes the highest m3u8 video rendition at or below `maxHeight`. YouTube's live video renditions are usually video-only, so it pairs them with the best audio-only rendition. That audio's `acodec` is often reported as `null` rather than `"none"`, which is why the filter tests `!== "none"`.
2. **Fetch playlists.** Video and audio playlists are fetched in parallel. `parsePlaylist` (`src/core.ts:473`) turns each one into segments with:
   - `seq` (from `#EXT-X-MEDIA-SEQUENCE`, then incremented)
   - `start` (seconds into the window)
   - `dur` (from `#EXTINF`)
   - `pdt`, the wall-clock time from `#EXT-X-PROGRAM-DATE-TIME`, advanced by each segment's duration
3. **Resolve times.** `resolveLiveTime` (`src/core.ts:506`) maps each time into window seconds:
   - `"now"` is the end of the last segment (the live edge).
   - Negative offsets count back from the live edge.
   - ISO timestamps are measured against the first segment's `pdt`.
   - Positive offsets are rejected with an explanation.

   Requests older than the window (about an hour) or later than the live edge fail with a clear message.
4. **Select segments.** Video segments that overlap `[start, end)` are kept. Audio segments are matched **by sequence number**, not by time, so the two tracks line up even if their playlists start at different points.
5. **Download** (`downloadSegments`, `src/core.ts:541`). Eight workers per track fetch segments with `withRetry`, then concatenate them into `v.ts` and `a.ts` in a temp dir.
6. **Cut** with ffmpeg (`src/core.ts:158`):
   - **Default: stream copy.** `-c:v copy` is fast, but the clip starts at the first selected segment's beginning (`from = vSel[0].start`), up to ~5s early.
   - **`precise` or `vertical`:** re-encodes with libx264, seeks with `-ss` to the exact start, and applies the vertical fit if requested.

   Audio is always re-encoded to AAC 160k with `+faststart`.
7. **Report the real range.** `live.from` / `live.to` are ISO wall-clock times computed from `pdt`. A stream-copied clip therefore says honestly where it actually begins.

### (c) A "viral" clip

`createClip` sees `style: "viral"` and calls `createViralClip` (`src/core.ts:628`).

1. **Base clip.** It calls `createClip` recursively with `style: "plain", vertical: false` into a temp dir, so case (a) or (b) runs unchanged. The viral path reuses all the cutting logic.
2. **Word timings** (unless `captions: false`):
   - **VODs** (`sourceStart` is set): `getWords` (`src/core.ts:259`) asks for the transcript with `prefer: "auto"`. YouTube's json3 auto-captions carry one segment per word with its own `tOffsetMs`, which gives exact word timing. `parseJson3` (`src/core.ts:298`) handles both caption kinds:
     - Manual captions have no word timings, so their words are spread across the line weighted by length.
     - Overlapping auto-caption events are clamped so each word ends where the next begins.
     - Words are re-based so the clip starts at 0.
   - **Live clips, or no captions:** `transcribeLocal` (`src/viral.ts:216`) extracts 16kHz mono WAV with ffmpeg and runs `whisper-cli -ml 1 -sow -oj` (one word per segment, JSON output). Markers like `[BLANK_AUDIO]` and `♪♪` are filtered out. If whisper or the model is missing it returns `undefined`, and the clip renders without captions plus a `warnings` entry telling you to run `clipsfarm setup`.
3. **Render** (`renderViral`, `src/viral.ts:268`, inside one limiter slot):
   - **Geometry.** `computeLayout` (`src/viral.ts:285`) scales the whole frame to fit 1080x1920 at its own aspect ratio and never crops. If the header, video and captions fit stacked, it centres them as a group (wide sources). Otherwise it centres the video and lays the text over it (tall sources). The background is padded solid colour (default black); `background: "blur"` is opt-in.
   - **Header.** `renderHeader` returns a PNG. It's added with `-loop 1` and overlaid above the video with `shortest=1`.
   - **Captions.** `buildCaptionFrames` (`src/viral.ts:167`) groups words into chunks. A new chunk starts at 3 words, at more than 18 characters, after a pause over 0.6s, or after punctuation. Each word gets one frame with that word highlighted. `renderViral` writes one PNG per frame, plus `blank.png` for gaps, and an `ffconcat` list with per-file `duration`s. That list becomes a single image-sequence input through ffmpeg's **concat demuxer**, overlaid with `eof_action=pass`. The last entry is repeated because the concat demuxer ignores the final file's duration.
   - **Encode.** `videoEncoder` (`src/viral.ts:242`) uses `h264_videotoolbox` at 10 Mbps on macOS when ffmpeg has it (several times faster) and falls back to `libx264 -preset veryfast -crf 21` elsewhere. The output is trimmed with `-t` to the source duration.
4. The temp dir is removed in `finally`. The result is the base clip's result with the new `path`/`bytes` and any `warnings`.

## Concurrency and resilience

- **One shared `Semaphore`** (`src/core.ts:110`, `limiter` at `:124`). This is a module-level singleton, so every MCP call from every agent shares it. The default is `min(6, max(2, cpus))`, overridable with `CLIPSFARM_CONCURRENCY` (`CLIPSWARM_CONCURRENCY` alias). It wraps:
  - `yt-dlp -J`
  - each VOD download + vertical fit
  - each live segment download+cut
  - each viral render

  Ten agents asking for ten clips each queue up instead of forking a hundred yt-dlp processes. A job holds the limiter during its own step only. The viral path releases its slot after the base cut and takes a new one for the render, so nothing nests and nothing deadlocks.
- **A stopped process is really gone.** `exec` takes an optional time limit and an optional `AbortSignal`. Either one stops the child with SIGTERM, then SIGKILL 5 s later, and the call settles when the child itself has exited (not when its pipes close, which a grandchild such as yt-dlp's ffmpeg can hold open). On Windows the stop is `taskkill /T /F` on the child's whole tree, because npm's `.cmd` shims run through a shell. `limiter.run(fn, signal)` drops a caller that is cancelled while it still waits for a slot.
- **Caches store promises, not values.** Concurrent callers on the same URL await one in-flight request.
  - `infoCache` (`src/core.ts:211`) keeps VOD metadata for the life of the process. Live entries expire after `LIVE_INFO_TTL_MS` = 20s (`:208`), because the DVR window moves and the HLS URLs expire.
  - `transcriptCache` (`:236`) is keyed by `url::lang::prefer`.
  - Both caches delete an entry when its promise rejects, so a failure isn't cached.
- **`withRetry`** (`src/core.ts:158`) retries up to `CLIPSFARM_RETRIES` (default 3; `CLIPSWARM_RETRIES` alias) times with exponential backoff plus jitter (1s, 2s, 4s, + up to 0.5s). It wraps yt-dlp calls and every individual HLS segment fetch, because YouTube intermittently 403s single requests.
- **One bad job never sinks a batch.** `createClip` and `createViralClip` catch everything and return `{ ok: false, error }`. `createClips` is therefore a `Promise.all` that doesn't reject, and the agent gets a result per job. This is a project rule (see CONTRIBUTING.md): new failure modes must surface as a per-job `error` string.

## Design decisions (and why)

- **Text is drawn by clipsfarm, not by ffmpeg.** Homebrew's ffmpeg, like many builds, ships without libfreetype/libass, so `drawtext` and `subtitles` aren't available. clipsfarm converts font glyphs to vector paths with opentype.js, wraps them in SVG, rasterises with resvg (`loadSystemFonts: false`, so output is identical on every machine), and overlays PNGs. That works with any ffmpeg.
- **opentype.js stays on 1.x** (`^1.3.4`, which excludes 2.0). 2.0 emits `NaN` coordinates in some glyph paths, which corrupts the SVG. `test/core.test.ts:69` guards against this regression across many x positions and sizes.
- **Node is yt-dlp's JS runtime.** YouTube now requires running JavaScript to get stream URLs, and yt-dlp only enables Deno by default. `ytdlp()` (`src/core.ts:175`) checks once whether yt-dlp supports `--js-runtimes` and, if so, passes `node:<process.execPath>`. Node is guaranteed to be present because clipsfarm is running on it.
- **Live clips are stream-copied by default.** YouTube live segments are about 5s long and each begins on a keyframe, so a copy cut at a segment boundary is clean and almost instant. Re-encoding 720p60+ is slow. Accuracy is opt-in with `precise`, and the returned `live.from` is honest about the real start.
- **Live audio is matched by sequence number,** not by timestamp, because the two playlists can begin at different points.
- **Section-only VOD downloads** use `--download-sections` plus `--force-keyframes-at-cuts`, trading a small re-encode at the edges for not downloading hours of video.
- **Hardware encoding on macOS.** VideoToolbox makes viral renders several times faster. `-allow_sw 1` keeps it working on machines without the hardware block.
- **Captions prefer auto-captions for word timing.** Human captions have better text but only line-level timing. `get_transcript` (what the agent reads) prefers manual. `getWords` (what gets animated) prefers auto.
- **Compact tool output.** `get_transcript` returns plain lines, and `searchTranscript` merges overlapping hits. Agent context is expensive.

## Testing

`npm test` runs `tsx --test test/*.test.ts`. CI (`.github/workflows/ci.yml`) builds and tests on Node 20, 22 and 24, then smoke-tests `node dist/cli.js --help`.

- `test/core.test.ts` covers the pure logic: time parsing and round-trips, range validation without network, `parsePlaylist` (sequence numbers, offsets, wall clock), `resolveLiveTime`, the opentype NaN guard, header/caption PNG output, `fitText` truncation, and caption chunking.
- `test/render.test.ts` builds a synthetic 3s clip with lavfi, runs `renderViral` with a solid and a blurred background, and checks for 1080x1920 output with audio and the right duration. It is skipped if ffmpeg is missing.
- Nothing in the suite touches YouTube. Network paths are tested by hand (`npm run dev -- clip <url> 0:10 0:20`).

## Distribution

- **npm package** `clipsfarm`: `bin` includes `clipsfarm` and the `clipswarm` compatibility alias, both targeting `dist/cli.js`; the package ships `dist` and `assets`, which includes the font.
- **`.mcp.json`** runs the local build (`node dist/cli.js mcp`) when the repo is opened in Claude Code.
- **Claude Code plugin.** `.claude-plugin/marketplace.json` points to `plugins/clipsfarm/`. Its `plugin.json` starts the server with `npx -y clipsfarm mcp --out ./clips` and bundles its own copy of the `clipper` agent.
  - The two `clipper.md` files differ only in tool names (`mcp__clipsfarm__*` versus `mcp__plugin_clipsfarm_clipsfarm__*`). Keep their prompts in sync.
- **`server.json`** is the MCP registry entry (`io.github.Shoberman2/clipsfarm`, stdio).
- **Versions.** `0.4.0` appears in `package.json`, `server.json`, `plugin.json` and the `McpServer` constructor (`src/mcp.ts:17`). Bump all four together.

## Known limitations

- **YouTube only, in practice.** The live path assumes YouTube's HLS layout, and caption parsing assumes json3. Other yt-dlp sites may work for plain VOD clips.
- **YouTube has no captions while a stream is live.** `get_live_transcript` and `follow_live` transcribe the stream's audio with whisper.cpp instead, and viral live clips need whisper.cpp for their captions. Without whisper.cpp, agents clip live streams by time.
- **The DVR window is about an hour**, and that limit is set by YouTube.
- **Wide videos get small on a phone.** Because nothing is ever cropped, a 16:9 source fills only the middle third of the 9:16 frame. That's a deliberate trade-off: never hide relevant content.
- **Captions use one font and one style.** Glyphs the font doesn't have (emoji, CJK) are dropped by `sanitize`.
- **Some light work bypasses the limiter.** Caption PNG rendering and HLS playlist fetches run outside it (whisper.cpp transcription and all ffmpeg/yt-dlp work go through it).
- **Caches never evict VOD entries.** That's fine for a per-session MCP process, but worth revisiting for long-lived servers.
- **There's only a stdio transport.** HTTP/SSE is on the roadmap.

## Where to add things

- **New caption styles.** Add a field to `ViralOptions` (`src/viral.ts:18`), `ClipJob` and the zod schema. Branch in `renderCaption` (the drawing) and/or `buildCaptionFrames` (the chunking and timing). The concat-demuxer pipeline doesn't care what the PNGs look like. For new header looks, edit `renderHeader`.
- **New fonts.** Drop the `.ttf` into `assets/fonts/` (with its licence) or point `CLIPSFARM_FONT` at it (`CLIPSWARM_FONT` remains accepted).
- **New MCP tools.** Register them in `startMcpServer`. Return compact text, and route errors through `fail`.
- **New sources** (local files, other sites). Branch early in `createClip` next to the `is_live` check. Keep the "return `{ ok: false }`, never throw" contract.
- **Anything slow or external.** Run it through `limiter.run`, and wrap flaky network calls in `withRetry`.

## Watches (`src/watch.ts`, `src/pick.ts`)

Scheduled discovery. A watch is a YouTube search plus filters, stored in `~/.clipsfarm/state.json` along with the per-watch list of seen video ids and an inbox. If the new location does not exist but the former `~/.clipswarm` store does, the app continues using that store in place. Every write goes through `update()`, a read-modify-write under `withLock` (see below), so the launchd job and the MCP server can't clobber each other. Only a missing `state.json` is a fresh start: `load()` throws, naming the file, when it is damaged (also when a list in it is not a list) or cannot be opened, so nothing ever writes over it. `watch run` then fails with that message on every run (it lands in `watch.log`), and so do `watch list`, `watch status` and the MCP tools.

Scheduling is stateless: `runDue()` runs every watch whose `lastRunAt + everyMinutes` has passed. Anything can drive it: launchd (`installScheduler` writes `~/Library/LaunchAgents/dev.clipsfarm.watch.plist`, which runs `watch run` every 5 min with the installer's `PATH`), cron, `watch daemon`, or an agent calling `run_watch`.

One run (`runWatch`):

1. **Search.** yt-dlp `--flat-playlist` on a `results?search_query=…&sp=CAI%3D` (newest first) URL. Duration and view filters use the flat data; unseen ids continue.
2. **Qualify.** Full metadata per candidate gives the upload time, so videos past `maxAgeHours` are marked seen and skipped, until `maxVideosPerRun` are picked.
3. **Transcript.** YouTube captions (retried; they often 429 under load), else `transcribeUrl` downloads only the audio and runs whisper.cpp, grouped into lines by `wordsToSegments`.
4. **Pick moments** (`chooseMoments`), best first:
   - **AI.** `pickWithAI` runs `claude -p --output-format json --tools "" --strict-mcp-config --no-session-persistence` with the prompt on stdin. `buildPickPrompt` asks for 2–3× more candidates than needed, judged for entertainment (not completeness), each with a harsh 1–10 score and the exact first/last words. Transcripts over ~100k characters are split by `chunkSegments` into overlapping parts, two calls at a time. `finishPicks` validates the replies (`parsePicks`: numbers, min length, real 0-10 scores), `snapToWords` moves each edge onto the quoted words using caption word timings without taking in a neighbouring word, and `selectBest` keeps the top candidates scoring `MIN_SCORE` (7) or more, resolving overlaps by score. Malformed or unscored replies, or strong picks of unusable length, count as a picker failure and fall through to the pickers below. If the AI validly answers that nothing clears the bar, the video is marked `dismissed` and the weaker pickers are not tried. Parts overlap by more than the longest allowed clip, so no clip straddles a seam.
   - **Audience signals.** `fetchSignals` gets `getAudienceSignals` once per video (2 minute cap, skipped for the `heatmap` and `transcript` pickers). The AI picker receives them through `buildPickPrompt`'s `signals` parameter, where they replace the "most replayed" sentence. Without AI, `momentsFromSignals` turns the strongest ones into clip windows (the `audience` picker). Whatever picks, `attachEvidence` adds the overlapping signals' evidence to each moment.
   - **Most replayed.** `pickMoments` takes the top non-overlapping heatmap buckets (skipping the intro spike and outro), and `snapToSentences` moves the edges to caption boundaries. In practice YouTube only publishes heatmaps once a video is several days old, which is why AI is first.
   - **Transcript heuristic.** `pickFromTranscript` scores sliding windows for laughter/applause markers, emotional and story words, speaker changes, questions, numbers, strong words and words-per-second, minus lecture phrasing.
5. **Clip.** All picked videos render in parallel through `createClips` (shared limiter). The inbox records the paths and how moments were picked: `note` as a readable summary, and `picks` (`recordPicks`) with one `PickRecord` per rendered clip in the order of `clips` (hook, description, score, kind, why, evidence, method). A macOS notification fires via `osascript`.

