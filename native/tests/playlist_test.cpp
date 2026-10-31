// Port of test/show/playlist.test.js.
#include "cuestream/playlist_player.hpp"
#include "fakes.hpp"

#include <catch2/catch_test_macros.hpp>

#include <regex>
#include <set>

using namespace cs;
using cs::test::FakeBackend;
using cs::test::FakeHandle;
using Strings = std::vector<std::string>;

namespace {
struct Rig {
  Playlists data = createPlaylists();
  double time = 0;
  FakeBackend audio;
  std::vector<double> durations;
  std::unique_ptr<PlaylistPlayer> p;
  Playlist& list() { return data.lists[0]; }

  explicit Rig(std::vector<double> durs = {10, 10, 10}, double crossfade = 0, bool loop = true, bool shuffle = false) : durations(std::move(durs)) {
    data.crossfade = crossfade; data.loop = loop; data.shuffle = shuffle;
    for (size_t i = 0; i < durations.size(); ++i) {
      auto t = createPlaylistTrack("/m/t" + std::to_string(i) + ".wav");
      t.label = "T" + std::to_string(i);
      t.volume = -static_cast<double>(i);
      list().tracks.push_back(t);
    }
    audio.duration = [this](const Cue& c) -> std::optional<double> {
      std::smatch m;
      static const std::regex re(R"(t(\d+))");
      if (!std::regex_search(c.file, m, re)) return std::nullopt;
      return durations[std::stoul(m[1].str())];
    };
    p = std::make_unique<PlaylistPlayer>(audio, [this] { return time; }, [this]() -> Playlists& { return data; }, [] { return 0.0; });
  }
  void advance(double dt, double step = 0.01) { double end = time + dt; while (time < end - 1e-9) { time = std::min(end, time + step); p->tick(); } }
  Strings plays() {
    Strings out;
    static const std::regex re(R"(t\d+)");
    for (auto& f : audio.plays()) { std::smatch m; std::regex_search(f, m, re); out.push_back(m[0]); }
    return out;
  }
  std::string tid(size_t i) { return list().tracks[i].id; }
};
FakeHandle* fake(const std::shared_ptr<MediaHandle>& h) { return static_cast<FakeHandle*>(h.get()); }
} // namespace

TEST_CASE("plays one track into the next and loops the list") {
  Rig r({2, 3, 1});
  r.p->play();
  CHECK(r.p->status().trackId == r.tid(0));
  r.advance(2.1);
  r.advance(3);
  r.advance(1);
  CHECK(r.plays() == Strings{"t0", "t1", "t2", "t0"});
  CHECK(r.p->playing());
}

TEST_CASE("stops at the end when the list does not loop, ready to start again") {
  Rig r({1, 1}, 0, false);
  r.p->play();
  r.advance(2.2);
  CHECK(r.plays() == Strings{"t0", "t1"});
  CHECK_FALSE(r.p->playing());
  CHECK(r.p->status().trackId == r.tid(0));
}

TEST_CASE("crossfade overlaps tracks and fades both ways") {
  Rig r({10, 10}, 3);
  r.p->play();
  r.advance(6.9);
  CHECK(r.plays() == Strings{"t0"});
  r.advance(0.2);
  CHECK(r.plays() == Strings{"t0", "t1"});
  REQUIRE(r.p->voiceCount() == 2);
  auto hs = r.p->voiceHandles();
  auto* a = fake(hs[0]);
  auto* b = fake(hs[1]);
  CHECK(a->ramps[0].last == kSilenceDb);   // outgoing fades to silence
  CHECK(b->ramps[0].first == kSilenceDb);  // incoming starts silent
  CHECK(b->ramps[0].last == -1);           // and rises to its own level
  r.advance(3.1);
  CHECK(r.p->voiceCount() == 1);
}

TEST_CASE("transport: pause, resume, next, previous, stop, play a chosen track") {
  Rig r({10, 10, 10});
  r.p->play();
  r.advance(1);
  r.p->pause();
  r.advance(30);
  CHECK(r.p->paused());
  CHECK(std::round(r.p->status().elapsed) == 1);
  r.p->play();
  CHECK_FALSE(r.p->paused());
  r.p->next();
  CHECK(r.p->status().trackId == r.tid(1));
  r.advance(5);
  r.p->previous(); // more than 3 s in: back to the start of this track
  CHECK(r.p->status().trackId == r.tid(1));
  CHECK(r.p->status().elapsed < 0.1);
  r.p->previous(); // at the start: the track before
  CHECK(r.p->status().trackId == r.tid(0));
  r.p->play(r.tid(2));
  CHECK(r.p->status().trackId == r.tid(2));
  r.p->stop();
  CHECK_FALSE(r.p->playing());
  r.p->play();
  CHECK(r.plays().back() == "t2");
}

TEST_CASE("edits while playing: removing, reordering, queueing and levels") {
  Rig r({2, 2, 2, 2});
  r.p->play();
  r.advance(0.5);
  auto t0 = r.list().tracks[0], t1 = r.list().tracks[1], t2 = r.list().tracks[2], t3 = r.list().tracks[3];
  r.list().tracks = {t1, t2, t3}; // remove the playing track: it keeps playing, then the list carries on
  r.advance(1.6);
  CHECK(r.plays() == Strings{"t0", "t1"});
  r.p->cue(t3.id); // queue a track to play next, out of order
  CHECK(r.p->status().nextId == t3.id);
  r.advance(2);
  CHECK(r.plays() == Strings{"t0", "t1", "t3"});
  r.p->setTrackVolume(t3.id, -9);
  CHECK(fake(r.p->currentHandle())->volume == -9);
  r.list().tracks = {t3, t2, t1}; // reorder: after t3 comes t2
  CHECK(r.p->status().nextId == t2.id);
}

TEST_CASE("shuffle plays every track once before repeating") {
  Rig r({1, 1, 1}, 0, true, true);
  r.p->play();
  r.advance(3.1);
  auto p = r.plays();
  REQUIRE(p.size() >= 3);
  CHECK(std::set<std::string>(p.begin(), p.begin() + 3).size() == 3);
}
