#include "cuestream/engine.hpp"

#include <algorithm>
#include <cmath>
#include <exception>

namespace cs {

namespace {
constexpr int kMaxSyncDepth = 64;

bool isInstant(CueType t) {
  return t == CueType::Start || t == CueType::Stop || t == CueType::Pause || t == CueType::Goto || t == CueType::Memo || t == CueType::Broadcast;
}
int idx(Param p) { return static_cast<int>(p); }
const Param kParams[] = {Param::Volume, Param::Opacity};

bool applies(Param p, CueType t) {
  return p == Param::Volume ? (t == CueType::Audio || t == CueType::Video) : (t == CueType::Video || t == CueType::Image);
}
double valueAt(Param p, const Fade& f, double t) {
  return p == Param::Volume ? fadeValueDb(f.from, f.to, f.curve, t) : f.from + (f.to - f.from) * curveProgress(f.curve, t);
}
double settle(Param p, double v) { return p == Param::Volume ? std::max(v, kSilenceDb) : std::min(1.0, std::max(0.0, v)); }
void setNow(Param p, MediaHandle& h, double v) { if (p == Param::Volume) h.setVolumeNow(v); else h.setOpacityNow(v); }
void ramp(Param p, MediaHandle& h, const std::vector<double>& values, double dur) {
  if (p == Param::Volume) h.rampVolume(values, dur); else h.rampOpacity(values, dur);
}
bool isAncestorOf(const Cue& cue, const std::string& id) { return cue.type == CueType::Group && isDescendant(cue, id); }
} // namespace

Engine::Engine(MediaBackend& backend, Clock clock, std::function<Show&()> getShow)
    : backend_(backend), clock_(std::move(clock)), getShow_(std::move(getShow)) {}

int Engine::on(Listener fn) { listeners_[++listenerSeq_] = std::move(fn); return listenerSeq_; }
void Engine::off(int token) { listeners_.erase(token); }
void Engine::emit(const std::string& kind, const std::string& data) {
  auto copy = listeners_;
  for (auto& [_, fn] : copy) fn(kind, data);
}

std::shared_ptr<Run> Engine::getRun(const std::string& cueId) const {
  for (auto& r : runs_) if (r->cueId == cueId) return r;
  return nullptr;
}
void Engine::eraseRun(const std::string& cueId) {
  runs_.erase(std::remove_if(runs_.begin(), runs_.end(), [&](auto& r) { return r->cueId == cueId; }), runs_.end());
}
std::shared_ptr<Run> Engine::runById(int id) const {
  for (auto& r : runs_) if (r->id == id) return r;
  return nullptr;
}
Cue* Engine::cueOf(const Run& run) {
  auto loc = findCue(getShow_(), run.cueId);
  return loc ? loc->cue : nullptr;
}

// ---------- playhead ----------

std::optional<std::string> Engine::getPlayhead(const std::string& listId) {
  auto it = playheads_.find(listId);
  if (it == playheads_.end() || !it->second) return std::nullopt;
  if (!findCue(getShow_(), *it->second)) return std::nullopt;
  return it->second;
}

void Engine::setPlayhead(const std::string& listId, const std::optional<std::string>& cueId) {
  auto it = playheads_.find(listId);
  if (it != playheads_.end() && it->second == cueId) return;
  playheads_[listId] = cueId;
  emit("playhead");
}

void Engine::initPlayheads() {
  for (auto& list : getShow_().cueLists) {
    auto it = playheads_.find(list.id);
    bool stale = it != playheads_.end() && it->second &&
                 std::none_of(list.cues.begin(), list.cues.end(), [&](const Cue& c) { return c.id == *it->second; });
    if (it == playheads_.end() || stale)
      playheads_[list.id] = list.cues.empty() ? std::nullopt : std::optional<std::string>(list.cues[0].id);
  }
  emit("playhead");
}

std::optional<std::string> Engine::nextAfter(CueList& list, const std::string& cueId) {
  auto& cues = list.cues;
  auto it = std::find_if(cues.begin(), cues.end(), [&](const Cue& c) { return c.id == cueId; });
  if (it == cues.end()) return std::nullopt;
  size_t end = static_cast<size_t>(it - cues.begin());
  while (end + 1 < cues.size() && cues[end].continueMode != ContinueMode::None) ++end;
  if (end + 1 < cues.size()) return cues[end + 1].id;
  if (wrapAtEnd && !cues.empty()) return cues[0].id;
  return std::nullopt;
}

std::optional<std::string> Engine::go(const std::string& listId) {
  auto& show = getShow_();
  auto lit = std::find_if(show.cueLists.begin(), show.cueLists.end(), [&](const CueList& l) { return l.id == listId; });
  if (lit == show.cueLists.end()) return std::nullopt;
  auto cueId = getPlayhead(listId);
  if (!cueId || std::none_of(lit->cues.begin(), lit->cues.end(), [&](const Cue& c) { return c.id == *cueId; })) return std::nullopt;
  playheads_[listId] = nextAfter(*lit, *cueId);
  startCue(*cueId);
  emit("playhead");
  emit("go", *cueId);
  return cueId;
}

// ---------- starting ----------

std::shared_ptr<Run> Engine::startCue(const std::string& cueId, std::optional<double> at, std::optional<int> parentRunId) {
  auto loc = findCue(getShow_(), cueId);
  if (!loc) return nullptr;
  if (depth_ > kMaxSyncDepth) {
    deferred_.push_back({cueId, at, parentRunId});
    emit("runs");
    return nullptr;
  }
  double now = clock_();
  double t0 = at.value_or(now);
  if (auto existing = getRun(cueId)) stopRun(existing, 0, true);
  loc = findCue(getShow_(), cueId);
  if (!loc) return nullptr;
  const Cue& cue = *loc->cue;

  auto run = std::make_shared<Run>();
  run->id = ++runSeq_;
  run->cueId = cueId;
  run->type = cue.type;
  run->t0 = t0;
  run->actionStart = t0 + cue.preWait;
  run->parentRunId = parentRunId;
  run->levels[0] = cue.volume;
  run->levels[1] = cue.opacity;
  run->postWaitAt = run->actionStart + cue.postWait;
  runs_.push_back(run);
  ++depth_;
  try { processRun(run, now); } catch (...) { --depth_; throw; }
  --depth_;
  emit("runs");
  return run;
}

// ---------- main loop ----------

void Engine::tick() {
  double now = clock_();
  if (!deferred_.empty()) {
    auto pending = std::move(deferred_);
    deferred_.clear();
    for (auto& d : pending) startCue(d.cueId, d.at, d.parentRunId);
  }
  bool changed = false;
  for (auto& run : std::vector<std::shared_ptr<Run>>(runs_)) {
    if (getRun(run->cueId) != run) continue;
    if (processRun(run, now)) changed = true;
  }
  // Groups finish when nothing inside them is alive; repeat for nesting.
  bool again = true;
  while (again) {
    again = false;
    for (auto& run : std::vector<std::shared_ptr<Run>>(runs_)) {
      if (run->type != CueType::Group || run->phase != Phase::Action || run->paused || run->actionDone) continue;
      if (getRun(run->cueId) != run) continue;
      if (!hasLiveChildren(*run)) {
        run->actionEnd = std::min(now, run->actionEnd.value_or(now));
        completeAction(*run, now);
        maybeRetire(run);
        again = true;
        changed = true;
      }
    }
  }
  if (changed) emit("runs");
}

bool Engine::hasLiveChildren(const Run& group) const {
  for (auto& r : runs_) if (r->parentRunId && *r->parentRunId == group.id) return true;
  return false;
}

bool Engine::processRun(const std::shared_ptr<Run>& run, double now) {
  if (run->paused || run->phase == Phase::Loading) return false;
  bool changed = false;
  if (run->phase == Phase::PreWait && now >= run->actionStart) {
    beginAction(run, now);
    changed = true;
    if (getRun(run->cueId) != run) return true;
  }
  if (run->phase != Phase::Action) return changed;
  Cue* cuePtr = cueOf(*run);
  if (!cuePtr) { stopRun(run, 0, true); return true; }
  ContinueMode mode = cuePtr->continueMode;

  if (!run->continued && mode == ContinueMode::AutoContinue && now >= run->postWaitAt) {
    run->continued = true;
    triggerNext(*run, run->postWaitAt);
    changed = true;
  }
  if (!run->actionDone && run->type != CueType::Group && run->actionEnd && now >= *run->actionEnd) {
    completeAction(*run, now);
    changed = true;
  }
  if (run->fadeOutLen > 0 && !run->fadeOutStarted && !run->actionDone && run->actionEnd && now >= *run->actionEnd - run->fadeOutLen)
    startFadeOut(*run, now);
  if (isMedia(run->type))
    for (auto p : kParams) if (run->fades[idx(p)]) currentValue(*run, p, now);
  if (maybeRetire(run)) changed = true;
  return changed;
}

void Engine::beginAction(const std::shared_ptr<Run>& run, double now) {
  Cue* cp = cueOf(*run);
  if (!cp) return;
  Cue cue = *cp; // a copy: callbacks below may change the show
  run->phase = Phase::Action;
  if (!cue.armed) { run->actionEnd = run->actionStart; return; }
  if (isMedia(cue.type)) { beginMedia(run, cue, now); return; }
  switch (cue.type) {
    case CueType::Wait: run->actionEnd = run->actionStart + std::max(0.0, cue.duration); return;
    case CueType::Fade: beginFade(*run, cue, now); return;
    case CueType::Group: beginGroup(run, cue, now); return;
    default:
      if (isInstant(cue.type)) {
        run->actionEnd = run->actionStart;
        doInstant(cue);
      }
  }
}

void Engine::beginMedia(const std::shared_ptr<Run>& run, const Cue& cue, double now) {
  auto fileDur = backend_.getDuration(cue);
  if (!fileDur) {
    run->phase = Phase::Loading;
    std::weak_ptr<Run> weak = run;
    backend_.ensureLoaded(cue, [this, weak, cue](std::optional<std::string> err) {
      auto r = weak.lock();
      if (!r || getRun(r->cueId) != r) return;
      double t = clock_();
      if (err) {
        r->error = *err;
        r->phase = Phase::Action;
        r->actionEnd = t;
        emit("error", r->cueId + ": " + *err);
        processRun(r, t);
        emit("runs");
        return;
      }
      double shift = std::max(0.0, t - r->actionStart);
      r->actionStart += shift;
      r->postWaitAt += shift;
      r->phase = Phase::Action;
      Cue* fresh = cueOf(*r);
      beginMedia(r, fresh ? *fresh : cue, t);
      if (r->paused) { if (r->handle) r->handle->pause(r->levels[0]); }
      else processRun(r, t);
      emit("runs");
    });
    return;
  }
  double total;
  std::optional<Segment> seg;
  double loops = 1;
  if (cue.type == CueType::Image) {
    total = cue.duration > 0 ? cue.duration : kInfinity;
  } else {
    seg = mediaSegment(cue, *fileDur);
    loops = cue.loops == 0 ? kInfinity : std::max(1.0, std::round(cue.loops ? cue.loops : 1));
    total = seg->length * loops;
  }
  run->actionEnd = run->actionStart + total;
  run->levels[0] = cue.volume;
  run->levels[1] = cue.opacity;
  run->fadeInTotal = total;
  // The cue's own fade-out runs over the last cue.fadeOut seconds (not for endless loops).
  run->fadeOutLen = cue.type == CueType::Audio && std::isfinite(total) ? std::min(std::max(0.0, cue.fadeOut), total) : 0;
  run->fadeOutCurve = cue.fadeOutCurve.empty() ? "scurve" : cue.fadeOutCurve;
  run->fadeOutStarted = false;
  double offset = std::max(0.0, now - run->actionStart);
  setupFadeIn(*run, cue, offset);
  if (offset < total) {
    double startDb = run->fades[0] ? currentValue(*run, Param::Volume, now) : run->levels[0];
    PlayOptions o;
    o.offset = offset; o.volumeDb = startDb; o.opacity = run->levels[1]; o.segment = seg; o.loops = loops; o.total = total; o.runId = run->id;
    run->handle = backend_.play(cue, o);
    if (run->fades[0]) applyFade(*run, Param::Volume, offset);
  }
}

bool Engine::setupFadeIn(Run& run, const Cue& cue, double elapsed) {
  double len = cue.type == CueType::Audio ? std::min(std::max(0.0, cue.fadeIn), run.fadeInTotal) : 0;
  if (!(len > 0) || elapsed >= len) {
    if (run.fades[0] && run.fades[0]->fadeIn) run.fades[0].reset();
    return false;
  }
  Fade f;
  f.ownerRunId = run.id; f.fadeIn = true; f.from = kSilenceDb; f.to = run.levels[0];
  f.start = run.actionStart; f.duration = len; f.curve = cue.fadeInCurve.empty() ? "scurve" : cue.fadeInCurve;
  run.fades[0] = f;
  return true;
}

void Engine::startFadeOut(Run& run, double now) {
  auto& cur = run.fades[0];
  if (cur && !cur->fadeIn) return;
  run.fadeOutStarted = true;
  double from = currentValue(run, Param::Volume, now);
  run.levelBeforeFadeOut = run.levels[0];
  double start = *run.actionEnd - run.fadeOutLen;
  Fade f;
  f.ownerRunId = run.id; f.fadeOut = true; f.from = from; f.to = kSilenceDb; f.start = start; f.duration = run.fadeOutLen; f.curve = run.fadeOutCurve;
  run.fades[0] = f;
  applyFade(run, Param::Volume, std::max(0.0, now - start));
}

void Engine::cancelFadeOut(Run& run) {
  if (!run.fadeOutStarted) return;
  run.fadeOutStarted = false;
  if (run.fades[0] && run.fades[0]->fadeOut) run.fades[0].reset();
  if (run.levelBeforeFadeOut) run.levels[0] = *run.levelBeforeFadeOut;
}

void Engine::beginFade(Run& run, const Cue& cue, double now) {
  double dur = std::max(0.0, cue.duration);
  run.actionEnd = run.actionStart + dur;
  double elapsed = std::max(0.0, now - run.actionStart);
  run.fadeTargets.clear();
  std::vector<std::pair<Param, double>> goals;
  if (cue.fadeVolume) goals.push_back({Param::Volume, cue.volume});
  if (cue.fadeOpacity) goals.push_back({Param::Opacity, cue.opacity});
  for (auto& target : mediaRunsFor(cue.target)) {
    bool used = false;
    for (auto& [param, to] : goals) {
      if (!applies(param, target->type)) continue;
      double from = currentValue(*target, param, now);
      Fade f;
      f.ownerRunId = run.id; f.from = from; f.to = to; f.start = run.actionStart; f.duration = dur; f.curve = cue.curve;
      target->fades[idx(param)] = f;
      applyFade(*target, param, elapsed);
      used = true;
    }
    if (used) run.fadeTargets.push_back(target->cueId);
  }
}

void Engine::beginGroup(const std::shared_ptr<Run>& run, const Cue& cue, double now) {
  run->actionEnd.reset();
  if (cue.children.empty()) { run->actionEnd = run->actionStart; completeAction(*run, now); return; }
  if (cue.mode == "sequence") startCue(cue.children[0].id, run->actionStart, run->id);
  else for (auto& k : cue.children) startCue(k.id, run->actionStart, run->id);
}

void Engine::doInstant(const Cue& cue) {
  if (cue.type == CueType::Broadcast) {
    // Handled by the studio (scenes, streams, recording). Errors there never stop the show.
    if (onBroadcast) { try { onBroadcast(cue); } catch (const std::exception& e) { emit("error", cue.id + ": " + e.what()); } catch (...) {} }
    return;
  }
  auto& show = getShow_();
  if (!cue.target || !findCue(show, *cue.target)) return;
  const std::string target = *cue.target;
  switch (cue.type) {
    case CueType::Start: startCue(target); break;
    case CueType::Stop: stopCue(target, cue.fadeTime); break;
    case CueType::Pause: togglePauseCue(target); break;
    case CueType::Goto: {
      auto loc = findCue(show, target);
      auto& list = *loc->list;
      auto top = std::find_if(list.cues.begin(), list.cues.end(), [&](const Cue& c) { return c.id == target || isAncestorOf(c, target); });
      setPlayhead(list.id, top != list.cues.end() ? top->id : target);
      break;
    }
    default: break;
  }
}

void Engine::completeAction(Run& run, double now) {
  if (run.actionDone) return;
  run.actionDone = true;
  Cue* cp = cueOf(run);
  std::optional<Cue> cue = cp ? std::optional<Cue>(*cp) : std::nullopt;
  if (isMedia(run.type) && run.handle) {
    run.handle->stop(0, true);
    run.handle.reset();
  }
  if (run.type == CueType::Fade && cue) {
    releaseFades(run, now, true);
    if (cue->stopTargetWhenDone && cue->target) stopCue(*cue->target, 0);
  }
  if (cue && !run.followed && cue->continueMode == ContinueMode::AutoFollow) {
    run.followed = true;
    triggerNext(run, run.actionEnd.value_or(now));
  }
}

void Engine::releaseFades(Run& fadeRun, double now, bool finished) {
  for (auto& tid : fadeRun.fadeTargets) {
    auto t = getRun(tid);
    if (!t) continue;
    for (auto p : kParams) {
      auto& f = t->fades[idx(p)];
      if (!f || f->ownerRunId != fadeRun.id) continue;
      t->levels[idx(p)] = finished ? f->to : currentValue(*t, p, now);
      t->fades[idx(p)].reset();
      if (t->handle) setNow(p, *t->handle, settle(p, t->levels[idx(p)]));
    }
  }
}

bool Engine::maybeRetire(const std::shared_ptr<Run>& run) {
  if (!run->actionDone || getRun(run->cueId) != run) return false;
  Cue* cue = cueOf(*run);
  if (cue && cue->continueMode == ContinueMode::AutoContinue && !run->continued) return false;
  eraseRun(run->cueId);
  return true;
}

void Engine::triggerNext(const Run& run, double at) {
  auto loc = findCue(getShow_(), run.cueId);
  if (!loc) return;
  // Children of a parallel group don't chain; the group started them all.
  if (run.parentRunId) {
    if (auto parent = runById(*run.parentRunId)) {
      Cue* pcue = cueOf(*parent);
      if (pcue && pcue->mode != "sequence") return;
    }
  }
  if (loc->index + 1 >= loc->siblings->size()) return;
  std::string next = (*loc->siblings)[loc->index + 1].id;
  startCue(next, at, run.parentRunId);
}

// ---------- levels / fades ----------

std::vector<std::shared_ptr<Run>> Engine::mediaRunsFor(const std::optional<std::string>& targetId) {
  std::vector<std::shared_ptr<Run>> out;
  if (!targetId) return out;
  auto loc = findCue(getShow_(), *targetId);
  if (!loc) return out;
  auto push = [&](const std::string& id) {
    auto r = getRun(id);
    if (r && isMedia(r->type) && !r->actionDone) out.push_back(r);
  };
  if (loc->cue->type == CueType::Group) {
    walkCues(loc->cue->children, [&](Cue& c, int, Cue*) { if (isMedia(c.type)) push(c.id); return true; });
  } else {
    push(*targetId);
  }
  return out;
}

double Engine::currentValue(Run& run, Param p, double now) {
  auto& f = run.fades[idx(p)];
  if (!f) return run.levels[idx(p)];
  if (f->paused) return f->pausedValue;
  double t = f->duration > 0 ? (now - f->start) / f->duration : 1;
  if (t >= 1) {
    double to = f->to;
    run.levels[idx(p)] = to;
    f.reset();
    return to;
  }
  return valueAt(p, *f, std::max(0.0, t));
}

void Engine::applyFade(Run& run, Param p, double elapsed) {
  auto& f = run.fades[idx(p)];
  if (!run.handle || !f) return;
  double remaining = f->duration - elapsed;
  if (remaining <= 0.005) { setNow(p, *run.handle, settle(p, f->to)); return; }
  int steps = std::max(2, std::min(512, static_cast<int>(std::ceil(remaining * 60))));
  std::vector<double> values;
  values.reserve(static_cast<size_t>(steps) + 1);
  for (int i = 0; i <= steps; ++i) {
    double t = (elapsed + (remaining * i) / steps) / f->duration;
    values.push_back(settle(p, valueAt(p, *f, t)));
  }
  ramp(p, *run.handle, values, remaining);
}

void Engine::setLiveLevel(const std::string& cueId, Param p, double value) {
  auto r = getRun(cueId);
  if (!r || !isMedia(r->type) || !applies(p, r->type)) return;
  auto& f = r->fades[idx(p)];
  if (f && f->fadeOut && !f->paused) {
    // During the cue's own fade-out the new level scales the rest of the fade.
    r->levelBeforeFadeOut = value;
    double now = clock_();
    double t = f->duration > 0 ? std::min(1.0, std::max(0.0, (now - f->start) / f->duration)) : 1;
    f->from = value;
    f->start = now - t * f->duration;
    applyFade(*r, p, now - f->start);
    return;
  }
  if (f && f->fadeIn && !f->paused) {
    // Changing the volume during a fade-in changes where the fade ends up.
    r->levels[idx(p)] = value;
    double from = currentValue(*r, p, clock_());
    if (!f) { r->levels[idx(p)] = value; if (r->handle) setNow(p, *r->handle, settle(p, value)); return; }
    f->from = from;
    double now = clock_();
    double left = f->start + f->duration - now;
    f->start = now;
    f->duration = std::max(0.01, left);
    f->to = value;
    applyFade(*r, p, 0);
    return;
  }
  if (f) f.reset(); // a level set by hand wins over a fade cue that is moving it
  r->levels[idx(p)] = value;
  if (r->handle) setNow(p, *r->handle, settle(p, value));
}

bool Engine::seek(const std::string& cueId, double t) {
  auto run = getRun(cueId);
  if (!run || run->phase != Phase::Action || run->actionDone || !run->actionEnd) return false;
  if (!isMedia(run->type) && run->type != CueType::Wait) return false;
  double dur = *run->actionEnd - run->actionStart;
  double target = std::max(0.0, std::isfinite(dur) ? std::min(t, std::max(0.0, dur - 0.01)) : t);
  double now = run->paused ? run->pausedAt : clock_();
  double delta = (now - target) - run->actionStart;
  run->t0 += delta;
  run->actionStart += delta;
  *run->actionEnd += delta;
  if (!run->continued) run->postWaitAt += delta;
  if (run->handle) run->handle->seek(target);
  Cue* cp = cueOf(*run);
  if (run->type == CueType::Audio) cancelFadeOut(*run);
  bool owned = !run->fades[0] || run->fades[0]->fadeIn;
  if (run->type == CueType::Audio && cp && owned) {
    Cue cue = *cp;
    if (setupFadeIn(*run, cue, target)) {
      if (run->paused) {
        auto& f = run->fades[0];
        double v = currentValue(*run, Param::Volume, run->actionStart + target);
        f->paused = true;
        f->pausedAt = now;
        f->pausedValue = v;
        if (run->handle) run->handle->setVolumeNow(v);
      } else {
        applyFade(*run, Param::Volume, target);
      }
    } else if (run->handle) {
      run->handle->setVolumeNow(run->levels[0]);
    }
  }
  emit("runs");
  return true;
}

// ---------- stop / pause ----------

void Engine::stopCue(const std::string& cueId, double fadeTime) {
  if (auto run = getRun(cueId)) stopRun(run, fadeTime);
  // Stopping a group that isn't itself running still stops anything inside it.
  auto loc = findCue(getShow_(), cueId);
  if (loc && loc->cue->type == CueType::Group) {
    std::vector<std::string> ids;
    walkCues(loc->cue->children, [&](Cue& c, int, Cue*) { ids.push_back(c.id); return true; });
    for (auto& id : ids) if (auto r = getRun(id)) stopRun(r, fadeTime, true);
  }
  emit("runs");
}

void Engine::stopRun(const std::shared_ptr<Run>& run, double fadeTime, bool silent) {
  if (getRun(run->cueId) != run) return;
  eraseRun(run->cueId);
  double now = clock_();
  if (run->handle) { auto h = run->handle; run->handle.reset(); h->stop(fadeTime); }
  if (run->type == CueType::Fade) releaseFades(*run, now, false);
  for (auto& r : std::vector<std::shared_ptr<Run>>(runs_))
    if (r->parentRunId && *r->parentRunId == run->id) stopRun(r, fadeTime, true);
  if (!silent) emit("runs");
}

void Engine::stopAll(double fadeTime) {
  deferred_.clear();
  for (auto& r : std::vector<std::shared_ptr<Run>>(runs_)) stopRun(r, fadeTime, true);
  emit("runs");
}

void Engine::togglePauseCue(const std::string& cueId) {
  auto run = getRun(cueId);
  if (!run) return;
  if (run->paused) resumeRun(*run); else pauseRun(*run);
  emit("runs");
}

void Engine::freezeFade(Run& run, Param p, double now) {
  auto& f = run.fades[idx(p)];
  if (!f || f->paused) return;
  double v = currentValue(run, p, now);
  if (!run.fades[idx(p)]) return; // finished
  f->paused = true; f->pausedValue = v; f->pausedAt = now;
  if (run.handle) setNow(p, *run.handle, settle(p, v));
}

void Engine::thawFade(Run& run, Param p, double now) {
  auto& f = run.fades[idx(p)];
  if (!f || !f->paused) return;
  f->start += now - f->pausedAt;
  f->paused = false;
  applyFade(run, p, now - f->start);
}

void Engine::pauseRun(Run& run) {
  if (run.paused) return;
  double now = clock_();
  run.paused = true;
  run.pausedAt = now;
  if (isMedia(run.type)) {
    for (auto p : kParams) freezeFade(run, p, now);
    if (run.handle) run.handle->pause(currentValue(run, Param::Volume, now));
  }
  if (run.type == CueType::Fade)
    for (auto& tid : run.fadeTargets)
      if (auto t = getRun(tid))
        for (auto p : kParams) if (t->fades[idx(p)] && t->fades[idx(p)]->ownerRunId == run.id) freezeFade(*t, p, now);
  for (auto& r : std::vector<std::shared_ptr<Run>>(runs_)) if (r->parentRunId && *r->parentRunId == run.id) pauseRun(*r);
}

void Engine::resumeRun(Run& run) {
  if (!run.paused) return;
  double now = clock_();
  double delta = now - run.pausedAt;
  run.paused = false;
  run.t0 += delta;
  run.actionStart += delta;
  run.postWaitAt += delta;
  if (run.actionEnd) *run.actionEnd += delta;
  if (isMedia(run.type)) {
    if (run.handle) run.handle->resume();
    for (auto p : kParams) thawFade(run, p, now);
  }
  if (run.type == CueType::Fade)
    for (auto& tid : run.fadeTargets) {
      auto t = getRun(tid);
      if (!t || t->paused) continue;
      for (auto p : kParams) if (t->fades[idx(p)] && t->fades[idx(p)]->ownerRunId == run.id) thawFade(*t, p, now);
    }
  for (auto& r : std::vector<std::shared_ptr<Run>>(runs_)) if (r->parentRunId && *r->parentRunId == run.id) resumeRun(*r);
}

void Engine::pauseAll() {
  for (auto& r : std::vector<std::shared_ptr<Run>>(runs_)) if (!r->parentRunId) pauseRun(*r);
  emit("runs");
}
void Engine::resumeAll() {
  for (auto& r : std::vector<std::shared_ptr<Run>>(runs_)) if (!r->parentRunId) resumeRun(*r);
  emit("runs");
}
bool Engine::anyPaused() const {
  return std::any_of(runs_.begin(), runs_.end(), [](auto& r) { return r->paused; });
}

// ---------- status ----------

std::optional<RunStatus> Engine::status(const std::string& cueId) {
  auto run = getRun(cueId);
  if (!run) return std::nullopt;
  double now = run->paused ? run->pausedAt : clock_();
  RunStatus out;
  out.phase = run->phase;
  out.paused = run->paused;
  out.error = run->error;
  if (applies(Param::Volume, run->type)) out.levelDb = currentValue(*run, Param::Volume, now);
  if (applies(Param::Opacity, run->type)) out.opacity = currentValue(*run, Param::Opacity, now);
  if (run->phase == Phase::PreWait || run->phase == Phase::Loading) {
    out.preWaitElapsed = std::max(0.0, now - run->t0);
    return out;
  }
  out.elapsed = std::max(0.0, now - run->actionStart);
  if (run->actionEnd) {
    double d = *run->actionEnd - run->actionStart;
    out.duration = d;
    out.remaining = std::max(0.0, *run->actionEnd - now);
    if (std::isfinite(d)) out.progress = d > 0 ? std::min(1.0, out.elapsed / d) : 1.0;
  }
  if (run->actionDone) out.postWaitPending = true;
  return out;
}

std::vector<std::shared_ptr<Run>> Engine::activeRuns() const {
  auto out = runs_;
  std::stable_sort(out.begin(), out.end(), [](auto& a, auto& b) { return a->t0 < b->t0 || (a->t0 == b->t0 && a->id < b->id); });
  return out;
}

} // namespace cs
