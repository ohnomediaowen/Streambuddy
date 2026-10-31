// Port of the model tests in test/show/engine.test.js and test/show/pad.test.js, plus file
// compatibility with shows written by the Electron app.
#include "cuestream/model.hpp"

#include <catch2/catch_test_macros.hpp>

#include <fstream>
#include <sstream>

using namespace cs;

TEST_CASE("cue numbering") {
  Show show = createShow();
  Cue a = createCue(CueType::Memo); a.number = "1";
  Cue b = createCue(CueType::Memo); b.number = "2";
  show.cueLists[0].cues = {a, b};
  CHECK(nextCueNumber(show, "2") == "3");
  CHECK(nextCueNumber(show, "1") == "1.1");
  CHECK(nextCueNumber(show, "") == "3");
}

TEST_CASE("time parsing and formatting") {
  CHECK(parseTime("83.5") == 83.5);
  CHECK(parseTime("1:23.5") == 83.5);
  CHECK(parseTime("1:00:00") == 3600);
  CHECK(parseTime("2m3s") == 123);
  CHECK_FALSE(parseTime("abc"));
  CHECK(formatTime(83.5) == "01:23.50");
  CHECK(formatTime(3725.25) == "1:02:05.25");
  CHECK(formatTime(59.999) == "01:00.00");
}

TEST_CASE("fade value interpolation") {
  CHECK(fadeValueDb(0, -60, "linear", 0.5) == -30);
  CHECK(fadeValueDb(0, -60, "scurve", 0) == 0);
  CHECK(fadeValueDb(0, -60, "scurve", 1) == -60);
}

TEST_CASE("show round-trips and paste re-ids targets") {
  Show show = createShow();
  Cue a = createCue(CueType::Audio); a.id = "a"; a.file = "/media/a.wav";
  Cue f = createCue(CueType::Fade); f.target = "a";
  Cue g = createCue(CueType::Group); g.children = {createCue(CueType::Memo)};
  show.cueLists[0].cues = {a, f, g};
  Show back = deserializeShow(serializeShow(show));
  REQUIRE(back.cueLists[0].cues.size() == 3);
  CHECK(back.cueLists[0].cues[2].children.size() == 1);
  auto copy = reidCues({a, f});
  CHECK(copy[0].id != "a");
  CHECK(*copy[1].target == copy[0].id);
  CHECK_THROWS(deserializeShow(R"({"format":"other"})"));
  CHECK_THROWS(deserializeShow(R"({"format":"cueline-show","version":2})"));
}

TEST_CASE("broadcast cue names describe what they do") {
  Cue s = createCue(CueType::Broadcast); s.action = "scene"; s.scene = "Interview";
  CHECK(defaultCueName(s, nullptr) == "Scene: Interview");
  Cue g = createCue(CueType::Broadcast); g.action = "golive"; g.canvas = "horizontal";
  CHECK(broadcastSummary(g) == "Go live (horizontal)");
  Cue h = createCue(CueType::Broadcast); h.action = "hide"; h.source = "Lower third";
  CHECK(broadcastSummary(h) == "Hide Lower third");
  Cue r = createCue(CueType::Broadcast); r.action = "stoprecord";
  CHECK(broadcastSummary(r) == "Stop recording");
}

TEST_CASE("shows with broadcast cues save and load") {
  Show show = createShow();
  Cue c = createCue(CueType::Broadcast); c.action = "show"; c.source = "Phone 2"; c.canvas = "vertical";
  show.cueLists[0].cues = {c};
  Show again = deserializeShow(serializeShow(show));
  auto& b = again.cueLists[0].cues[0];
  CHECK(b.type == CueType::Broadcast);
  CHECK(b.source == "Phone 2");
  CHECK(b.canvas == "vertical");
}

TEST_CASE("empty pads; grid resize keeps positions") {
  SoundPad sp = createSoundPad(2, 2);
  sp.banks[0].pads[3].label = "Bell";
  resizePadGrid(sp, 3, 3);
  CHECK(sp.banks[0].pads.size() == 9);
  CHECK(sp.banks[0].pads[4].label == "Bell");
  SoundPad back = normalizeSoundPad(toJson(sp));
  CHECK(back.banks[0].pads[4].label == "Bell");
  CHECK(normalizeSoundPad(json()).banks.size() == 4);
}

TEST_CASE("older shows switch pads from restart to stop") {
  auto old = json::parse(R"({"rows":1,"cols":2,"banks":[{"name":"A","pads":[{"file":"x.wav","retrigger":"restart"},{"file":"y.wav","retrigger":"overlap"}]}]})");
  SoundPad sp = normalizeSoundPad(old);
  CHECK(sp.banks[0].pads[0].retrigger == "stop");
  CHECK(sp.banks[0].pads[1].retrigger == "overlap");
  sp.banks[0].pads[0].retrigger = "restart";
  CHECK(normalizeSoundPad(toJson(sp)).banks[0].pads[0].retrigger == "restart"); // a restart chosen later is kept
}

TEST_CASE("older shows get an empty playlist; settings are kept in range") {
  CHECK(normalizePlaylists(json()).lists.size() == 1);
  auto n = normalizePlaylists(json::parse(R"({"crossfade":99,"volume":-200,"lists":[{"name":"BGM","tracks":[{"file":"/a.wav"},{}]}]})"));
  CHECK(n.crossfade == 30);
  CHECK(n.volume == kSilenceDb);
  CHECK(n.lists[0].tracks.size() == 1);
  CHECK(n.currentId == n.lists[0].id);
}

TEST_CASE("files from the Electron app load, and save back the same") {
  std::ifstream in(CS_FIXTURES "/electron-show.cueline");
  REQUIRE(in);
  std::stringstream ss;
  ss << in.rdbuf();
  json original = json::parse(ss.str());
  Show show = deserializeShow(ss.str());

  auto& cues = show.cueLists[0].cues;
  REQUIRE(cues.size() >= 6);
  CHECK(cues[0].type == CueType::Audio);
  CHECK(cues[0].fx.enabled);
  CHECK(cues[0].fx.mid1.gain == 3);
  CHECK(show.soundPad.banks[0].pads[0].file == "C:/Show/SFX/applause.wav");
  CHECK(show.playlists.lists[0].tracks.size() == 2);

  // Everything the Electron app wrote comes back out unchanged (including keys this version
  // doesn't know about).
  json again = json::parse(serializeShow(show));
  CHECK(again["cueLists"] == original["cueLists"]);
  CHECK(again["soundPad"] == original["soundPad"]);
  CHECK(again["playlists"] == original["playlists"]);
  CHECK(again["settings"] == original["settings"]);
}
