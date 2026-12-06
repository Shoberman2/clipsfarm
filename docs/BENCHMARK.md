# How fast is it?

Measured on 6 December 2026 with clipsfarm 0.3.0. Every number below is one real run, not an average, and you can repeat them with [`examples/benchmark.mjs`](../examples/benchmark.mjs).

## The short version

An 8-minute YouTube video became 3 vertical clips with a header and word-by-word captions in **66 seconds** on a MacBook Pro, with nothing else installed but Node, yt-dlp, ffmpeg and whisper.cpp. No Docker, no GPU server, no API key.

## What was measured

| What | Source video | Result | Time |
|---|---|---|---|
| One plain clip, 30 s, 1080p | 8 min 9 s | 1 clip | 23.0 s |
| One vertical clip with header and captions, 30 s | 8 min 9 s | 1 clip | 37.3 s |
| Whole video to clips, free picker | 8 min 9 s | 3 clips (29, 28 and 25 s) | 65.9 s |
| Whole video to clips, free picker, `stack` layout | 7 min 0 s | 3 clips (29, 28 and 26 s) | 98.3 s and 112.3 s (two runs) |
| Whole video up to the AI picker's verdict | 7 min 45 s | no clips: nothing scored 7 out of 10 | 33.7 s |
| Whole video up to the AI picker's verdict | 7 min 0 s | no clips: nothing scored 7 out of 10 | 40.4 s |
| Eight chosen cuts in one batch file, [`examples/gallery.json`](../examples/gallery.json) | 5 videos | 8 clips (5 to 20 s, 83 s in all) | 35 s and 36 s (two runs) |

"Whole video to clips" is everything a watch does for one video: read the metadata, get a transcript of the whole video, pick the moments, then download, caption and render each clip. Where the 65.9 seconds went:

| Step | Time |
|---|---|
| Metadata | 1.8 s |
| Captions request to YouTube (refused, see below) | 9.0 s |
| Transcribe all 8 minutes with whisper.cpp | 7.2 s |
| Pick 3 moments (transcript heuristic) | under 0.1 s |
| Download, caption and render 3 clips | 47.9 s |

The batch row is a different job. Its eight cuts are already written in the file, so nothing transcribes a whole video or picks moments: the clips are downloaded, captioned and rendered side by side. Both times are the whole command, start to finish, from a fresh data folder, with a load average of about 5 when each run started.

The free picker reads the transcript with a heuristic: no AI and no extra requests. The default picker also reads audience signals (1.4 to 1.9 s in these runs) and asks the local Claude Code CLI (13.4 and 15.7 s). In both AI runs it decided that nothing in the video was worth posting, so nothing was rendered. That is what it is for, and it is why those two rows have no clips.

The `stack` layout puts the whole frame on top and a close-up of whoever is speaking below it, which means finding faces in every clip. It is the slower layout.

## The conditions, including the unflattering ones

- **Machine:** MacBook Pro, Apple M5 Pro, 15 cores, 24 GB, macOS 27.2.1. Node 22.23, ffmpeg 8.0.1, whisper.cpp 1.9.5 with the `base.en` model (already downloaded), yt-dlp from Homebrew. A home internet connection.
- **The Mac's own hardware is used.** Renders go through VideoToolbox, the hardware encoder built into every Apple Silicon Mac, and whisper.cpp uses Metal. This is a laptop, but it is not a "CPU only" run.
- **The machine was busy.** Other work was running during every run: the load average was between 6 and 30 on 15 cores when runs started, and reached 74 during the 112-second run. An idle machine should do better.
- **YouTube refused caption requests that day** (HTTP 429 from this address). Every run spent about 9 seconds on that request before transcribing locally instead, and each captioned clip was transcribed locally too. When captions are available, the whole-video transcription is skipped.
- **One run includes a tool update.** In the 98.3-second run clipsfarm downloaded a newer yt-dlp (37.5 MB) by itself and carried on. The 112.3-second run is the same job afterwards, on a busier machine.
- **Download speed is part of every number.** clipsfarm downloads only the seconds it clips, but those seconds still come from YouTube at whatever speed it allows.
- Source videos are NASA's. The renders were deleted after timing.

## Next to OpenShorts

[OpenShorts](https://github.com/mutonby/openshorts) is the best-known open-source clipper. Its README compared its two versions like this when read on 6 December 2026:

|  | Self-hosted (the open-source repo) | Hosted on openshorts.app |
|---|---|---|
| Speed | 5 to 8 min per 8-min video on CPU | About 50s on our NVIDIA GPU |
| Setup | Docker, 8GB+ RAM, model downloads | Sign in and paste a link |

So, for an 8-minute video: about 1 minute on a laptop for clipsfarm, against 5 to 8 minutes for self-hosted OpenShorts on a CPU, and about 50 seconds for its hosted service on an NVIDIA GPU, as OpenShorts publishes them.

This is not a like-for-like race, and it should not be read as one:

- We did not run OpenShorts. Its numbers are its own, on its own hardware.
- The pipelines differ. OpenShorts asks Gemini for the moments, follows faces to reframe every clip, and makes as many clips as it finds. The 66-second run made 3 clips of about 30 seconds in the default layout, which fits the whole frame and does not look for faces. The closest thing clipsfarm has to face-following is the `stack` layout, measured above at 98 and 112 seconds.
- An Apple Silicon laptop has a hardware encoder and a GPU. The fair reading is that clipsfarm on your own laptop lands near the figure OpenShorts gives for its hosted GPU service.

## Run it yourself

```bash
git clone https://github.com/Shoberman2/clipsfarm && cd clipsfarm
npm install && npm run build
node examples/benchmark.mjs "https://www.youtube.com/watch?v=VIDEO_ID" --picker transcript --clips 3 --seconds 30
```

The batch row is one command in the same folder:

```bash
time node dist/cli.js batch examples/gallery.json --out clips
```

It prints the machine, each step's time and the total. `--picker auto` times the default path (audience signals and the AI picker; that uses your Claude Code account), `--layout stack` times the stack layout. The run uses its own temporary data folder, so it never touches your watches or your taste memory.
