// Playlist playback: background music that runs one track into the next on its own output.
// A port of src/show/playlist-player.js.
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

struct PlaylistStatus {
  bool playing = false, paused = false, loading = false;
  std::optional<std::string> queued, trackId, listId, nextId;
  double elapsed = 0;
  std::optional<double> duration, remaining;
  double progress = 0;
};

class PlaylistPlayer {
public:
  PlaylistPlayer(MediaBackend& audio, Clock clock, std::function<Playlists&()> getData, std::function<double()> random = nullptr);

  int on(std::function<void()> fn);

  bool playing() const { return cur_ != 0 || pending_.has_value(); }
  bool paused() const;

  std::optional<std::string> nextAfter(const std::optional<std::string>& listId, const std::optional<std::string>& trackId, bool commit = false);
  std::optional<std::string> previousBefore(const std::optional<std::string>& listId, const std::optional<std::string>& trackId);

  bool play(const std::optional<std::string>& trackId = std::nullopt);
  bool playTrack(const std::string& trackId);
  void toggle();
  void pause();
  void resume();
  void stop(std::optional<double> fade = std::nullopt);
  bool next();
  bool previous();
  void cue(const std::string& trackId);
  void seek(double t);
  void setTrackVolume(const std::string& trackId, double db);
  bool tick();
  PlaylistStatus status();

  size_t voiceCount() const { return voices_.size(); }
  std::vector<std::shared_ptr<MediaHandle>> voiceHandles() const { std::vector<std::shared_ptr<MediaHandle>> o; for (auto& v : voices_) o.push_back(v.voice); return o; }
  std::shared_ptr<MediaHandle> currentHandle() const { for (auto& v : voices_) if (v.id == cur_) return v.voice; return nullptr; }

private:
  struct Voice {
    int id = 0;
    std::string trackId, listId;
    int index = -1;
    std::shared_ptr<MediaHandle> voice;
    double start = 0, duration = 0, pausedAt = 0;
    bool paused = false, fading = false, advanced = false;
  };
  struct Pending { std::string trackId, listId; double fadeIn = 0; };

  Playlists& data() { return getData_(); }
  Playlist* list(const std::optional<std::string>& listId);
  struct Found { Playlist* list; PlaylistTrack* track; };
  std::optional<Found> findTrack(const std::optional<std::string>& trackId);
  std::vector<PlaylistTrack*> playable(Playlist* list);
  Cue cueFor(const PlaylistTrack& t) const;
  bool start(const std::string& trackId, double fadeIn = 0);
  std::vector<double> curveValues(double from, double to, double secs);
  void fadeOutVoice(Voice& v, double secs);
  double findDuration(const Voice& v);
  Voice* curVoice();
  void emit();

  MediaBackend& audio_;
  Clock clock_;
  std::function<Playlists&()> getData_;
  std::function<double()> random_;
  std::vector<Voice> voices_;
  int cur_ = 0; // voice id of "now playing", 0 = none
  std::optional<std::string> cueTrackId_, queued_;
  std::optional<Pending> pending_;
  std::map<std::string, std::set<std::string>> played_;
  std::optional<std::pair<std::string, std::string>> plannedNext_; // listId, trackId
  int seq_ = 0;
  std::map<int, std::function<void()>> listeners_;
  int listenerSeq_ = 0;
};

} // namespace cs
