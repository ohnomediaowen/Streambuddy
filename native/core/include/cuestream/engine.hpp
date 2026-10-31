// Playback engine: turns GO presses into running cues. A port of src/show/engine.js.
//
// Timing model (per run of a cue):
//   t0 ─ pre-wait ─▶ actionStart ─ action (duration) ─▶ actionEnd
//                      └─ post-wait ─▶ postWaitAt  (auto-continue fires here)
// Auto-follow fires at actionEnd. A run stays alive until its action has finished and any
// pending auto-continue has fired. Media playback goes through a MediaBackend; time comes from a
// Clock, so tests drive it with a fake clock.
#pragma once

#include "cuestream/media.hpp"
#include "cuestream/model.hpp"

#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace cs {

enum class Param { Volume = 0, Opacity = 1 };

struct Fade {
  int ownerRunId = 0;
  bool fadeIn = false, fadeOut = false;
  double from = 0, to = 0, start = 0, duration = 0;
  std::string curve = "scurve";
  bool paused = false;
  double pausedValue = 0, pausedAt = 0;
};

enum class Phase { PreWait, Loading, Action };

struct Run {
  int id = 0;
  std::string cueId;
  CueType type = CueType::Memo;
  Phase phase = Phase::PreWait;
  double t0 = 0, actionStart = 0;
  std::optional<double> actionEnd;
  double postWaitAt = 0;
  bool continued = false, followed = false, actionDone = false, paused = false;
  double pausedAt = 0;
  std::optional<int> parentRunId;
  std::shared_ptr<MediaHandle> handle;
  double levels[2] = {0, 1};
  std::optional<Fade> fades[2];
  std::vector<std::string> fadeTargets;
  std::optional<std::string> error;
  double fadeInTotal = kInfinity;
  double fadeOutLen = 0;
  std::string fadeOutCurve = "scurve";
  bool fadeOutStarted = false;
  std::optional<double> levelBeforeFadeOut;
};

struct RunStatus {
  Phase phase = Phase::PreWait;
  bool paused = false;
  std::optional<std::string> error;
  double preWaitElapsed = 0, elapsed = 0;
  std::optional<double> duration, remaining, progress;
  bool postWaitPending = false;
  std::optional<double> levelDb, opacity;
};

class Engine {
public:
  Engine(MediaBackend& backend, Clock clock, std::function<Show&()> getShow);

  // Called for every change: "playhead", "go", "runs", "error". data is a cue id or message.
  using Listener = std::function<void(const std::string& kind, const std::string& data)>;
  int on(Listener fn);
  void off(int token);

  // Broadcast cues are handled by the studio; anything it throws is caught (the show goes on).
  std::function<void(const Cue&)> onBroadcast;
  bool wrapAtEnd = false;

  bool idle() const { return runs_.empty() && deferred_.empty(); }

  std::optional<std::string> getPlayhead(const std::string& listId);
  void setPlayhead(const std::string& listId, const std::optional<std::string>& cueId);
  void initPlayheads();
  std::optional<std::string> go(const std::string& listId);

  std::shared_ptr<Run> startCue(const std::string& cueId, std::optional<double> at = std::nullopt, std::optional<int> parentRunId = std::nullopt);
  void tick();

  void stopCue(const std::string& cueId, double fadeTime = 0);
  void stopAll(double fadeTime = 0);
  void togglePauseCue(const std::string& cueId);
  void pauseAll();
  void resumeAll();
  bool anyPaused() const;

  bool seek(const std::string& cueId, double t);
  void setLiveLevel(const std::string& cueId, Param param, double value);
  void setLiveVolume(const std::string& cueId, double db) { setLiveLevel(cueId, Param::Volume, db); }

  std::optional<RunStatus> status(const std::string& cueId);
  std::vector<std::shared_ptr<Run>> activeRuns() const;

private:
  struct Deferred { std::string cueId; std::optional<double> at; std::optional<int> parentRunId; };

  void emit(const std::string& kind, const std::string& data = "");
  std::shared_ptr<Run> getRun(const std::string& cueId) const;
  void eraseRun(const std::string& cueId);
  std::shared_ptr<Run> runById(int id) const;
  Cue* cueOf(const Run& run);
  std::optional<std::string> nextAfter(CueList& list, const std::string& cueId);

  bool processRun(const std::shared_ptr<Run>& run, double now);
  bool hasLiveChildren(const Run& group) const;
  void beginAction(const std::shared_ptr<Run>& run, double now);
  void beginMedia(const std::shared_ptr<Run>& run, const Cue& cue, double now);
  bool setupFadeIn(Run& run, const Cue& cue, double elapsed);
  void startFadeOut(Run& run, double now);
  void cancelFadeOut(Run& run);
  void beginFade(Run& run, const Cue& cue, double now);
  void beginGroup(const std::shared_ptr<Run>& run, const Cue& cue, double now);
  void doInstant(const Cue& cue);
  void completeAction(Run& run, double now);
  void releaseFades(Run& fadeRun, double now, bool finished);
  bool maybeRetire(const std::shared_ptr<Run>& run);
  void triggerNext(const Run& run, double at);
  std::vector<std::shared_ptr<Run>> mediaRunsFor(const std::optional<std::string>& targetId);
  double currentValue(Run& run, Param p, double now);
  void applyFade(Run& run, Param p, double elapsed);
  void stopRun(const std::shared_ptr<Run>& run, double fadeTime, bool silent = false);
  void freezeFade(Run& run, Param p, double now);
  void thawFade(Run& run, Param p, double now);
  void pauseRun(Run& run);
  void resumeRun(Run& run);

  MediaBackend& backend_;
  Clock clock_;
  std::function<Show&()> getShow_;
  std::vector<std::shared_ptr<Run>> runs_; // insertion order, one per cue id
  std::map<std::string, std::optional<std::string>> playheads_;
  std::map<int, Listener> listeners_;
  int listenerSeq_ = 0;
  int depth_ = 0;
  std::vector<Deferred> deferred_;
  int runSeq_ = 0;
};

} // namespace cs
