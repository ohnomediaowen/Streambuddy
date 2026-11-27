# Cue Stream

Show control and live streaming in one app, for Mac and Windows. Run your show from a cue list with a big **GO** button, fire sounds from a sound pad, play background music from playlists, and stream it all: a **horizontal (16:9)** and a **vertical (9:16)** version at the same time, to YouTube, Facebook, Instagram, TikTok, Twitch and more. Cues can drive the broadcast itself (switch scenes, go live, start recording, show or hide sources), phones on your Wi-Fi become cameras, and sound can go out to Dante and several sound cards at once.

Cue Stream combines Stream Buddy (the studio) and Cueline (the show control). Show files from Cueline (`.cueline`) open as they are, and on first launch Cue Stream copies your Stream Buddy scenes, destinations and settings.

## Download

Get the latest installer from the [Releases page](https://github.com/ohnomediaowen/Streambuddy/releases/latest):

| System | File |
| --- | --- |
| Windows 10/11 | `Cue-Stream-Setup-x.y.z.exe` |
| Mac with Apple Silicon (M1 or newer) | `Cue-Stream-x.y.z-mac-arm64.dmg` |
| Mac with Intel | `Cue-Stream-x.y.z-mac-x64.dmg` |

The app isn't code-signed yet, so the first launch needs one extra click:

- **Windows:** if you see "Windows protected your PC", click **More info → Run anyway**.
- **Mac:** open the DMG, drag Cue Stream to Applications, then right-click it and choose **Open**. If macOS says it's damaged, run `xattr -cr "/Applications/Cue Stream.app"` in Terminal once.

Stream keys are stored in your system keychain, which is tied to the app, so on a Mac you may need to paste your stream keys again the first time.

## Two tabs, one show

- **Studio:** scenes, sources, the two canvases, the audio mixer, destinations, recording and chat. A cue bar at the top shows the next cue and what's playing, with **GO** (or Space), **Stop all**, **Pad** and **Playlist**.
- **Show:** the full cue list: audio, video, image, fade, wait, group, start, stop, pause, go to, memo and **broadcast** cues; pre/post-waits, auto-continue and auto-follow, standby-then-GO, show mode, the sound pad and playlist windows, MIDI and OSC, the iPad/Stream Deck remote and the network link between computers.

Switch tabs with the buttons at the top or Ctrl/⌘+Alt+1 and 2.

### The show in your stream

- **Show audio** is on the mixer from the start: everything the cue list, sound pad and playlist play goes to your stream at the level you set there. Add more Show audio sources if you want the pad or playlist on its own fader.
- **Show video** is a source you add to any scene. Video and image cues play into it with their fades, opacity and layers, and their sound gets its own mixer channel. A projector output (Video menu) still works alongside it.
- **Broadcast cues** (the radio-waves button, or Ctrl/⌘+0) make the cue list run the broadcast: **switch scene**, **go live**, **end stream**, **start / stop recording**, and **show / hide a source**, on both canvases or just one. They follow pre-waits and continue modes like any cue, so one GO can start the walk-in music, cut to the stage camera and go live.

### Cameras

- **Phone cameras over Wi-Fi, no app needed.** Click **Phones** (or Broadcast › Connect a Phone Camera), scan the QR code with each iPhone or Android phone, accept the one-time certificate warning, name the camera and tap **Start camera**. Then add a **Phone camera** source and pick the phone. Each phone can send 720p, 1080p or 4K at 30 or 60 fps, switch between its lenses, and shows a red **ON AIR** border while it's in the live scene. Connect as many as your network can carry.
- **CueCam camera source.** If you run the CueCam app, add a **CueCam camera** source and pick Camera 1–4. It plays CueCam's low-latency WebRTC feed straight into the studio, with its rotate/mirror/flip settings applied. Use this instead of a Browser source pointed at CueCam, which is much slower.
- **Iriun Webcam, NDI and others** appear as normal **Camera** sources once their app is running: Iriun Webcam, NDI through the free NDI Tools (*NDI Webcam Input* on Windows, *NDI Virtual Input* on Mac), Camo, OBS Virtual Camera and capture cards.

### Audio outputs and Dante

- **Show outputs** (Show Settings › Audio): the cue list, sound pad and playlist each choose their own output device and channel pair, and any audio cue can be routed to its own channels. A Dante Virtual Soundcard (or a Dante PCIe/USB card) with many channels lets each cue land on its own Dante channel.
- **Program outputs** (Settings › Audio): the stream mix can also play on any number of other devices and channel pairs at once, for example a second sound card for the room and Dante channels 9–10 for a recorder.
- On Windows, use the Dante device's WDM channels (Dante Virtual Soundcard in WDM mode). Each device runs on its own clock; for sample-locked multichannel work, keep everything on one Dante device.

## What the studio does

- **Two canvases, one show.** Every scene has a horizontal and a vertical layout. Drag and resize layers directly on either preview; each layer can be shown or hidden per canvas (the **H** and **V** buttons in Sources).
- **Multistream.** Add any number of destinations and assign each to a canvas. Each destination runs independently: if one platform drops, it reconnects on its own and the others keep going.
- **All your chats in one place.** Twitch, YouTube, Kick, TikTok, Facebook, Instagram and Discord chats, each in its own tab and merged into one **All** feed, plus a **Chat on stream** source.
- **Import from OBS Studio or Streamlabs Desktop.** **Import scenes** (top right, or File › Import OBS or Streamlabs Scenes) finds the scene collections on your computer, or opens a file:
  - **OBS Studio** scene collections (`.json`, or Scene Collection › Export): scenes, sources, positions, crops, groups, nested scenes and audio devices.
  - **Streamlabs Desktop** scene collections (found automatically in `slobs-client/SceneCollections`): the same, plus folders, global audio and Streamlabs' dual-output vertical layouts, and the canvas sizes they were made for.
  - **Streamlabs `.overlay` files** (exported overlays and overlay themes): unpacked with their images and videos and fitted to your canvas. Streamlabs widgets (alerts, goals) come in as browser sources; paste each widget's URL from streamlabs.com, because overlays don't carry it.
  - Scenes without a vertical layout get one generated to fine-tune. Filters aren't imported.
- **Sources:** cameras, phone cameras, screen and window capture, microphones, desktop audio (Windows), show video and show audio, images, video/audio files, text, colors, browser sources (alerts, widgets), chat and scenes inside scenes.
- **Recording** of either or both canvases (MKV, or MP4 converted when you stop), and **hardware encoding** where available.

## Quick start

1. **Import scenes** (top right) from OBS Studio or Streamlabs Desktop, or build a scene with the **+** under Sources.
2. Under each preview, click **Add a horizontal destination** / **Add a vertical destination**, pick the platform and paste your stream key.
3. Arrange the vertical layout: click a layer in the vertical preview and drag it. Right-click a layer for **Fill vertical canvas**, **Copy layout from horizontal** and more.
4. Press **Go live everywhere**, or **Go live** on just one canvas, or put a **Go live** broadcast cue in your cue list.
5. In the **Show** tab, drop audio and video files onto the cue list, add broadcast cues between them, and run the show with **GO**.

### Where to find server URLs

| Platform | Server URL |
| --- | --- |
| Twitch | filled in automatically |
| YouTube | filled in automatically (works for vertical/Shorts too) |
| Facebook | filled in automatically (RTMPS) — copy the key from Live Producer → Streaming software |
| Instagram | instagram.com on desktop → Create → Live video → copy Stream URL and key (new key each session) |
| Kick | Kick → Settings → Stream URL & Key |
| TikTok | TikTok LIVE Center / LIVE Studio → server URL and key (TikTok gives stream keys only to accounts with LIVE access) |
| X | Media Studio → Producer → RTMP URL |
| Anything else | choose **Custom RTMP** and paste the RTMP/RTMPS URL |

## Chat

Open **Settings → Chat** (or the **+** in the Chat panel) and add each chat:

| Platform | What to enter | Notes |
| --- | --- | --- |
| Twitch | channel name | Read instantly, no sign-in needed. Sign in inside the tab to reply. |
| YouTube | your @handle or the live video link | Found automatically once you're live. |
| Kick | channel name | |
| TikTok | @username | Shows while you're live. |
| Facebook | the live video link | |
| Instagram | username | |
| Discord | a channel link (right-click channel → Copy Link) | Sign in once inside the tab. |
| Other | any chat page URL (Restream, StreamElements, etc.) | Shown in its own tab. |

For a Discord go-live post, paste a webhook URL (Server Settings → Integrations → Webhooks) under **Discord** in the same settings tab.

## Known limitations

- Instagram and TikTok only give stream keys to some accounts, and Instagram issues a new key for every live session.
- Phone cameras use a certificate Cue Stream makes itself, so each phone shows a warning once. The phone has to stay unlocked with the camera page open; plug it in for long shows.
- NDI sources come in through NDI Tools' virtual webcam rather than directly.

- macOS can't capture desktop audio directly; install a loopback device such as [BlackHole](https://existential.audio/blackhole/) and add it as a Microphone source.
- Browser-source audio (alert sounds) isn't mixed in directly. On Windows, enable "Play page audio through my speakers" and add Desktop audio.
- The combined **All** chat feed reads messages from each platform's own chat page, so if a platform redesigns its chat, that platform's tab keeps working but its messages may stop appearing in **All** until an update.
- Google may block signing in to YouTube inside embedded pages; reading YouTube chat works without signing in.
- OBS filters, plugin sources and game capture aren't imported as-is (game capture becomes window capture).

## Building from source

```bash
npm install
npm start          # run in development
npm test           # importer, pipeline, phone server and show engine tests (needs ffmpeg on PATH)
npm run test:ui    # end-to-end run of studio + show + phone camera in Chromium (needs Playwright and ffmpeg)
npm run dist       # build an installer for the current OS into dist/
```

Every push to `main` builds the Windows and Mac installers on GitHub Actions and publishes them as the release for the version in `package.json`. To publish a new version, bump `version` (for example to `2.0.1`) and push.

### How it works

The studio window composites each canvas onto an HTML canvas at its native resolution. Each canvas is captured with MediaRecorder and piped to its own FFmpeg encoder in the main process, which produces H.264/AAC once. That encoded stream is copied (not re-encoded) to one small FFmpeg relay per destination, so adding platforms costs almost no extra CPU and each connection fails and recovers independently.

```
cue list ─┬─> show audio (cues, pad, playlist) ─┐        ┌─> your PA / Dante channels
          ├─> show video ───────────────────────┤        │
          └─> broadcast cues (scene, live, rec) │        │
phones, cameras, screens, mics ─────────────────┴─> scene ─┬─> horizontal canvas ─> encoder ─┬─> YouTube
                                                           │                                 ├─> Facebook
                                                           │                                 └─> recording
                                                           └─> vertical canvas   ─> encoder ─┬─> TikTok
                                                                                             └─> Instagram
```

The show runs in the Show tab as its own page inside the studio window, so its audio streams straight into the studio mixer without leaving the computer. Phone cameras connect to a small HTTPS server in the app (`src/main/phones.js`) and send their video over WebRTC directly to the studio.

```
src/main/          Electron main process: windows, menus, outputs (FFmpeg), phone server
src/main/show/     Show control main process: show files, sound pad / playlist / video windows, remote, network link
src/renderer/      The studio (Studio tab): compositor, mixer, sources, dialogs
src/show/          The show (Show tab): cue engine, audio engine, sound pad, playlists, inspector
src/phone/         The page phones open to send their camera
```

## License

MIT. Bundled FFmpeg binaries are licensed under the GPL/LGPL.
