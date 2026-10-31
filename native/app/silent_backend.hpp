// Stage 1 media backend: no audio or video output yet (that arrives with the audio stage).
// Media cues report that playback isn't available, so the engine marks them and carries on,
// and every timing rule (pre-wait, post-wait, groups, auto-continue/follow, broadcast) still runs.
#pragma once

#include "cuestream/media.hpp"

#include <QTimer>

namespace cs::app {

class SilentBackend : public MediaBackend {
public:
  std::optional<double> getDuration(const Cue&) override { return std::nullopt; }
  void ensureLoaded(const Cue&, std::function<void(std::optional<std::string>)> done) override {
    // Answer on the next turn of the event loop, like a real load would.
    QTimer::singleShot(0, [done = std::move(done)] { done(std::string("Audio and video playback arrive in the next stage of the native app")); });
  }
  std::shared_ptr<MediaHandle> play(const Cue&, const PlayOptions&) override { return nullptr; }
};

} // namespace cs::app
