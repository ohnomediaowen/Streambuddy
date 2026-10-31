// The seam between show logic and real playback. The cue engine, sound pad and playlist only talk
// to these interfaces; the audio/video layers implement them, and tests use fakes.
#pragma once

#include "cuestream/model.hpp"

#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace cs {

// Time in seconds. In the app this is the audio device clock; in tests a number you advance.
using Clock = std::function<double()>;

// One playing instance of a cue, pad or track.
class MediaHandle {
public:
  virtual ~MediaHandle() = default;
  virtual void stop(double fadeSeconds, bool natural = false) = 0;
  virtual void pause(double holdDb) = 0;
  virtual void resume() = 0;
  virtual void setVolumeNow(double db) = 0;
  virtual void rampVolume(const std::vector<double>& dbValues, double seconds) = 0;
  virtual void setOpacityNow(double) {}
  virtual void rampOpacity(const std::vector<double>&, double) {}
  virtual void seek(double) {}
  virtual void setFx(const Fx&) {}
  virtual void setLoops(double /*loops, 0 or inf = forever*/) {}
  // The picture of a video clip, for the studio to draw (null for audio).
  virtual void* videoSource() { return nullptr; }
};

struct PlayOptions {
  double offset = 0;
  double volumeDb = 0;
  double opacity = 1;
  std::optional<Segment> segment;
  double loops = 1; // kInfinity = forever
  double total = 0;
  int runId = 0;
};

class MediaBackend {
public:
  virtual ~MediaBackend() = default;
  // Length of the cue's file in seconds once it is loaded; nullopt until then.
  virtual std::optional<double> getDuration(const Cue& cue) = 0;
  // Loads the file, then calls done(error) — nullopt when it worked.
  virtual void ensureLoaded(const Cue& cue, std::function<void(std::optional<std::string> error)> done) = 0;
  virtual std::shared_ptr<MediaHandle> play(const Cue& cue, const PlayOptions& opts) = 0;
  virtual std::optional<std::string> fileError(const Cue&) { return std::nullopt; }
  virtual bool isVideo(const Cue& cue) { return cue.type == CueType::Video || isVideoFile(cue.file); }
};

} // namespace cs
