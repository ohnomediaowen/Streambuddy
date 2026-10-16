# Stream Buddy

A lightweight streaming studio for Mac and Windows. Stream a **horizontal (16:9)** and a **vertical (9:16)** version of your show at the same time, each to as many platforms as you like — Twitch and YouTube on one, TikTok and Instagram on the other. Bring your existing OBS scenes with you.

## Download

Get the latest installer from the [Releases page](https://github.com/ohnomediaowen/Streambuddy/releases/latest):

| System | File |
| --- | --- |
| Windows 10/11 | `Stream-Buddy-Setup-x.y.z.exe` |
| Mac with Apple Silicon (M1 or newer) | `Stream-Buddy-x.y.z-mac-arm64.dmg` |
| Mac with Intel | `Stream-Buddy-x.y.z-mac-x64.dmg` |

The app isn't code-signed yet, so the first launch needs one extra click:

- **Windows:** if you see "Windows protected your PC", click **More info → Run anyway**.
- **Mac:** open the DMG, drag Stream Buddy to Applications, then right-click it and choose **Open**. If macOS says it's damaged, run `xattr -cr "/Applications/Stream Buddy.app"` in Terminal once.

## What it does

- **Two canvases, one show.** Every scene has a horizontal and a vertical layout. Drag and resize layers directly on either preview; each layer can be shown or hidden per canvas (the **H** and **V** buttons in Sources).
- **Multistream.** Add any number of destinations and assign each to a canvas. Each destination runs independently: if one platform drops, it reconnects on its own and the others keep going.
- **All your chats in one place.** Connect Twitch, YouTube, Kick, TikTok, Facebook, Instagram and Discord chats. Each gets its own tab in the Chat panel (sign in once to reply) and every message is merged into a single **All** feed. Add a **Chat on stream** source to show the combined chat on either canvas, and post a go-live announcement to your Discord server automatically.
- **Import from OBS.** File → Import OBS Scene Collection finds your OBS scene collections automatically (or open an exported `.json`). Scenes, sources, positions, sizes, crops, groups, nested scenes and your Desktop Audio / Mic devices come across, and a vertical layout is generated for every scene for you to fine-tune.
- **Sources:** screen and window capture, cameras, microphones, desktop audio (Windows), images, video/audio files, text, colors, browser sources (Streamlabs/StreamElements alerts, chat widgets), and scenes inside scenes.
- **Audio mixer** with meters, volume, mute, monitoring, and "always on" sources.
- **Recording** of either or both canvases (MKV, or MP4 converted when you stop).
- **Hardware encoding** where available (Apple VideoToolbox, NVIDIA NVENC, Intel Quick Sync, AMD AMF), with x264 as the fallback.
- Fade or cut scene transitions, keyboard shortcuts (1–9 switch scenes, arrows nudge, Delete removes), stream keys stored encrypted in your OS keychain.

## Quick start

1. **Import from OBS** (top right) or build a scene with the **+** under Sources.
2. Under each preview, click **Add a horizontal destination** / **Add a vertical destination**, pick the platform and paste your stream key.
3. Arrange the vertical layout: click a layer in the vertical preview and drag it. Right-click a layer for **Fill vertical canvas**, **Copy layout from horizontal** and more.
4. Press **Go live everywhere**, or **Go live** on just one canvas.

### Where to find server URLs

| Platform | Server URL |
| --- | --- |
| Twitch | filled in automatically |
| YouTube | filled in automatically (works for vertical/Shorts too) |
| Facebook | filled in automatically (RTMPS) — copy the key from Live Producer → Streaming software |
| Instagram | instagram.com on desktop → Create → Live video → copy Stream URL and key (new key each session) |
| Kick | Kick → Settings → Stream URL & Key |
| TikTok | TikTok LIVE Center / LIVE Studio → server URL and key (needs LIVE access on your account) |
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

- macOS can't capture desktop audio directly; install a loopback device such as [BlackHole](https://existential.audio/blackhole/) and add it as a Microphone source.
- Browser-source audio (alert sounds) isn't mixed in directly. On Windows, enable "Play page audio through my speakers" and add Desktop audio.
- The combined **All** chat feed reads messages from each platform's own chat page, so if a platform redesigns its chat, that platform's tab keeps working but its messages may stop appearing in **All** until an update.
- Google may block signing in to YouTube inside embedded pages; reading YouTube chat works without signing in.
- OBS filters, plugin sources and game capture aren't imported as-is (game capture becomes window capture).

## Building from source

```bash
npm install
npm start          # run in development
npm test           # importer + pipeline tests (needs ffmpeg on PATH)
npm run dist       # build an installer for the current OS into dist/
```

Every push to `main` builds the Windows and Mac installers on GitHub Actions and publishes them as the release for the version in `package.json`. To publish a new version, bump `version` (for example to `1.0.1`) and push.

### How it works

The studio window composites each canvas onto an HTML canvas at its native resolution. Each canvas is captured with MediaRecorder and piped to its own FFmpeg encoder in the main process, which produces H.264/AAC once. That encoded stream is copied (not re-encoded) to one small FFmpeg relay per destination, so adding platforms costs almost no extra CPU and each connection fails and recovers independently.

```
scene ─┬─> horizontal canvas ─> encoder ─┬─> Twitch
       │                                 ├─> YouTube
       │                                 └─> recording
       └─> vertical canvas   ─> encoder ─┬─> TikTok
                                         └─> Instagram
```

## License

MIT. Bundled FFmpeg binaries are licensed under the GPL/LGPL.
