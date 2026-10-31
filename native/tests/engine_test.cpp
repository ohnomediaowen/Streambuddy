// Port of test/show/engine.test.js.
#include "cuestream/engine.hpp"
#include "fakes.hpp"

#include <catch2/catch_approx.hpp>
#include <catch2/catch_test_macros.hpp>

#include <map>

using namespace cs;
using cs::test::FakeBackend;
using Strings = std::vector<std::string>;

namespace {

struct Rig {
  Show show = createShow();
  double time = 0;
  FakeBackend backend;
  std::map<std::string, double> durations;
  std::unique_ptr<Engine> engine;
  std::string listId;

  explicit Rig(std::vector<Cue> cues, std::map<std::string, double> durs = {}) : durations(std::move(durs)) {
    show.cueLists[0].cues = std::move(cues);
    backend.duration = [this](const Cue& c) -> std::optional<double> {
      if (auto it = durations.find(c.id); it != durations.end()) return it->second;
      return c.file.empty() ? std::nullopt : std::optional<double>(10);
    };
    engine = std::make_unique<Engine>(backend, [this] { return time; }, [this]() -> Show& { return show; });
    engine->initPlayheads();
    listId = show.cueLists[0].id;
  }
  void advance(double dt, double step = 0.01) {
    double end = time + dt;
    while (time < end - 1e-9) { time = std::min(end, time + step); engine->tick(); }
  }
  Strings plays() const { return backend.plays(); }
  std::optional<RunStatus> st(const std::string& id) { return engine->status(id); }
  std::optional<std::string> head() { return engine->getPlayhead(listId); }
};

Cue make(CueType t, const std::string& id) { Cue c = createCue(t); c.id = id; return c; }
Cue audio(const std::string& id) { Cue c = make(CueType::Audio, id); c.file = "/media/" + id + ".wav"; return c; }
template <class F> Cue audio(const std::string& id, F f) { Cue c = audio(id); f(c); return c; }

} // namespace

TEST_CASE("GO starts the cue at the playhead and advances") {
  Rig r({audio("a"), audio("b")});
  CHECK(r.head() == "a");
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"a"});
  CHECK(r.head() == "b");
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"a", "b"});
  CHECK_FALSE(r.head());
  CHECK_FALSE(r.engine->go(r.listId));
}

TEST_CASE("pre-wait delays the action") {
  Rig r({audio("a", [](Cue& c) { c.preWait = 2; })});
  r.engine->go(r.listId);
  CHECK(r.plays().empty());
  CHECK(r.st("a")->phase == Phase::PreWait);
  r.advance(1.99);
  CHECK(r.plays().empty());
  r.advance(0.02);
  CHECK(r.plays() == Strings{"a"});
}

TEST_CASE("auto-continue fires after post-wait and playhead skips the chain") {
  Rig r({audio("a", [](Cue& c) { c.continueMode = ContinueMode::AutoContinue; c.postWait = 1.5; }), audio("b"), audio("c")});
  r.engine->go(r.listId);
  CHECK(r.head() == "c");
  r.advance(1.4);
  CHECK(r.plays() == Strings{"a"});
  r.advance(0.2);
  CHECK(r.plays() == Strings{"a", "b"});
}

TEST_CASE("auto-follow fires when the action ends") {
  Rig r({audio("a", [](Cue& c) { c.continueMode = ContinueMode::AutoFollow; }), audio("b")}, {{"a", 3}});
  r.engine->go(r.listId);
  r.advance(2.9);
  CHECK(r.plays() == Strings{"a"});
  r.advance(0.2);
  CHECK(r.plays() == Strings{"a", "b"});
  CHECK_FALSE(r.st("a"));
}

TEST_CASE("instant memo cues chain immediately") {
  Cue m = make(CueType::Memo, "m");
  m.continueMode = ContinueMode::AutoContinue;
  Rig r({m, audio("a")});
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"a"});
}

TEST_CASE("wait cue then auto-follow") {
  Cue w = make(CueType::Wait, "w");
  w.duration = 2;
  w.continueMode = ContinueMode::AutoFollow;
  Rig r({w, audio("a")});
  r.engine->go(r.listId);
  r.advance(1.9);
  CHECK(r.plays().empty());
  r.advance(0.2);
  CHECK(r.plays() == Strings{"a"});
}

TEST_CASE("audio loops: finite loops extend duration, infinite never ends") {
  Rig r({audio("a", [](Cue& c) { c.loops = 3; }), audio("b", [](Cue& c) { c.loops = 0; })}, {{"a", 2}, {"b", 2}});
  r.engine->go(r.listId);
  r.engine->go(r.listId);
  r.advance(5.9);
  CHECK(r.st("a"));
  r.advance(0.2);
  CHECK_FALSE(r.st("a"));
  r.advance(100, 0.5);
  REQUIRE(r.st("b"));
  CHECK(*r.st("b")->duration == kInfinity);
}

TEST_CASE("start/end trim limits duration") {
  Rig r({audio("a", [](Cue& c) { c.startTime = 2; c.endTime = 5; })}, {{"a", 10}});
  r.engine->go(r.listId);
  CHECK(*r.st("a")->duration == 3);
}

TEST_CASE("fade cue ramps target and stops it when done") {
  Cue f = make(CueType::Fade, "f");
  f.target = "a"; f.duration = 4; f.volume = kSilenceDb; f.stopTargetWhenDone = true;
  Rig r({audio("a", [](Cue& c) { c.loops = 0; }), f});
  r.engine->go(r.listId);
  r.advance(1);
  r.engine->go(r.listId);
  CHECK(*r.backend.handles["a"]->rampDur == 4);
  r.advance(2);
  double mid = *r.st("a")->levelDb;
  CHECK(mid < 0);
  CHECK(mid > kSilenceDb);
  r.advance(2.1);
  CHECK_FALSE(r.st("a"));
  CHECK(r.backend.handles["a"]->stopped);
}

TEST_CASE("fade without stop leaves target at new level") {
  Cue f = make(CueType::Fade, "f");
  f.target = "a"; f.duration = 1; f.volume = -12; f.stopTargetWhenDone = false;
  Rig r({audio("a", [](Cue& c) { c.loops = 0; }), f});
  r.engine->go(r.listId);
  r.engine->go(r.listId);
  r.advance(1.5);
  CHECK(*r.st("a")->levelDb == -12);
}

TEST_CASE("parallel group starts all children and ends with the longest") {
  Cue g = make(CueType::Group, "g");
  g.mode = "parallel";
  g.children = {audio("a"), audio("b", [](Cue& c) { c.preWait = 1; })};
  g.continueMode = ContinueMode::AutoFollow;
  Rig r({g, audio("z")}, {{"a", 2}, {"b", 3}});
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"a"});
  r.advance(1.05);
  CHECK(r.plays() == Strings{"a", "b"});
  r.advance(2.9);
  CHECK(r.plays() == Strings{"a", "b"});
  r.advance(0.1);
  CHECK(r.plays() == Strings{"a", "b", "z"});
  CHECK_FALSE(r.st("g"));
}

TEST_CASE("sequence group chains children by their continue modes") {
  Cue g = make(CueType::Group, "g");
  g.mode = "sequence";
  g.children = {audio("a", [](Cue& c) { c.continueMode = ContinueMode::AutoFollow; }), audio("b")};
  Rig r({g}, {{"a", 1}, {"b", 1}});
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"a"});
  r.advance(1.05);
  CHECK(r.plays() == Strings{"a", "b"});
  r.advance(1.1);
  CHECK_FALSE(r.st("g"));
}

TEST_CASE("stop cue stops target; start cue starts target without moving playhead") {
  Cue s = make(CueType::Stop, "s"); s.target = "a";
  Cue st = make(CueType::Start, "st"); st.target = "a";
  Rig r({audio("a", [](Cue& c) { c.loops = 0; }), s, st});
  r.engine->go(r.listId);
  r.advance(1);
  r.engine->go(r.listId);
  CHECK_FALSE(r.st("a"));
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"a", "a"});
  CHECK_FALSE(r.head());
}

TEST_CASE("goto cue moves playhead") {
  Cue gt = make(CueType::Goto, "gt"); gt.target = "a";
  Rig r({audio("a"), audio("b"), gt});
  r.engine->setPlayhead(r.listId, "gt");
  r.engine->go(r.listId);
  CHECK(r.head() == "a");
}

TEST_CASE("pause and resume shift timing") {
  Rig r({audio("a", [](Cue& c) { c.continueMode = ContinueMode::AutoFollow; }), audio("b")}, {{"a", 2}});
  r.engine->go(r.listId);
  r.advance(1);
  r.engine->pauseAll();
  r.advance(5);
  CHECK(r.plays() == Strings{"a"});
  r.engine->resumeAll();
  r.advance(0.9);
  CHECK(r.plays() == Strings{"a"});
  r.advance(0.2);
  CHECK(r.plays() == Strings{"a", "b"});
  CHECK(r.backend.logged("pause"));
}

TEST_CASE("stop all clears everything including pending pre-waits") {
  Rig r({audio("a", [](Cue& c) { c.loops = 0; }), audio("b", [](Cue& c) { c.preWait = 5; })});
  r.engine->go(r.listId);
  r.engine->go(r.listId);
  r.engine->stopAll();
  r.advance(6);
  CHECK(r.plays() == Strings{"a"});
  CHECK(r.engine->activeRuns().empty());
}

TEST_CASE("disarmed cue is skipped but still continues") {
  Rig r({audio("a", [](Cue& c) { c.armed = false; c.continueMode = ContinueMode::AutoContinue; }), audio("b")});
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"b"});
}

TEST_CASE("late audio start is offset to stay in sync") {
  Rig r({audio("a", [](Cue& c) { c.preWait = 1; })});
  r.engine->go(r.listId);
  r.advance(1.05, 0.05);
  REQUIRE(!r.backend.log.empty());
  auto play = r.backend.log.front();
  CHECK(play.what == "play");
  CHECK(play.value >= 0);
  CHECK(play.value <= 0.05);
}

TEST_CASE("self-starting loop of instant cues does not overflow the stack") {
  Cue st = make(CueType::Start, "st"); st.target = "st";
  Rig r({st});
  r.engine->go(r.listId);
  r.advance(0.1);
  SUCCEED();
}

TEST_CASE("seek moves a running cue and its follow timing") {
  Rig r({audio("a", [](Cue& c) { c.continueMode = ContinueMode::AutoFollow; }), audio("b")}, {{"a", 10}});
  r.engine->go(r.listId);
  r.advance(1);
  CHECK(r.engine->seek("a", 9));
  CHECK(std::abs(r.st("a")->elapsed - 9) < 0.02);
  r.advance(0.95);
  CHECK(r.plays() == Strings{"a"});
  r.advance(0.1);
  CHECK(r.plays() == Strings{"a", "b"});
}

TEST_CASE("video and image cues run as media; image holds until stopped") {
  Cue v = make(CueType::Video, "v"); v.file = "/m/clip.mp4";
  Cue i = make(CueType::Image, "i"); i.file = "/m/still.png";
  Rig r({v, i}, {{"v", 4}, {"i", 0}});
  r.engine->go(r.listId);
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"v", "i"});
  r.advance(4.1);
  CHECK_FALSE(r.st("v"));
  r.advance(60, 0.5);
  REQUIRE(r.st("i"));
  CHECK(*r.st("i")->duration == kInfinity);
}

TEST_CASE("fade can move opacity of a visual cue") {
  Cue i = make(CueType::Image, "i"); i.file = "/m/still.png";
  Cue f = make(CueType::Fade, "f");
  f.target = "i"; f.duration = 2; f.fadeVolume = false; f.fadeOpacity = true; f.opacity = 0; f.stopTargetWhenDone = false;
  Rig r({i, f}, {{"i", 0}});
  r.engine->go(r.listId);
  r.engine->go(r.listId);
  r.advance(1);
  double mid = *r.st("i")->opacity;
  CHECK(mid > 0);
  CHECK(mid < 1);
  r.advance(1.1);
  CHECK(*r.st("i")->opacity == 0);
}

TEST_CASE("audio fade-in rises from silence to the cue volume with the chosen shape") {
  Rig r({audio("a", [](Cue& c) { c.volume = -6; c.fadeIn = 4; c.fadeInCurve = "linear"; })}, {{"a", 10}});
  r.engine->go(r.listId);
  CHECK(*r.st("a")->levelDb <= -59.9);
  CHECK(*r.backend.handles["a"]->rampDur == 4);
  r.advance(2);
  CHECK(std::abs(*r.st("a")->levelDb - -33) < 0.5);
  r.advance(2.1);
  CHECK(*r.st("a")->levelDb == -6);
}

TEST_CASE("fade-in shapes differ halfway through") {
  auto at = [](const std::string& curve) {
    Rig r({audio("a", [&](Cue& c) { c.volume = 0; c.fadeIn = 2; c.fadeInCurve = curve; })}, {{"a", 10}});
    r.engine->go(r.listId);
    r.advance(1);
    return *r.st("a")->levelDb;
  };
  double fast = at("fast-start"), slow = at("slow-start"), lin = at("linear");
  CHECK(fast > lin);
  CHECK(lin > slow);
}

TEST_CASE("fade-in pauses, replays on restart and ends on seek past it") {
  Rig r({audio("a", [](Cue& c) { c.volume = 0; c.fadeIn = 2; c.fadeInCurve = "linear"; })}, {{"a", 10}});
  r.engine->go(r.listId);
  r.advance(1);
  r.engine->pauseAll();
  double held = *r.st("a")->levelDb;
  r.advance(5);
  CHECK(*r.st("a")->levelDb == held);
  r.engine->resumeAll();
  r.advance(1.1);
  CHECK(*r.st("a")->levelDb == 0);
  r.engine->seek("a", 0);
  CHECK(*r.st("a")->levelDb <= -59.9);
  r.engine->seek("a", 5);
  CHECK(*r.st("a")->levelDb == 0);
}

TEST_CASE("volume changed during a fade-in becomes the new target") {
  Rig r({audio("a", [](Cue& c) { c.volume = 0; c.fadeIn = 2; c.fadeInCurve = "linear"; })}, {{"a", 10}});
  r.engine->go(r.listId);
  r.advance(1);
  r.engine->setLiveLevel("a", Param::Volume, -12);
  r.advance(1.1);
  CHECK(*r.st("a")->levelDb == -12);
}

TEST_CASE("no fade-in by default") {
  Rig r({audio("a", [](Cue& c) { c.volume = -3; })}, {{"a", 10}});
  r.engine->go(r.listId);
  CHECK(*r.st("a")->levelDb == -3);
}

TEST_CASE("a level set by hand takes over from a running fade cue") {
  Cue f = make(CueType::Fade, "f");
  f.target = "a"; f.duration = 4; f.volume = -40; f.stopTargetWhenDone = false;
  Rig r({audio("a", [](Cue& c) { c.volume = 0; c.loops = 0; }), f});
  r.engine->go(r.listId);
  r.engine->go(r.listId);
  r.advance(1);
  r.engine->setLiveLevel("a", Param::Volume, -3);
  CHECK(*r.st("a")->levelDb == -3);
  CHECK(r.backend.handles["a"]->volume == -3);
  r.advance(4);
  CHECK(*r.st("a")->levelDb == -3);
}

TEST_CASE("audio fade-out falls to silence exactly at the end") {
  Rig r({audio("a", [](Cue& c) { c.volume = -6; c.fadeOut = 4; c.fadeOutCurve = "linear"; })}, {{"a", 10}});
  r.engine->go(r.listId);
  r.advance(5.9);
  CHECK(*r.st("a")->levelDb == -6);
  r.advance(2.1);
  double mid = *r.st("a")->levelDb;
  CHECK(mid < -6);
  CHECK(mid > -60);
  CHECK(r.backend.handles["a"]->rampDur);
  r.advance(1.9);
  CHECK(*r.st("a")->levelDb < mid);
}

TEST_CASE("fade-out pauses, restarts after seeking back, and follows a level change") {
  Rig r({audio("a", [](Cue& c) { c.volume = 0; c.fadeOut = 2; c.fadeOutCurve = "linear"; })}, {{"a", 10}});
  r.engine->go(r.listId);
  r.advance(9);
  r.engine->pauseAll();
  double held = *r.st("a")->levelDb;
  CHECK(held < 0);
  CHECK(held > -60);
  r.advance(3);
  CHECK(*r.st("a")->levelDb == held);
  r.engine->resumeAll();
  r.engine->seek("a", 2);
  r.advance(0.05);
  CHECK(*r.st("a")->levelDb == 0);
  r.engine->setLiveLevel("a", Param::Volume, -10);
  r.advance(6.95);
  double v = *r.st("a")->levelDb;
  CHECK(v < -10);
  CHECK(v > -60);
}

TEST_CASE("fade-out is skipped for endless loops, and fade-in hands over to it") {
  {
    Rig r({audio("a", [](Cue& c) { c.volume = 0; c.fadeOut = 2; c.loops = 0; })}, {{"a", 3}});
    r.engine->go(r.listId);
    r.advance(20);
    CHECK(*r.st("a")->levelDb == 0);
  }
  Rig r({audio("b", [](Cue& c) { c.volume = 0; c.fadeIn = 3; c.fadeInCurve = "linear"; c.fadeOut = 3; c.fadeOutCurve = "linear"; })}, {{"b", 4}});
  r.engine->go(r.listId);
  r.advance(2);
  double peak = *r.st("b")->levelDb;
  r.advance(1.5);
  CHECK(*r.st("b")->levelDb < peak);
}

TEST_CASE("broadcast cues call the studio, honour pre-wait and auto-continue, and survive studio errors") {
  Cue scene = make(CueType::Broadcast, "b1");
  scene.action = "scene"; scene.scene = "Wide"; scene.preWait = 1; scene.continueMode = ContinueMode::AutoContinue;
  Cue live = make(CueType::Broadcast, "b2");
  live.action = "golive"; live.canvas = "vertical";
  Rig r({scene, live, audio("after")});
  std::vector<std::pair<std::string, std::string>> calls;
  r.engine->onBroadcast = [&](const Cue& c) {
    calls.push_back({c.action, c.scene.empty() ? c.canvas : c.scene});
    if (c.action == "golive") throw std::runtime_error("no destinations");
  };
  r.engine->go(r.listId);
  r.advance(0.5);
  CHECK(calls.empty());
  r.advance(0.6);
  CHECK(calls == std::vector<std::pair<std::string, std::string>>{{"scene", "Wide"}, {"golive", "vertical"}});
  CHECK(r.head() == "after");
  r.engine->go(r.listId);
  CHECK(r.plays() == Strings{"after"});
}
