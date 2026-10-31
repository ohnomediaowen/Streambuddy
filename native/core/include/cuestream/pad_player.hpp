// Sound pad playback: instant-play buttons that run independently of the cue list.
// A port of src/show/pad-player.js, including video pads (their clip takes the program feed).
#pragma once

#include "cuestream/media.hpp"
#include "cuestream/model.hpp"

#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace cs {

struct PadVoice {
  int id = 0;
  std::string padId;
  std::shared_ptr<MediaHandle> voice;
  bool video = false;
  double start = 0, duration = 0, segLength = 0;
  bool paused = false;
  double pausedAt = 0;
};

struct PadStatus {
  double start = 0, elapsed = 0;
  std::optional<double> duration, remaining, progress; // duration/remaining may be infinite
  int count = 0;
  bool paused = false, loading = false;
};

// A video pad's clip went on ("start") or off ("stop") the program feed.
struct VideoEvent {
  enum Kind { Start, Stop } kind;
  int voiceId = 0;
  std::string padId;
  void* source = nullptr; // MediaHandle::videoSource()
  double fadeIn = 0, fade = 0;
};

class PadPlayer {
public:
  PadPlayer(MediaBackend& audio, Clock clock, std::function<SoundPad&()> getSoundPad,
            std::function<void(const VideoEvent&)> onVideo = nullptr);

  int on(std::function<void()> fn);

  Pad* pad(const std::string& padId);
  bool isPlaying(const std::string& padId) const;
  bool isPaused(const std::string& padId) const;
  std::vector<PadVoice*> voicesFor(const std::string& padId);

  bool press(const std::string& padId);   // a pad button went down (mouse, key or MIDI)
  void release(const std::string& padId); // only hold-mode pads care
  bool play(const std::string& padId);    // transport: resume, or start if stopped
  bool pause(const std::string& padId);
  void resume(const std::string& padId);
  void setLoop(const std::string& padId, bool on);
  void stopPad(const std::string& padId, std::optional<double> fade = std::nullopt);
  void stopAll(std::optional<double> fade = std::nullopt);
  void setPadVolume(const std::string& padId, double db);
  void setPadFx(const std::string& padId, const Fx& fx);

  bool tick(); // retires one-shots that reached their end
  std::map<std::string, PadStatus> status();

  size_t voiceCount() const { return voices_.size(); }
  size_t pendingCount() const { return pending_.size(); }

private:
  Cue cueFor(const Pad& pad) const;
  void start(const Pad& pad);
  void stopVoice(int voiceId, std::optional<double> fade);
  void emit();

  MediaBackend& audio_;
  Clock clock_;
  std::function<SoundPad&()> getSoundPad_;
  std::function<void(const VideoEvent&)> onVideo_;
  std::map<int, PadVoice> voices_;
  std::set<std::string> pending_;
  int seq_ = 0;
  std::map<int, std::function<void()>> listeners_;
  int listenerSeq_ = 0;
};

// Video pad clips on the program feed. The pad's fades also fade the picture; with no fades it is
// a straight cut both ways. Port of src/show/program-take.js.
class ProgramTakes {
public:
  explicit ProgramTakes(Clock now) : now_(std::move(now)) {}
  void handle(const VideoEvent& e);
  struct Frame { void* source; double alpha; };
  std::vector<Frame> frames(); // what to draw over program, oldest first
  bool active() const { return !takes_.empty(); }
  void clear() { takes_.clear(); }

private:
  struct Take { int id; std::string padId; void* source; double t0, fadeIn; std::optional<double> stopAt; double fadeOut; };
  double alpha(const Take& t, double now) const;
  Clock now_;
  std::vector<Take> takes_;
};

} // namespace cs
