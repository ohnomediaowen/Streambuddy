# Cue Stream in C++

A native rewrite of Cue Stream (currently Electron/JavaScript, ~18,600 lines) in C++20 on Qt 6 and
FFmpeg, for Windows and macOS. Goals, in order: smooth GPU video, pro audio (ASIO, CoreAudio,
Dante, many channels), a small native app, and a codebase that is easy to own long term.

The Electron app stays the shipping product until the native app reaches feature parity. Both read
and write the same files (`.cueline` shows, scene collections, settings), so you can switch between
them at any stage.

## Libraries

| Need | Library | Why |
|---|---|---|
| UI, windows, menus, GPU access | Qt 6.8 LTS (Widgets + QRhi) | One UI toolkit for Windows and macOS; QRhi talks to D3D11/D3D12 and Metal |
| Decode, encode, mux, RTMP(S) | FFmpeg 7 (libav*) | The same engine the Electron app drives as a separate process, now linked in |
| Hardware encoding | FFmpeg: NVENC, Quick Sync, AMF (Windows); VideoToolbox (macOS) | Low CPU use when streaming to several platforms at once |
| Audio devices | RtAudio (ASIO, WASAPI, CoreAudio) | Multichannel, low latency; Dante Virtual Soundcard shows up as ASIO/CoreAudio |
| Phone cameras | libdatachannel (WebRTC) + Qt HTTP server | The same phone web page as today, no app on the phone |
| MIDI | RtMidi | Pads and cues on MIDI controllers |
| JSON | nlohmann/json | Show and scene files, unchanged formats |
| Tests | Catch2 | The JavaScript tests are ported one for one |

## Modules

```
native/
  core/     Pure C++20: data models, cue engine, sound pad, playlist, program takes, imports.
            No Qt, no FFmpeg, so it builds and is tested everywhere (including CI on Linux).
  media/    FFmpeg: file decoding (audio + video frames), waveform peaks, probing.
  audio/    Mixer graph: buses (cues, pads, playlist, studio), per-track routing to channel
            pairs/mono outputs, EQ/compressor/limiter, meters, RtAudio devices.
  render/   GPU compositor on QRhi: scenes, sources, transforms, crops, nested scenes,
            transitions, both canvases, video pad takes; zero-copy upload of decoded frames.
  output/   Encoders and multistreaming: one encode per canvas, many RTMP(S) destinations,
            recording, program audio outputs.
  sources/  Cameras, screen/window capture, media files, images, colour, browser (Qt WebEngine),
            phones, show audio/video.
  net/      iPad remote + OSC, network link between machines, phone server, chat connectors.
  app/      Qt Widgets UI: Studio tab, Show tab, sound pad and playlist windows, settings.
```

`core` defines small interfaces (`MediaBackend`, `MediaHandle`, `Clock`) that `audio`/`media`
implement, just as the JavaScript engine is driven by a backend and a clock. That keeps every
timing rule testable with a fake clock.

## Stages

Each stage ends with a Windows and macOS build from CI and its tests passing.

1. **Foundation** *(this stage)*: CMake project, `core` with the show model and file format,
   cue engine, sound pad player (including video pads), program takes, playlist player; the
   JavaScript tests ported; a Qt app that opens a `.cueline` show, shows the cue list and runs
   GO/Stop; Windows + macOS CI.
2. **Audio**: FFmpeg decoding, RtAudio output, the mixer graph with per-track routing and
   Dante/multichannel, fades, EQ/dynamics, meters. Cues, pads and playlists make sound.
3. **Show UI**: full cue list editing, inspector, waveform trim, sound pad window, playlist
   window, keys and MIDI, show mode, undo.
4. **Studio video**: QRhi compositor, scenes and sources, both canvases, preview editing
   (including selecting and dragging items under other layers), transitions, video cues and
   video pads on program.
5. **Streaming**: hardware/software encoders, multistreaming to YouTube, Facebook, TikTok and
   Instagram, recording, program audio outputs, stream keys in the OS keychain.
6. **Sources**: cameras, screen capture, browser sources, phone cameras over WebRTC with tally.
7. **Imports and network**: OBS and Streamlabs scene import, iPad remote, OSC, network link,
   chat.
8. **Parity and switch-over**: installers, auto-update, file-compatibility tests against the
   Electron app, then the native app becomes Cue Stream 3.0.

## Parity checklist

Show: cue types (audio, video, image, fade, wait, group, start, stop, pause, go to, memo,
broadcast) · pre/post-wait, auto-continue/follow · groups (parallel/sequence) · loops, trim,
fade in/out with curves · several cue lists · hotkeys · show mode · remote/OSC/network link.

Sound pad: banks, grid up to 8×8, modes (once, loop, hold, toggle), retrigger, choke groups,
per-pad output, EQ/dynamics, keys/MIDI, video pads that take the program feed.

Playlist: several lists, loop, shuffle, crossfade, per-track level, play now/next, own output.

Studio: scenes, sources, two canvases, layout editing, transitions, multistream, record,
program outputs, phone cameras with tally, chat, OBS/Streamlabs import.
