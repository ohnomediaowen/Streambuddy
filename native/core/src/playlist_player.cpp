#include "cuestream/playlist_player.hpp"

#include <algorithm>
#include <cmath>
#include <random>

namespace cs {

namespace {
constexpr double kRestartWindow = 3; // "previous" within this many seconds of a track's start goes to the track before
}

PlaylistPlayer::PlaylistPlayer(MediaBackend& audio, Clock clock, std::function<Playlists&()> getData, std::function<double()> random)
    : audio_(audio), clock_(std::move(clock)), getData_(std::move(getData)), random_(std::move(random)) {
  if (!random_) {
    auto rng = std::make_shared<std::mt19937>(std::random_device{}());
    random_ = [rng]() { return std::uniform_real_distribution<double>(0, 1)(*rng); };
  }
}

int PlaylistPlayer::on(std::function<void()> fn) { listeners_[++listenerSeq_] = std::move(fn); return listenerSeq_; }
void PlaylistPlayer::emit() { auto copy = listeners_; for (auto& [_, fn] : copy) fn(); }

PlaylistPlayer::Voice* PlaylistPlayer::curVoice() {
  if (!cur_) return nullptr;
  for (auto& v : voices_) if (v.id == cur_) return &v;
  return nullptr;
}
bool PlaylistPlayer::paused() const {
  for (auto& v : voices_) if (v.id == cur_) return v.paused;
  return false;
}

Playlist* PlaylistPlayer::list(const std::optional<std::string>& listId) {
  auto& d = data();
  std::string want = listId.value_or(d.currentId);
  for (auto& l : d.lists) if (l.id == want) return &l;
  return d.lists.empty() ? nullptr : &d.lists[0];
}

std::optional<PlaylistPlayer::Found> PlaylistPlayer::findTrack(const std::optional<std::string>& trackId) {
  if (!trackId) return std::nullopt;
  for (auto& l : data().lists)
    for (auto& t : l.tracks) if (t.id == *trackId) return Found{&l, &t};
  return std::nullopt;
}

Cue PlaylistPlayer::cueFor(const PlaylistTrack& t) const {
  Cue c;
  c.type = CueType::Audio;
  c.file = t.file;
  return c;
}

std::vector<PlaylistTrack*> PlaylistPlayer::playable(Playlist* l) {
  std::vector<PlaylistTrack*> out;
  if (!l) return out;
  for (auto& t : l->tracks) if (!t.file.empty() && !audio_.fileError(cueFor(t))) out.push_back(&t);
  return out;
}

// ---------- choosing the next track ----------

std::optional<std::string> PlaylistPlayer::nextAfter(const std::optional<std::string>& listId, const std::optional<std::string>& trackId, bool commit) {
  Playlist* l = list(listId);
  auto tracks = playable(l);
  if (tracks.empty()) return std::nullopt;
  auto has = [&](const std::string& id) { return std::any_of(tracks.begin(), tracks.end(), [&](auto* t) { return t->id == id; }); };
  if (queued_ && has(*queued_)) {
    auto q = queued_;
    if (commit) queued_.reset();
    return q;
  }
  auto& d = data();
  if (d.shuffle) {
    if (plannedNext_ && plannedNext_->first == l->id && (!trackId || plannedNext_->second != *trackId) && has(plannedNext_->second)) {
      auto p = plannedNext_->second;
      if (commit) plannedNext_.reset();
      return p;
    }
    auto& played = played_[l->id];
    std::vector<PlaylistTrack*> pool;
    for (auto* t : tracks) if ((!trackId || t->id != *trackId) && !played.count(t->id)) pool.push_back(t);
    if (pool.empty()) {
      if (!d.loop) return std::nullopt;
      played.clear();
      for (auto* t : tracks) if (!trackId || t->id != *trackId) pool.push_back(t);
      if (pool.empty()) pool = tracks;
    }
    size_t i = std::min(pool.size() - 1, static_cast<size_t>(std::floor(random_() * static_cast<double>(pool.size()))));
    std::string pick = pool[i]->id;
    if (!commit) plannedNext_ = std::make_pair(l->id, pick);
    return pick;
  }
  long i = -1;
  for (size_t k = 0; k < tracks.size(); ++k) if (trackId && tracks[k]->id == *trackId) { i = static_cast<long>(k); break; }
  if (i < 0) {
    // The track that was playing has been removed from the list: carry on from where it was.
    Voice* c = curVoice();
    long at = c && trackId && c->trackId == *trackId ? c->index : -1;
    i = std::min(at, static_cast<long>(tracks.size())) - 1;
  }
  if (i + 1 < static_cast<long>(tracks.size())) return tracks[static_cast<size_t>(i + 1)]->id;
  return d.loop ? std::optional<std::string>(tracks[0]->id) : std::nullopt;
}

std::optional<std::string> PlaylistPlayer::previousBefore(const std::optional<std::string>& listId, const std::optional<std::string>& trackId) {
  auto tracks = playable(list(listId));
  if (tracks.empty()) return std::nullopt;
  for (size_t k = 0; k < tracks.size(); ++k)
    if (trackId && tracks[k]->id == *trackId && k > 0) return tracks[k - 1]->id;
  return data().loop ? tracks.back()->id : tracks[0]->id;
}

// ---------- starting and stopping ----------

bool PlaylistPlayer::start(const std::string& trackId, double fadeIn) {
  auto found = findTrack(trackId);
  if (!found || found->track->file.empty()) return false;
  Cue cue = cueFor(*found->track);
  auto dur = audio_.getDuration(cue);
  if (!dur) {
    pending_ = Pending{trackId, found->list->id, fadeIn};
    audio_.ensureLoaded(cue, [this, trackId, fadeIn, cue](std::optional<std::string> err) {
      if (!pending_ || pending_->trackId != trackId) return; // stopped or moved on while loading
      pending_.reset();
      if (!err && audio_.getDuration(cue)) start(trackId, fadeIn);
      emit();
    });
    emit();
    return true;
  }
  pending_.reset();
  double volume = found->track->volume;
  std::string listId = found->list->id;
  PlayOptions o;
  o.offset = 0;
  o.volumeDb = fadeIn > 0 ? kSilenceDb : volume;
  o.segment = Segment{0, *dur, std::max(0.01, *dur)};
  o.loops = 1;
  auto voice = audio_.play(cue, o);
  if (!voice) return false;
  if (fadeIn > 0) voice->rampVolume(curveValues(kSilenceDb, volume, fadeIn), fadeIn);
  auto tracks = playable(list(listId));
  int index = -1;
  for (size_t k = 0; k < tracks.size(); ++k) if (tracks[k]->id == trackId) index = static_cast<int>(k);
  Voice v;
  v.id = ++seq_; v.trackId = trackId; v.listId = listId; v.index = index; v.voice = voice;
  v.start = clock_(); v.duration = std::max(0.01, *dur);
  voices_.push_back(v);
  cur_ = v.id;
  cueTrackId_ = trackId;
  played_[listId].insert(trackId);
  emit();
  return true;
}

std::vector<double> PlaylistPlayer::curveValues(double from, double to, double secs) {
  std::string curve = data().curve.empty() ? "scurve" : data().curve;
  int steps = std::max(2, std::min(600, static_cast<int>(std::ceil(secs * 60))));
  std::vector<double> out;
  for (int i = 0; i <= steps; ++i) out.push_back(fadeValueDb(from, to, curve, static_cast<double>(i) / steps));
  return out;
}

void PlaylistPlayer::fadeOutVoice(Voice& v, double secs) {
  if (v.fading) return;
  v.fading = true;
  auto t = findTrack(v.trackId);
  double from = t ? t->track->volume : 0;
  if (secs <= 0.02) { v.voice->stop(0.02); v.duration = std::min(v.duration, clock_() - v.start); return; }
  v.voice->rampVolume(curveValues(from, kSilenceDb, secs), secs);
  v.duration = std::min(v.duration, clock_() - v.start + secs);
}

bool PlaylistPlayer::playTrack(const std::string& trackId) {
  double xf = std::max(0.0, data().crossfade);
  if (Voice* c = curVoice(); c && c->paused) stop(0.05);
  Voice* old = curVoice();
  int oldId = old ? old->id : 0;
  if (old) { old->advanced = true; fadeOutVoice(*old, xf > 0 ? xf : 0.08); }
  for (auto& v : voices_) if (v.id != oldId && !v.fading) fadeOutVoice(v, 0.08);
  pending_.reset();
  plannedNext_.reset();
  return start(trackId, oldId && xf > 0 ? xf : 0);
}

bool PlaylistPlayer::play(const std::optional<std::string>& trackId) {
  if (trackId) return playTrack(*trackId);
  if (Voice* c = curVoice(); c && c->paused) { resume(); return true; }
  if (curVoice() || pending_) return true;
  Playlist* l = list(std::nullopt);
  auto tracks = playable(l);
  if (tracks.empty()) return false;
  bool hasCue = cueTrackId_ && std::any_of(tracks.begin(), tracks.end(), [&](auto* t) { return t->id == *cueTrackId_; });
  std::optional<std::string> want = hasCue ? cueTrackId_ : (data().shuffle ? nextAfter(l->id, std::nullopt, true) : std::optional<std::string>(tracks[0]->id));
  return want && start(*want);
}

void PlaylistPlayer::toggle() {
  Voice* c = curVoice();
  if (c && !c->paused) pause(); else play();
}

void PlaylistPlayer::pause() {
  Voice* c = curVoice();
  if (!c || c->paused) return;
  double now = clock_();
  for (auto& v : voices_) {
    if (v.paused) continue;
    v.paused = true;
    v.pausedAt = now;
    auto t = findTrack(v.trackId);
    v.voice->pause(t ? t->track->volume : 0);
  }
  emit();
}

void PlaylistPlayer::resume() {
  double now = clock_();
  for (auto& v : voices_) {
    if (!v.paused) continue;
    v.start += now - v.pausedAt;
    v.paused = false;
    v.voice->resume();
  }
  emit();
}

void PlaylistPlayer::stop(std::optional<double> fade) {
  double secs = std::max(0.0, fade.value_or(data().stopFade));
  bool any = !voices_.empty() || pending_.has_value();
  if (Voice* c = curVoice()) cueTrackId_ = c->trackId;
  for (auto& v : voices_) v.voice->stop(v.paused ? 0.02 : std::max(0.02, secs));
  voices_.clear();
  cur_ = 0;
  pending_.reset();
  if (any) emit();
}

bool PlaylistPlayer::next() {
  Voice* c = curVoice();
  std::optional<std::string> from = c ? std::optional<std::string>(c->trackId) : cueTrackId_;
  std::optional<std::string> listId;
  if (c) listId = c->listId; else if (auto f = findTrack(from)) listId = f->list->id;
  auto n = nextAfter(listId, from, true);
  if (!n) return false;
  if (c && !c->paused) return playTrack(*n);
  if (c) stop(0.05);
  cueTrackId_ = n;
  emit();
  return true;
}

bool PlaylistPlayer::previous() {
  Voice* c = curVoice();
  if (c && !c->paused && clock_() - c->start > kRestartWindow) { seek(0); return true; }
  std::optional<std::string> from = c ? std::optional<std::string>(c->trackId) : cueTrackId_;
  std::optional<std::string> listId;
  if (c) listId = c->listId; else if (auto f = findTrack(from)) listId = f->list->id;
  auto p = previousBefore(listId, from);
  if (!p) return false;
  if (c && !c->paused) return playTrack(*p);
  if (c) stop(0.05);
  cueTrackId_ = p;
  emit();
  return true;
}

void PlaylistPlayer::cue(const std::string& trackId) {
  if (!findTrack(trackId)) return;
  if (curVoice()) queued_ = trackId; else cueTrackId_ = trackId;
  plannedNext_.reset();
  emit();
}

void PlaylistPlayer::seek(double t) {
  Voice* c = curVoice();
  if (!c) return;
  double to = std::max(0.0, std::min(t, c->duration - 0.05));
  for (auto& o : voices_) if (o.id != c->id) o.voice->stop(0.05);
  Voice keep = *c;
  voices_ = {keep};
  Voice& v = voices_[0];
  v.voice->seek(to);
  double now = v.paused ? v.pausedAt : clock_();
  v.start = now - to;
  v.advanced = false;
  if (v.fading) {
    v.fading = false;
    auto tr = findTrack(v.trackId);
    v.voice->setVolumeNow(tr ? tr->track->volume : 0);
    v.duration = findDuration(v);
  }
  emit();
}

double PlaylistPlayer::findDuration(const Voice& v) {
  auto t = findTrack(v.trackId);
  if (!t) return v.duration;
  auto d = audio_.getDuration(cueFor(*t->track));
  return d.value_or(v.duration);
}

void PlaylistPlayer::setTrackVolume(const std::string& trackId, double db) {
  for (auto& v : voices_) if (v.trackId == trackId && !v.fading) v.voice->setVolumeNow(db);
}

bool PlaylistPlayer::tick() {
  double now = clock_();
  bool changed = false;
  if (Voice* c = curVoice(); c && !c->paused && !c->advanced) {
    double remaining = c->start + c->duration - now;
    double xf = std::min(std::max(0.0, data().crossfade), c->duration / 2);
    if (remaining <= std::max(xf, 0.025)) {
      c->advanced = true;
      std::string listId = c->listId, trackId = c->trackId;
      auto n = nextAfter(listId, trackId, true);
      if (n) {
        if (xf > 0.05) fadeOutVoice(*c, std::max(0.05, remaining));
        start(*n, xf > 0.05 ? std::max(0.05, remaining) : 0);
        changed = true;
      }
    }
  }
  for (auto it = voices_.begin(); it != voices_.end();) {
    if (!it->paused && now >= it->start + it->duration) {
      it->voice->stop(0.01);
      bool wasCur = it->id == cur_;
      std::string listId = it->listId;
      it = voices_.erase(it);
      if (wasCur) {
        cur_ = 0;
        auto first = playable(list(listId));
        cueTrackId_ = first.empty() ? std::nullopt : std::optional<std::string>(first[0]->id); // played to the end of a list that doesn't loop
      }
      changed = true;
    } else {
      ++it;
    }
  }
  if (changed) emit();
  return changed;
}

PlaylistStatus PlaylistPlayer::status() {
  double now = clock_();
  PlaylistStatus s;
  s.playing = playing();
  s.paused = paused();
  s.loading = pending_.has_value();
  s.queued = queued_;
  Voice* v = curVoice();
  if (!v) {
    s.trackId = pending_ ? std::optional<std::string>(pending_->trackId) : cueTrackId_;
    if (auto f = findTrack(s.trackId)) s.listId = f->list->id;
    return s;
  }
  s.trackId = v->trackId;
  s.listId = v->listId;
  s.elapsed = std::max(0.0, (v->paused ? v->pausedAt : now) - v->start);
  double full = findDuration(*v);
  s.duration = full;
  s.remaining = std::max(0.0, full - s.elapsed);
  s.progress = full > 0 ? std::min(1.0, s.elapsed / full) : 0;
  if (!v->advanced) { std::string l = v->listId, t = v->trackId; s.nextId = nextAfter(l, t); }
  return s;
}

} // namespace cs
