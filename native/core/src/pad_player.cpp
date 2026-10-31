#include "cuestream/pad_player.hpp"

#include <algorithm>
#include <cmath>

namespace cs {

PadPlayer::PadPlayer(MediaBackend& audio, Clock clock, std::function<SoundPad&()> getSoundPad, std::function<void(const VideoEvent&)> onVideo)
    : audio_(audio), clock_(std::move(clock)), getSoundPad_(std::move(getSoundPad)), onVideo_(std::move(onVideo)) {}

int PadPlayer::on(std::function<void()> fn) { listeners_[++listenerSeq_] = std::move(fn); return listenerSeq_; }
void PadPlayer::emit() { auto copy = listeners_; for (auto& [_, fn] : copy) fn(); }

Pad* PadPlayer::pad(const std::string& padId) {
  for (auto* p : allPads(getSoundPad_())) if (p->id == padId) return p;
  return nullptr;
}

std::vector<PadVoice*> PadPlayer::voicesFor(const std::string& padId) {
  std::vector<PadVoice*> out;
  for (auto& [_, v] : voices_) if (v.padId == padId) out.push_back(&v);
  return out;
}

bool PadPlayer::isPlaying(const std::string& padId) const {
  if (pending_.count(padId)) return true;
  return std::any_of(voices_.begin(), voices_.end(), [&](auto& kv) { return kv.second.padId == padId; });
}

bool PadPlayer::isPaused(const std::string& padId) const {
  bool any = false;
  for (auto& [_, v] : voices_) if (v.padId == padId) { any = true; if (!v.paused) return false; }
  return any;
}

Cue PadPlayer::cueFor(const Pad& pad) const {
  Cue c;
  c.type = CueType::Audio;
  c.file = pad.file;
  c.fx = pad.fx;
  c.output = pad.output;
  return c;
}

bool PadPlayer::press(const std::string& padId) {
  Pad* p = pad(padId);
  if (!p || p->file.empty()) return false;
  Pad padCopy = *p;
  bool active = !voicesFor(padId).empty();
  bool loading = pending_.count(padId) > 0;
  if (padCopy.mode == "toggle") {
    if (active || loading) stopPad(padId); else start(padCopy);
  } else if (padCopy.mode == "hold") {
    if (!active) start(padCopy);
  } else if (active || loading) {
    // Pressed again while playing (or still loading): stop, by default.
    if (padCopy.retrigger == "stop" || !active) stopPad(padId);
    else if (padCopy.retrigger == "overlap") start(padCopy);
    else { stopPad(padId, 0.01); start(padCopy); }
  } else {
    start(padCopy);
  }
  emit();
  return true;
}

void PadPlayer::release(const std::string& padId) {
  Pad* p = pad(padId);
  if (p && p->mode == "hold" && isPlaying(padId)) { stopPad(padId); emit(); }
}

void PadPlayer::start(const Pad& pad) {
  Cue cue = cueFor(pad);
  auto dur = audio_.getDuration(cue);
  if (!dur) {
    pending_.insert(pad.id);
    std::string id = pad.id;
    audio_.ensureLoaded(cue, [this, id, cue](std::optional<std::string> err) {
      if (!pending_.erase(id)) return; // stopped while loading
      if (!err) {
        Pad* fresh = this->pad(id);
        if (fresh && audio_.getDuration(cue)) start(Pad(*fresh));
      }
      emit();
    });
    return;
  }
  bool video = audio_.isVideo(cue);
  for (auto& [vid, v] : std::map<int, PadVoice>(voices_)) {
    if (v.padId == pad.id) continue;
    Pad* other = this->pad(v.padId);
    // Same choke group, or another clip on the program feed: only one picture is live at a time.
    if ((pad.group > 0 && other && other->group == pad.group) || (video && v.video))
      stopVoice(vid, other ? std::optional<double>(other->fadeOut) : std::nullopt);
  }
  bool looping = pad.mode == "loop" || pad.mode == "hold";
  double s = std::min(std::max(0.0, pad.startTime), *dur);
  double e = pad.endTime > s ? std::min(pad.endTime, *dur) : *dur;
  Segment seg{s, e, std::max(0.01, e - s)};
  double fadeIn = std::max(0.0, pad.fadeIn);
  PlayOptions o;
  o.offset = 0;
  o.volumeDb = fadeIn > 0 ? kSilenceDb : pad.volume;
  o.segment = seg;
  o.loops = looping ? kInfinity : 1;
  auto voice = audio_.play(cue, o);
  if (!voice) return;
  if (fadeIn > 0) {
    int steps = std::max(2, static_cast<int>(std::ceil(fadeIn * 60)));
    std::vector<double> values;
    for (int i = 0; i <= steps; ++i) values.push_back(fadeValueDb(kSilenceDb, pad.volume, pad.fadeInCurve.empty() ? "scurve" : pad.fadeInCurve, static_cast<double>(i) / steps));
    voice->rampVolume(values, fadeIn);
  }
  int id = ++seq_;
  PadVoice pv;
  pv.id = id; pv.padId = pad.id; pv.voice = voice; pv.video = video;
  pv.start = clock_(); pv.duration = looping ? kInfinity : seg.length; pv.segLength = seg.length;
  voices_[id] = pv;
  if (video && onVideo_) onVideo_(VideoEvent{VideoEvent::Start, id, pad.id, voice->videoSource(), fadeIn, 0});
}

bool PadPlayer::play(const std::string& padId) {
  Pad* p = pad(padId);
  if (!p || p->file.empty()) return false;
  auto vs = voicesFor(padId);
  if (std::any_of(vs.begin(), vs.end(), [](PadVoice* v) { return v->paused; })) resume(padId);
  else if (vs.empty() && !pending_.count(padId)) start(Pad(*p));
  emit();
  return true;
}

bool PadPlayer::pause(const std::string& padId) {
  double now = clock_();
  Pad* p = pad(padId);
  bool any = false;
  for (auto* v : voicesFor(padId)) {
    if (v->paused) continue;
    v->paused = true;
    v->pausedAt = now;
    v->voice->pause(p ? p->volume : 0);
    any = true;
  }
  if (any) emit();
  return any;
}

void PadPlayer::resume(const std::string& padId) {
  double now = clock_();
  for (auto* v : voicesFor(padId)) {
    if (!v->paused) continue;
    v->start += now - v->pausedAt;
    v->paused = false;
    v->voice->resume();
  }
  emit();
}

void PadPlayer::setLoop(const std::string& padId, bool on) {
  double now = clock_();
  for (auto* v : voicesFor(padId)) {
    double len = v->segLength;
    if (!(len > 0)) continue;
    double pos = (v->paused ? v->pausedAt : now) - v->start;
    double within = std::fmod(pos, len);
    v->voice->setLoops(on ? kInfinity : 1);
    if (on) {
      v->duration = kInfinity;
      v->voice->seek(pos);
    } else {
      v->start = (v->paused ? v->pausedAt : now) - within;
      v->duration = len;
      v->voice->seek(within);
    }
  }
  emit();
}

void PadPlayer::stopVoice(int voiceId, std::optional<double> fade) {
  auto it = voices_.find(voiceId);
  if (it == voices_.end()) return;
  PadVoice v = it->second;
  voices_.erase(it);
  double f = std::max(0.0, fade.value_or(0.05));
  v.voice->stop(f);
  if (v.video && onVideo_) onVideo_(VideoEvent{VideoEvent::Stop, v.id, v.padId, nullptr, 0, f});
}

void PadPlayer::stopPad(const std::string& padId, std::optional<double> fade) {
  pending_.erase(padId);
  Pad* p = pad(padId);
  std::optional<double> f = fade ? fade : (p ? std::optional<double>(p->fadeOut) : std::optional<double>(0.05));
  std::vector<int> ids;
  for (auto& [id, v] : voices_) if (v.padId == padId) ids.push_back(id);
  for (int id : ids) stopVoice(id, f);
}

void PadPlayer::stopAll(std::optional<double> fade) {
  bool any = !voices_.empty() || !pending_.empty();
  pending_.clear();
  std::vector<std::pair<int, std::string>> all;
  for (auto& [id, v] : voices_) all.push_back({id, v.padId});
  for (auto& [id, padId] : all) {
    Pad* p = pad(padId);
    stopVoice(id, fade ? fade : (p ? std::optional<double>(p->fadeOut) : std::optional<double>(0.05)));
  }
  if (any) emit();
}

void PadPlayer::setPadVolume(const std::string& padId, double db) { for (auto* v : voicesFor(padId)) v->voice->setVolumeNow(db); }
void PadPlayer::setPadFx(const std::string& padId, const Fx& fx) { for (auto* v : voicesFor(padId)) v->voice->setFx(fx); }

bool PadPlayer::tick() {
  double now = clock_();
  std::vector<int> done;
  for (auto& [id, v] : voices_) if (!v.paused && now >= v.start + v.duration) done.push_back(id);
  for (int id : done) stopVoice(id, 0);
  if (!done.empty()) emit();
  return !done.empty();
}

std::map<std::string, PadStatus> PadPlayer::status() {
  double now = clock_();
  std::map<std::string, PadStatus> out;
  for (auto& [_, v] : voices_) {
    auto prev = out.find(v.padId);
    if (prev != out.end() && prev->second.start > v.start) continue;
    PadStatus s;
    s.start = v.start;
    s.elapsed = std::max(0.0, (v.paused ? v.pausedAt : now) - v.start);
    s.duration = v.duration;
    s.remaining = std::isinf(v.duration) ? kInfinity : std::max(0.0, v.duration - s.elapsed);
    if (!std::isinf(v.duration)) s.progress = std::min(1.0, s.elapsed / v.duration);
    s.count = static_cast<int>(voicesFor(v.padId).size());
    s.paused = v.paused;
    out[v.padId] = s;
  }
  for (auto& id : pending_)
    if (!out.count(id)) { PadStatus s; s.loading = true; s.start = now; s.progress = 0; out[id] = s; }
  return out;
}

// ---------- program takes ----------

void ProgramTakes::handle(const VideoEvent& e) {
  if (e.kind == VideoEvent::Start) {
    takes_.push_back(Take{e.voiceId, e.padId, e.source, now_(), std::max(0.0, e.fadeIn), std::nullopt, 0});
    return;
  }
  auto it = std::find_if(takes_.begin(), takes_.end(), [&](const Take& t) { return t.id == e.voiceId; });
  if (it == takes_.end()) return;
  if (!(e.fade > 0.02)) takes_.erase(it);
  else { it->stopAt = now_(); it->fadeOut = e.fade; }
}

double ProgramTakes::alpha(const Take& t, double now) const {
  double a = t.fadeIn > 0 ? std::min(1.0, (now - t.t0) / t.fadeIn) : 1.0;
  if (t.stopAt) a = std::min(a, std::max(0.0, 1 - (now - *t.stopAt) / t.fadeOut));
  return a;
}

std::vector<ProgramTakes::Frame> ProgramTakes::frames() {
  double now = now_();
  std::vector<Frame> out;
  for (auto it = takes_.begin(); it != takes_.end();) {
    double a = alpha(*it, now);
    if (it->stopAt && a <= 0) { it = takes_.erase(it); continue; }
    if (a > 0) out.push_back(Frame{it->source, a});
    ++it;
  }
  return out;
}

} // namespace cs
