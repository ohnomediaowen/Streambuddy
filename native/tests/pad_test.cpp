// Port of test/show/pad.test.js and test/show/video-pad.test.js.
#include "cuestream/pad_player.hpp"
#include "fakes.hpp"

#include <catch2/catch_test_macros.hpp>

using namespace cs;
using cs::test::FakeBackend;
using Strings = std::vector<std::string>;

namespace {
struct Rig {
  SoundPad sp = createSoundPad(2, 2);
  double time = 0;
  FakeBackend audio;
  ProgramTakes takes{[this] { return time; }};
  std::vector<std::pair<VideoEvent::Kind, std::string>> events;
  std::unique_ptr<PadPlayer> player;
  std::vector<Pad>& pads() { return sp.banks[0].pads; }

  template <class F> explicit Rig(F setup) {
    setup(sp.banks[0].pads);
    audio.duration = [](const Cue&) -> std::optional<double> { return 3; };
    player = std::make_unique<PadPlayer>(audio, [this] { return time; }, [this]() -> SoundPad& { return sp; },
                                         [this](const VideoEvent& e) { events.push_back({e.kind, e.padId}); takes.handle(e); });
  }
  void advance(double dt) { time += dt; player->tick(); }
  Strings plays() { return audio.plays(); }
  std::string id(int i) { return pads()[static_cast<size_t>(i)].id; }
};
} // namespace

TEST_CASE("one-shot pad plays to the end and retires") {
  Rig r([](auto& p) { p[0].file = "a.wav"; });
  r.player->press(r.id(0));
  CHECK(r.player->isPlaying(r.id(0)));
  r.advance(2.9);
  CHECK(r.player->isPlaying(r.id(0)));
  r.advance(0.2);
  CHECK_FALSE(r.player->isPlaying(r.id(0)));
}

TEST_CASE("retrigger restart replaces, stop stops, overlap stacks") {
  Rig r([](auto& p) {
    p[0].file = "a.wav"; p[0].retrigger = "restart";
    p[1].file = "b.wav"; p[1].retrigger = "stop";
    p[2].file = "c.wav"; p[2].retrigger = "overlap";
  });
  r.player->press(r.id(0)); r.player->press(r.id(0));
  CHECK(r.player->voicesFor(r.id(0)).size() == 1);
  r.player->press(r.id(1)); r.player->press(r.id(1));
  CHECK(r.player->voicesFor(r.id(1)).empty());
  r.player->press(r.id(2)); r.player->press(r.id(2));
  CHECK(r.player->voicesFor(r.id(2)).size() == 2);
  CHECK(r.plays() == Strings{"a.wav", "a.wav", "b.wav", "c.wav", "c.wav"});
}

TEST_CASE("toggle, loop and hold modes") {
  Rig r([](auto& p) {
    p[0].file = "t.wav"; p[0].mode = "toggle";
    p[1].file = "l.wav"; p[1].mode = "loop";
    p[2].file = "h.wav"; p[2].mode = "hold";
  });
  r.player->press(r.id(0));
  CHECK(r.player->isPlaying(r.id(0)));
  r.player->press(r.id(0));
  CHECK_FALSE(r.player->isPlaying(r.id(0)));
  r.player->press(r.id(1));
  r.advance(100);
  CHECK(r.player->isPlaying(r.id(1)));
  r.player->press(r.id(2));
  r.advance(10);
  CHECK(r.player->isPlaying(r.id(2)));
  r.player->release(r.id(2));
  CHECK_FALSE(r.player->isPlaying(r.id(2)));
}

TEST_CASE("exclusive group stops other pads in the group") {
  Rig r([](auto& p) {
    p[0].file = "a.wav"; p[0].group = 1;
    p[1].file = "b.wav"; p[1].group = 1;
    p[2].file = "c.wav";
  });
  r.player->press(r.id(0));
  r.player->press(r.id(2));
  r.player->press(r.id(1));
  CHECK_FALSE(r.player->isPlaying(r.id(0)));
  CHECK(r.player->isPlaying(r.id(1)));
  CHECK(r.player->isPlaying(r.id(2)));
  r.player->stopAll();
  CHECK(r.player->voiceCount() == 0);
}

TEST_CASE("trimmed pad plays only its region") {
  Rig r([](auto& p) { p[0].file = "a.wav"; p[0].startTime = 1; p[0].endTime = 2; });
  r.player->press(r.id(0));
  r.advance(0.9);
  CHECK(r.player->isPlaying(r.id(0)));
  r.advance(0.2);
  CHECK_FALSE(r.player->isPlaying(r.id(0)));
}

TEST_CASE("empty pads do nothing; a second press stops by default") {
  Rig r([](auto& p) { p[0].file = "a.wav"; });
  CHECK_FALSE(r.player->press(r.id(1)));
  r.player->press(r.id(0));
  r.player->press(r.id(0));
  CHECK_FALSE(r.player->isPlaying(r.id(0)));
  CHECK(r.plays() == Strings{"a.wav"});
}

TEST_CASE("pad transport: play, pause, resume, stop and loop without restarting") {
  Rig r([](auto& p) { p[0].file = "a.wav"; });
  auto id = r.id(0);
  r.player->play(id);
  r.player->play(id);
  CHECK(r.plays() == Strings{"a.wav"});
  r.advance(1);
  r.player->pause(id);
  CHECK(r.player->isPaused(id));
  r.advance(10);
  CHECK(r.player->isPlaying(id));
  CHECK(std::round(r.player->status()[id].elapsed * 10) / 10 == 1);
  r.player->play(id);
  CHECK_FALSE(r.player->isPaused(id));
  CHECK(r.plays() == Strings{"a.wav"});
  r.player->setLoop(id, true);
  r.advance(5);
  CHECK(r.player->isPlaying(id));
  CHECK(*r.player->status()[id].remaining == kInfinity);
  r.player->setLoop(id, false);
  CHECK(*r.player->status()[id].remaining <= 3);
  r.advance(3.1);
  CHECK_FALSE(r.player->isPlaying(id));
  r.player->play(id);
  r.player->stopPad(id);
  CHECK_FALSE(r.player->isPlaying(id));
  CHECK(r.audio.logged("resume"));
}

// ---------- video pads ----------

TEST_CASE("a video pad takes the program feed and gives it back when it ends") {
  Rig r([](auto& p) { p[0].file = "clip.mp4"; });
  r.player->press(r.id(0));
  CHECK(r.takes.frames().size() == 1);
  r.advance(3.1);
  CHECK(r.takes.frames().empty());
}

TEST_CASE("an audio pad plays in the background and leaves the program alone") {
  Rig r([](auto& p) { p[0].file = "clip.mp4"; p[1].file = "sting.wav"; });
  r.player->press(r.id(0));
  r.player->press(r.id(1));
  CHECK(r.player->isPlaying(r.id(0)));
  CHECK(r.player->isPlaying(r.id(1)));
  REQUIRE(r.events.size() == 1);
  CHECK(r.events[0].first == VideoEvent::Start);
  CHECK(r.events[0].second == r.id(0));
  CHECK(r.takes.frames().size() == 1);
}

TEST_CASE("firing another video pad replaces the clip on program") {
  Rig r([](auto& p) { p[0].file = "a.mp4"; p[0].fadeOut = 0; p[1].file = "b.mp4"; });
  r.player->press(r.id(0));
  r.player->press(r.id(1));
  CHECK_FALSE(r.player->isPlaying(r.id(0)));
  auto f = r.takes.frames();
  REQUIRE(f.size() == 1);
  CHECK(static_cast<cs::test::FakeHandle*>(f[0].source)->id_ == "b.mp4");
}

TEST_CASE("pad fades also fade the picture; stopping cuts back to the scene") {
  Rig r([](auto& p) { p[0].file = "a.mp4"; p[0].fadeIn = 1; p[0].fadeOut = 2; });
  r.player->press(r.id(0));
  r.advance(0.5);
  CHECK(std::abs(r.takes.frames()[0].alpha - 0.5) < 1e-9);
  r.advance(1);
  CHECK(r.takes.frames()[0].alpha == 1);
  r.player->stopPad(r.id(0));
  r.advance(1);
  CHECK(std::abs(r.takes.frames()[0].alpha - 0.5) < 1e-9);
  r.advance(1.1);
  CHECK(r.takes.frames().empty());
  CHECK_FALSE(r.takes.active());
}
