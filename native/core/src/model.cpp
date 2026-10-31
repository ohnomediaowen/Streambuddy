#include "cuestream/model.hpp"

#include <algorithm>
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <chrono>
#include <cmath>
#include <map>
#include <random>
#include <regex>
#include <set>
#include <stdexcept>
#include <unordered_map>

namespace cs {

// ---------- types ----------

namespace {
struct TypeInfo { CueType type; const char* key; const char* label; bool duration, media, visual, target; };
const TypeInfo kTypes[] = {
    {CueType::Audio, "audio", "Audio", true, true, false, false},
    {CueType::Video, "video", "Video", true, true, true, false},
    {CueType::Image, "image", "Image", true, true, true, false},
    {CueType::Fade, "fade", "Fade", true, false, false, true},
    {CueType::Wait, "wait", "Wait", true, false, false, false},
    {CueType::Start, "start", "Start", false, false, false, true},
    {CueType::Stop, "stop", "Stop", false, false, false, true},
    {CueType::Pause, "pause", "Pause", false, false, false, true},
    {CueType::Goto, "goto", "Go To", false, false, false, true},
    {CueType::Group, "group", "Group", true, false, false, false},
    {CueType::Memo, "memo", "Memo", false, false, false, false},
    {CueType::Broadcast, "broadcast", "Broadcast", false, false, false, false},
};
const TypeInfo& info(CueType t) { return kTypes[static_cast<int>(t)]; }

std::string lower(std::string s) {
  std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return s;
}
std::string extOf(const std::string& path) {
  auto b = basename(path);
  auto dot = b.rfind('.');
  return dot == std::string::npos ? "" : lower(b.substr(dot + 1));
}
bool inSet(const std::string& ext, std::initializer_list<const char*> exts) {
  for (auto* e : exts) if (ext == e) return true;
  return false;
}

// JavaScript's String(number) for the values cue numbers use.
std::string jsNumber(double v) {
  if (v == std::floor(v) && std::fabs(v) < 1e15) return std::to_string(static_cast<long long>(v));
  // Shortest form that reads back as the same number (std::to_chars for doubles needs macOS 13.3).
  char buf[64];
  for (int prec = 1; prec <= 17; ++prec) {
    std::snprintf(buf, sizeof buf, "%.*g", prec, v);
    if (std::strtod(buf, nullptr) == v) break;
  }
  return buf;
}

double num(const json& j, const char* k, double d) {
  auto it = j.find(k);
  return it != j.end() && it->is_number() ? it->get<double>() : d;
}
std::string str(const json& j, const char* k, const std::string& d = "") {
  auto it = j.find(k);
  if (it == j.end() || it->is_null()) return d;
  if (it->is_string()) return it->get<std::string>();
  if (it->is_number()) return jsNumber(it->get<double>());
  return d;
}
bool boolean(const json& j, const char* k, bool d) {
  auto it = j.find(k);
  return it != j.end() && it->is_boolean() ? it->get<bool>() : d;
}
double clampNum(const json& j, const char* k, double d, double lo, double hi) {
  auto it = j.find(k);
  if (it == j.end() || !it->is_number()) return d;
  double v = it->get<double>();
  if (!std::isfinite(v)) return d;
  return std::min(hi, std::max(lo, v));
}
json extraOf(const json& j, std::initializer_list<const char*> known) {
  json out = json::object();
  if (!j.is_object()) return out;
  std::set<std::string> k;
  for (auto* s : known) k.insert(s);
  for (auto it = j.begin(); it != j.end(); ++it) if (!k.count(it.key())) out[it.key()] = it.value();
  return out;
}
void mergeExtra(json& out, const json& extra) {
  for (auto it = extra.begin(); it != extra.end(); ++it) if (!out.contains(it.key())) out[it.key()] = it.value();
}
} // namespace

std::optional<CueType> cueTypeFromString(const std::string& s) {
  for (auto& t : kTypes) if (s == t.key) return t.type;
  return std::nullopt;
}
const char* toString(CueType t) { return info(t).key; }
const char* label(CueType t) { return info(t).label; }
const char* toString(ContinueMode m) {
  return m == ContinueMode::AutoContinue ? "auto-continue" : m == ContinueMode::AutoFollow ? "auto-follow" : "none";
}
ContinueMode continueModeFromString(const std::string& s) {
  if (s == "auto-continue") return ContinueMode::AutoContinue;
  if (s == "auto-follow") return ContinueMode::AutoFollow;
  return ContinueMode::None;
}
bool isMedia(CueType t) { return info(t).media; }
bool isVisual(CueType t) { return info(t).visual; }
bool hasDuration(CueType t) { return info(t).duration; }
bool needsTarget(CueType t) { return info(t).target; }

bool isAudioFile(const std::string& p) { return inSet(extOf(p), {"wav", "wave", "aif", "aiff", "aifc", "mp3", "m4a", "aac", "flac", "ogg", "oga", "opus"}); }
bool isVideoFile(const std::string& p) { return inSet(extOf(p), {"mp4", "m4v", "mov", "webm", "mkv", "ogv"}); }
bool isImageFile(const std::string& p) { return inSet(extOf(p), {"png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif"}); }
std::optional<CueType> cueTypeForFile(const std::string& p) {
  if (isAudioFile(p)) return CueType::Audio;
  if (isVideoFile(p)) return CueType::Video;
  if (isImageFile(p)) return CueType::Image;
  return std::nullopt;
}

// ---------- fx ----------

namespace {
json bandJson(const EqBand& b, bool gain, bool q) {
  json j{{"on", b.on}, {"freq", b.freq}};
  if (gain) j["gain"] = b.gain;
  if (q) j["q"] = b.q;
  return j;
}
EqBand bandFrom(const json& j, EqBand d) {
  if (!j.is_object()) return d;
  d.on = boolean(j, "on", d.on);
  d.freq = num(j, "freq", d.freq);
  d.gain = num(j, "gain", d.gain);
  d.q = num(j, "q", d.q);
  return d;
}
} // namespace

json toJson(const Fx& fx) {
  return json{
      {"enabled", fx.enabled},
      {"hpf", bandJson(fx.hpf, false, false)},
      {"low", bandJson(fx.low, true, false)},
      {"mid1", bandJson(fx.mid1, true, true)},
      {"mid2", bandJson(fx.mid2, true, true)},
      {"high", bandJson(fx.high, true, false)},
      {"comp", {{"on", fx.comp.on}, {"threshold", fx.comp.threshold}, {"ratio", fx.comp.ratio}, {"attack", fx.comp.attack},
                {"release", fx.comp.release}, {"knee", fx.comp.knee}, {"makeup", fx.comp.makeup}}},
      {"limit", {{"on", fx.limit.on}, {"ceiling", fx.limit.ceiling}}},
  };
}

Fx fxFromJson(const json& j) {
  Fx fx;
  if (!j.is_object()) return fx;
  fx.enabled = j.value("enabled", false) == true;
  fx.hpf = bandFrom(j.value("hpf", json()), fx.hpf);
  fx.low = bandFrom(j.value("low", json()), fx.low);
  fx.mid1 = bandFrom(j.value("mid1", json()), fx.mid1);
  fx.mid2 = bandFrom(j.value("mid2", json()), fx.mid2);
  fx.high = bandFrom(j.value("high", json()), fx.high);
  if (auto c = j.value("comp", json()); c.is_object()) {
    fx.comp.on = boolean(c, "on", fx.comp.on);
    fx.comp.threshold = num(c, "threshold", fx.comp.threshold);
    fx.comp.ratio = num(c, "ratio", fx.comp.ratio);
    fx.comp.attack = num(c, "attack", fx.comp.attack);
    fx.comp.release = num(c, "release", fx.comp.release);
    fx.comp.knee = num(c, "knee", fx.comp.knee);
    fx.comp.makeup = num(c, "makeup", fx.comp.makeup);
  }
  if (auto l = j.value("limit", json()); l.is_object()) {
    fx.limit.on = boolean(l, "on", fx.limit.on);
    fx.limit.ceiling = num(l, "ceiling", fx.limit.ceiling);
  }
  return fx;
}

// ---------- creation ----------

std::string newId() {
  static std::atomic<unsigned long long> counter{0};
  static std::mt19937_64 rng{std::random_device{}()};
  auto base36 = [](unsigned long long v) {
    const char* d = "0123456789abcdefghijklmnopqrstuvwxyz";
    std::string s;
    do { s.insert(s.begin(), d[v % 36]); v /= 36; } while (v);
    return s;
  };
  auto ms = static_cast<unsigned long long>(std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::system_clock::now().time_since_epoch()).count());
  std::string rand = base36(rng() % 2176782336ULL); // 6 base-36 digits
  while (rand.size() < 6) rand.insert(rand.begin(), '0');
  return "c" + base36(ms) + base36(++counter) + rand;
}

Cue createCue(CueType type) {
  Cue c;
  c.id = newId();
  c.type = type;
  switch (type) {
    case CueType::Fade:
      c.duration = 5; c.volume = kSilenceDb; c.opacity = 0; break;
    case CueType::Wait:
      c.duration = 5; break;
    default: break;
  }
  return c;
}

CueList createCueList(const std::string& name) { return CueList{newId(), name, {}, json::object()}; }

Pad createPad() { Pad p; p.id = newId(); return p; }

PadBank createPadBank(const std::string& name, int count) {
  PadBank b{newId(), name, {}};
  for (int i = 0; i < count; ++i) b.pads.push_back(createPad());
  return b;
}

SoundPad createSoundPad(int rows, int cols) {
  SoundPad sp;
  sp.rows = rows; sp.cols = cols;
  for (const char* n : {"A", "B", "C", "D"}) sp.banks.push_back(createPadBank(n, rows * cols));
  return sp;
}

void resizePadGrid(SoundPad& sp, int rows, int cols) {
  for (auto& bank : sp.banks) {
    std::vector<Pad> next;
    for (int r = 0; r < rows; ++r)
      for (int c = 0; c < cols; ++c) {
        size_t old = static_cast<size_t>(r * sp.cols + c);
        next.push_back(r < sp.rows && c < sp.cols && old < bank.pads.size() ? bank.pads[old] : createPad());
      }
    bank.pads = std::move(next);
  }
  sp.rows = rows; sp.cols = cols;
}

PlaylistTrack createPlaylistTrack(const std::string& file) { PlaylistTrack t; t.id = newId(); t.file = file; return t; }
Playlist createPlaylist(const std::string& name) { return Playlist{newId(), name, {}}; }
Playlists createPlaylists() {
  Playlists p;
  auto first = createPlaylist("Preshow");
  p.currentId = first.id;
  p.lists.push_back(first);
  return p;
}

Show createShow() {
  Show s;
  s.cueLists.push_back(createCueList());
  s.soundPad = createSoundPad();
  s.playlists = createPlaylists();
  return s;
}

std::vector<Pad*> allPads(SoundPad& sp) {
  std::vector<Pad*> out;
  for (auto& b : sp.banks) for (auto& p : b.pads) out.push_back(&p);
  return out;
}
std::vector<PlaylistTrack*> allTracks(Playlists& pl) {
  std::vector<PlaylistTrack*> out;
  for (auto& l : pl.lists) for (auto& t : l.tracks) out.push_back(&t);
  return out;
}

// ---------- tree helpers ----------

bool walkCues(std::vector<Cue>& cues, const std::function<bool(Cue&, int, Cue*)>& fn, int depth, Cue* parent) {
  for (size_t i = 0; i < cues.size(); ++i) {
    Cue& c = cues[i];
    if (!fn(c, depth, parent)) return false;
    if (c.type == CueType::Group && !c.children.empty())
      if (!walkCues(c.children, fn, depth + 1, &c)) return false;
  }
  return true;
}

std::vector<Cue*> allCues(Show& show) {
  std::vector<Cue*> out;
  for (auto& l : show.cueLists) walkCues(l.cues, [&](Cue& c, int, Cue*) { out.push_back(&c); return true; });
  return out;
}

namespace {
bool findIn(std::vector<Cue>& cues, const std::string& id, int depth, Cue* parent, CueLocation& out) {
  for (size_t i = 0; i < cues.size(); ++i) {
    if (cues[i].id == id) { out = CueLocation{&cues[i], &cues, i, depth, parent, nullptr}; return true; }
    if (cues[i].type == CueType::Group && findIn(cues[i].children, id, depth + 1, &cues[i], out)) return true;
  }
  return false;
}
} // namespace

std::optional<CueLocation> findCue(Show& show, const std::string& id) {
  if (id.empty()) return std::nullopt;
  for (auto& l : show.cueLists) {
    CueLocation loc;
    if (findIn(l.cues, id, 0, nullptr, loc)) { loc.list = &l; return loc; }
  }
  return std::nullopt;
}

bool isDescendant(const Cue& group, const std::string& id) {
  if (group.type != CueType::Group) return false;
  for (auto& c : group.children) if (c.id == id || isDescendant(c, id)) return true;
  return false;
}

std::optional<Cue> removeCue(Show& show, const std::string& id) {
  auto loc = findCue(show, id);
  if (!loc) return std::nullopt;
  Cue c = std::move(*loc->cue);
  loc->siblings->erase(loc->siblings->begin() + static_cast<long>(loc->index));
  return c;
}

std::vector<Cue> reidCues(const std::vector<Cue>& cues) {
  std::vector<Cue> copy = cues;
  std::unordered_map<std::string, std::string> map;
  std::function<void(std::vector<Cue>&)> assign = [&](std::vector<Cue>& list) {
    for (auto& c : list) { auto nid = newId(); map[c.id] = nid; c.id = nid; if (c.type == CueType::Group) assign(c.children); }
  };
  std::function<void(std::vector<Cue>&)> remap = [&](std::vector<Cue>& list) {
    for (auto& c : list) {
      if (c.target && map.count(*c.target)) c.target = map[*c.target];
      if (c.type == CueType::Group) remap(c.children);
    }
  };
  assign(copy);
  remap(copy);
  return copy;
}

// ---------- numbering ----------

std::string nextCueNumber(Show& show, const std::string& afterNumber, double step) {
  std::set<std::string> taken;
  for (auto* c : allCues(show)) if (!c->number.empty()) taken.insert(c->number);
  if (!(step > 0)) step = 1;
  auto fmt = [](double n) { return jsNumber(std::round(n * 1000) / 1000); };
  auto parse = [](const std::string& s) -> std::optional<double> {
    // parseFloat: leading number, ignoring trailing text
    static const std::regex re(R"(^\s*([+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?))");
    std::smatch m;
    if (!std::regex_search(s, m, re)) return std::nullopt;
    return std::stod(m[1].str());
  };
  auto n = parse(afterNumber);
  if (!n) {
    double max = 0;
    for (auto& s : taken) if (auto v = parse(s); v && *v > max) max = *v;
    double cand = std::floor(max / step) * step + step;
    while (taken.count(fmt(cand))) cand += step;
    return fmt(cand);
  }
  double whole = std::floor(*n / step + 1e-9) * step + step;
  if (!taken.count(fmt(whole))) return fmt(whole);
  for (double inc : {0.1, 0.01}) {
    for (double cand = *n + inc; cand < whole - inc / 2; cand += inc) {
      auto s = fmt(cand);
      if (!taken.count(s)) return s;
    }
  }
  return "";
}

// ---------- names ----------

std::string basename(const std::string& p) {
  auto i = p.find_last_of("/\\");
  return i == std::string::npos ? p : p.substr(i + 1);
}

std::string broadcastSummary(const Cue& c) {
  std::string where = c.canvas == "horizontal" ? " (horizontal)" : c.canvas == "vertical" ? " (vertical)" : "";
  if (c.action == "scene") return c.scene.empty() ? "Switch scene" : "Scene: " + c.scene;
  if (c.action == "golive") return "Go live" + where;
  if (c.action == "endlive") return "End stream" + where;
  if (c.action == "record") return "Start recording" + where;
  if (c.action == "stoprecord") return "Stop recording" + where;
  if (c.action == "show") return c.source.empty() ? "Show a source" : "Show " + c.source + where;
  if (c.action == "hide") return c.source.empty() ? "Hide a source" : "Hide " + c.source + where;
  return "Broadcast";
}

std::string defaultCueName(const Cue& cue, Show* show) {
  auto targetName = [&]() -> std::string {
    if (!show || !cue.target) return "";
    auto loc = findCue(*show, *cue.target);
    if (!loc) return "";
    const Cue& t = *loc->cue;
    return !t.number.empty() ? t.number : (!t.name.empty() ? t.name : label(t.type));
  };
  switch (cue.type) {
    case CueType::Audio: case CueType::Video: case CueType::Image: {
      if (cue.file.empty()) return label(cue.type);
      auto b = basename(cue.file);
      auto dot = b.rfind('.');
      return dot == std::string::npos || dot == 0 ? b : b.substr(0, dot);
    }
    case CueType::Fade: {
      auto t = targetName();
      if (t.empty()) return "Fade";
      bool out = cue.stopTargetWhenDone && (!cue.fadeVolume || cue.volume <= kSilenceDb) && (!cue.fadeOpacity || cue.opacity <= 0);
      return (out ? "Fade out " : "Fade ") + t;
    }
    case CueType::Start: case CueType::Stop: case CueType::Pause: case CueType::Goto: {
      auto t = targetName();
      return t.empty() ? std::string(label(cue.type)) : std::string(label(cue.type)) + " " + t;
    }
    case CueType::Broadcast: return broadcastSummary(cue);
    default: return label(cue.type);
  }
}

// ---------- time and levels ----------

std::string formatTime(double sec, bool showSign) {
  if (std::isnan(sec)) return "";
  if (std::isinf(sec) && sec > 0) return "∞";
  bool neg = sec < 0;
  double s = std::fabs(sec);
  long long h = static_cast<long long>(std::floor(s / 3600));
  s -= static_cast<double>(h) * 3600;
  long long m = static_cast<long long>(std::floor(s / 60));
  s -= static_cast<double>(m) * 60;
  long long cs = std::llround(s * 100);
  long long whole = cs / 100;
  cs %= 100;
  if (whole >= 60) { whole -= 60; m += 1; }
  if (m >= 60) { m -= 60; h += 1; }
  char buf[96];
  if (h > 0) std::snprintf(buf, sizeof buf, "%lld:%02lld:%02lld.%02lld", h, m, whole, cs);
  else std::snprintf(buf, sizeof buf, "%02lld:%02lld.%02lld", m, whole, cs);
  return std::string(neg ? "-" : showSign ? "+" : "") + buf;
}

std::optional<double> parseTime(const std::string& input) {
  auto b = input.find_first_not_of(" \t\r\n");
  if (b == std::string::npos) return 0.0;
  auto e = input.find_last_not_of(" \t\r\n");
  std::string s = input.substr(b, e - b + 1);
  static const std::regex ms(R"(^(?:(\d+(?:\.\d+)?)m)?\s*(?:(\d+(?:\.\d+)?)s)?$)", std::regex::icase);
  std::smatch m;
  if (std::regex_match(s, m, ms) && (m[1].matched || m[2].matched))
    return (m[1].matched ? std::stod(m[1].str()) : 0.0) * 60 + (m[2].matched ? std::stod(m[2].str()) : 0.0);
  static const std::regex part(R"(^\d*(?:\.\d+)?$)");
  double total = 0;
  int count = 0;
  size_t start = 0;
  while (true) {
    auto colon = s.find(':', start);
    std::string p = s.substr(start, colon == std::string::npos ? std::string::npos : colon - start);
    if (++count > 3 || p.empty() || !std::regex_match(p, part)) return std::nullopt;
    total = total * 60 + std::stod(p[0] == '.' ? "0" + p : p);
    if (colon == std::string::npos) break;
    start = colon + 1;
  }
  return total;
}

double dbToGain(double db) { return db <= kSilenceDb ? 0.0 : std::pow(10.0, db / 20.0); }

std::string formatDb(double db) {
  if (db <= kSilenceDb) return "-∞ dB";
  char buf[32];
  std::snprintf(buf, sizeof buf, "%s%.1f dB", db > 0 ? "+" : "", std::round(db * 10) / 10);
  return buf;
}

double curveProgress(const std::string& curve, double t) {
  double x = std::min(1.0, std::max(0.0, t));
  if (curve == "linear") return x;
  if (curve == "fast-start") return 1 - (1 - x) * (1 - x);
  if (curve == "slow-start") return x * x;
  return x * x * (3 - 2 * x);
}

double fadeValueDb(double fromDb, double toDb, const std::string& curve, double t) {
  double a = std::max(fromDb, kSilenceDb), b = std::max(toDb, kSilenceDb);
  return a + (b - a) * curveProgress(curve, t);
}

Segment mediaSegment(const Cue& cue, double fileDur) {
  double start = std::min(std::max(0.0, cue.startTime), fileDur);
  double end = cue.endTime > 0 ? std::min(cue.endTime, fileDur) : fileDur;
  return Segment{start, std::max(start, end), std::max(0.0, end - start)};
}

// ---------- JSON: cues ----------

namespace {
const std::initializer_list<const char*> kBaseKeys = {"id", "type", "number", "name", "notes", "color", "preWait", "postWait", "continueMode", "armed", "hotkey"};

std::vector<const char*> keysFor(CueType t) {
  std::vector<const char*> k(kBaseKeys);
  auto add = [&](std::initializer_list<const char*> more) { k.insert(k.end(), more); };
  switch (t) {
    case CueType::Audio: add({"file", "fileRelative", "startTime", "endTime", "loops", "volume", "pan", "output", "fadeIn", "fadeInCurve", "fadeOut", "fadeOutCurve", "fx"}); break;
    case CueType::Video: add({"file", "fileRelative", "startTime", "endTime", "loops", "volume", "mute", "fit", "opacity", "fadeIn", "fadeOut", "layer"}); break;
    case CueType::Image: add({"file", "fileRelative", "duration", "fit", "opacity", "fadeIn", "fadeOut", "layer"}); break;
    case CueType::Fade: add({"target", "duration", "curve", "stopTargetWhenDone", "fadeVolume", "volume", "fadeOpacity", "opacity"}); break;
    case CueType::Wait: add({"duration"}); break;
    case CueType::Start: case CueType::Pause: case CueType::Goto: add({"target"}); break;
    case CueType::Stop: add({"target", "fadeTime"}); break;
    case CueType::Group: add({"mode", "children", "collapsed"}); break;
    case CueType::Broadcast: add({"action", "scene", "sceneId", "canvas", "source"}); break;
    case CueType::Memo: break;
  }
  return k;
}
} // namespace

json toJson(const Cue& c) {
  json j{{"id", c.id}, {"type", toString(c.type)}, {"number", c.number}, {"name", c.name}, {"notes", c.notes}, {"color", c.color},
         {"preWait", c.preWait}, {"postWait", c.postWait}, {"continueMode", toString(c.continueMode)}, {"armed", c.armed}, {"hotkey", c.hotkey}};
  auto target = [&]() { return c.target ? json(*c.target) : json(nullptr); };
  switch (c.type) {
    case CueType::Audio:
      j.update({{"file", c.file}, {"fileRelative", c.fileRelative}, {"startTime", c.startTime}, {"endTime", c.endTime}, {"loops", c.loops},
                {"volume", c.volume}, {"pan", c.pan}, {"output", c.output}, {"fadeIn", c.fadeIn}, {"fadeInCurve", c.fadeInCurve},
                {"fadeOut", c.fadeOut}, {"fadeOutCurve", c.fadeOutCurve}, {"fx", toJson(c.fx)}});
      break;
    case CueType::Video:
      j.update({{"file", c.file}, {"fileRelative", c.fileRelative}, {"startTime", c.startTime}, {"endTime", c.endTime}, {"loops", c.loops},
                {"volume", c.volume}, {"mute", c.mute}, {"fit", c.fit}, {"opacity", c.opacity}, {"fadeIn", c.fadeIn}, {"fadeOut", c.fadeOut}, {"layer", c.layer}});
      break;
    case CueType::Image:
      j.update({{"file", c.file}, {"fileRelative", c.fileRelative}, {"duration", c.duration}, {"fit", c.fit}, {"opacity", c.opacity},
                {"fadeIn", c.fadeIn}, {"fadeOut", c.fadeOut}, {"layer", c.layer}});
      break;
    case CueType::Fade:
      j.update({{"target", target()}, {"duration", c.duration}, {"curve", c.curve}, {"stopTargetWhenDone", c.stopTargetWhenDone},
                {"fadeVolume", c.fadeVolume}, {"volume", c.volume}, {"fadeOpacity", c.fadeOpacity}, {"opacity", c.opacity}});
      break;
    case CueType::Wait: j["duration"] = c.duration; break;
    case CueType::Start: case CueType::Pause: case CueType::Goto: j["target"] = target(); break;
    case CueType::Stop: j["target"] = target(); j["fadeTime"] = c.fadeTime; break;
    case CueType::Group: {
      json kids = json::array();
      for (auto& k : c.children) kids.push_back(toJson(k));
      j.update({{"mode", c.mode}, {"children", kids}, {"collapsed", c.collapsed}});
      break;
    }
    case CueType::Broadcast:
      j.update({{"action", c.action}, {"scene", c.scene}, {"sceneId", c.sceneId}, {"canvas", c.canvas}, {"source", c.source}});
      break;
    case CueType::Memo: break;
  }
  mergeExtra(j, c.extra);
  return j;
}

Cue cueFromJson(const json& j) {
  auto type = cueTypeFromString(str(j, "type"));
  if (!type) throw std::runtime_error("Unknown cue type: " + str(j, "type"));
  Cue c = createCue(*type);
  c.id = str(j, "id", c.id);
  if (c.id.empty()) c.id = newId();
  c.number = str(j, "number");
  c.name = str(j, "name");
  c.notes = str(j, "notes");
  c.color = str(j, "color", "none");
  c.preWait = num(j, "preWait", 0);
  c.postWait = num(j, "postWait", 0);
  c.continueMode = continueModeFromString(str(j, "continueMode", "none"));
  c.armed = boolean(j, "armed", true);
  c.hotkey = str(j, "hotkey");
  c.file = str(j, "file");
  c.fileRelative = str(j, "fileRelative");
  c.startTime = num(j, "startTime", c.startTime);
  c.endTime = num(j, "endTime", c.endTime);
  c.loops = num(j, "loops", c.loops);
  c.volume = num(j, "volume", c.volume);
  c.pan = num(j, "pan", c.pan);
  c.output = str(j, "output");
  c.fadeIn = num(j, "fadeIn", c.fadeIn);
  c.fadeOut = num(j, "fadeOut", c.fadeOut);
  c.fadeInCurve = str(j, "fadeInCurve", c.fadeInCurve);
  c.fadeOutCurve = str(j, "fadeOutCurve", c.fadeOutCurve);
  if (c.type == CueType::Audio) c.fx = fxFromJson(j.value("fx", json()));
  c.mute = boolean(j, "mute", c.mute);
  c.fit = str(j, "fit", c.fit);
  c.opacity = num(j, "opacity", c.opacity);
  c.layer = static_cast<int>(num(j, "layer", c.layer));
  c.duration = num(j, "duration", c.duration);
  if (auto it = j.find("target"); it != j.end() && it->is_string()) c.target = it->get<std::string>();
  c.curve = str(j, "curve", c.curve);
  c.stopTargetWhenDone = boolean(j, "stopTargetWhenDone", c.stopTargetWhenDone);
  c.fadeVolume = j.contains("fadeVolume") ? j["fadeVolume"] != false : true;
  c.fadeOpacity = boolean(j, "fadeOpacity", c.fadeOpacity);
  c.fadeTime = num(j, "fadeTime", c.fadeTime);
  c.mode = str(j, "mode", c.mode);
  c.collapsed = boolean(j, "collapsed", c.collapsed);
  if (c.type == CueType::Group)
    if (auto it = j.find("children"); it != j.end() && it->is_array())
      for (auto& k : *it) if (k.is_object() && cueTypeFromString(str(k, "type"))) c.children.push_back(cueFromJson(k));
  c.action = str(j, "action", c.action);
  c.scene = str(j, "scene");
  c.sceneId = str(j, "sceneId");
  c.canvas = str(j, "canvas", c.canvas);
  c.source = str(j, "source");
  // Everything the JavaScript cue had that isn't one of this type's own fields is kept as-is.
  auto known = keysFor(c.type);
  c.extra = json::object();
  for (auto it = j.begin(); it != j.end(); ++it)
    if (std::find_if(known.begin(), known.end(), [&](const char* k) { return it.key() == k; }) == known.end()) c.extra[it.key()] = it.value();
  return c;
}

// ---------- JSON: sound pad ----------

json toJson(const SoundPad& sp) {
  json banks = json::array();
  for (auto& b : sp.banks) {
    json pads = json::array();
    for (auto& p : b.pads) {
      json pj{{"id", p.id}, {"label", p.label}, {"file", p.file}, {"fileRelative", p.fileRelative}, {"color", p.color}, {"volume", p.volume},
              {"mode", p.mode}, {"retrigger", p.retrigger}, {"fadeIn", p.fadeIn}, {"fadeInCurve", p.fadeInCurve}, {"fadeOut", p.fadeOut},
              {"startTime", p.startTime}, {"endTime", p.endTime}, {"group", p.group}, {"key", p.key}, {"midi", p.midi ? *p.midi : json(nullptr)},
              {"output", p.output}, {"fx", toJson(p.fx)}};
      mergeExtra(pj, p.extra);
      pads.push_back(pj);
    }
    banks.push_back({{"id", b.id}, {"name", b.name}, {"pads", pads}});
  }
  return {{"rows", sp.rows}, {"cols", sp.cols}, {"volume", sp.volume}, {"fadeTime", sp.fadeTime}, {"secondPressStops", sp.secondPressStops}, {"banks", banks}};
}

SoundPad normalizeSoundPad(const json& j) {
  if (!j.is_object() || !j.contains("banks") || !j["banks"].is_array() || j["banks"].empty()) return createSoundPad();
  auto dim = [&](const char* k) { int v = static_cast<int>(num(j, k, 0)); return std::min(8, std::max(1, v ? v : 4)); };
  SoundPad sp;
  sp.rows = dim("rows");
  sp.cols = dim("cols");
  sp.volume = num(j, "volume", 0);
  sp.fadeTime = num(j, "fadeTime", 3);
  sp.secondPressStops = true;
  // Pads used to restart when pressed again by default; shows from before then switch to stopping.
  bool migrate = !boolean(j, "secondPressStops", false);
  int i = 0;
  for (auto& bj : j["banks"]) {
    PadBank b;
    b.id = str(bj, "id");
    if (b.id.empty()) b.id = newId();
    b.name = str(bj, "name");
    if (b.name.empty()) b.name = std::string(1, static_cast<char>('A' + i));
    const json pads = bj.is_object() && bj.contains("pads") && bj["pads"].is_array() ? bj["pads"] : json::array();
    for (int k = 0; k < sp.rows * sp.cols; ++k) {
      if (k >= static_cast<int>(pads.size()) || !pads[k].is_object()) { b.pads.push_back(createPad()); continue; }
      const json& pj = pads[k];
      Pad p = createPad();
      if (auto id = str(pj, "id"); !id.empty()) p.id = id;
      p.label = str(pj, "label");
      p.file = str(pj, "file");
      p.fileRelative = str(pj, "fileRelative");
      p.color = str(pj, "color", "none");
      p.volume = num(pj, "volume", 0);
      p.mode = str(pj, "mode", "oneshot");
      p.retrigger = str(pj, "retrigger", "stop");
      p.fadeIn = num(pj, "fadeIn", 0);
      p.fadeInCurve = str(pj, "fadeInCurve", "scurve");
      p.fadeOut = num(pj, "fadeOut", 0.05);
      p.startTime = num(pj, "startTime", 0);
      p.endTime = num(pj, "endTime", 0);
      p.group = static_cast<int>(num(pj, "group", 0));
      p.key = str(pj, "key");
      if (auto it = pj.find("midi"); it != pj.end() && it->is_object()) p.midi = *it;
      p.output = str(pj, "output");
      p.fx = fxFromJson(pj.value("fx", json()));
      p.extra = extraOf(pj, {"id", "label", "file", "fileRelative", "color", "volume", "mode", "retrigger", "fadeIn", "fadeInCurve", "fadeOut",
                             "startTime", "endTime", "group", "key", "midi", "output", "fx"});
      if (migrate && p.retrigger == "restart") p.retrigger = "stop";
      b.pads.push_back(std::move(p));
    }
    sp.banks.push_back(std::move(b));
    ++i;
  }
  return sp;
}

// ---------- JSON: playlists ----------

json toJson(const Playlists& pl) {
  json lists = json::array();
  for (auto& l : pl.lists) {
    json tracks = json::array();
    for (auto& t : l.tracks) {
      json tj{{"id", t.id}, {"file", t.file}, {"fileRelative", t.fileRelative}, {"label", t.label}, {"volume", t.volume}};
      mergeExtra(tj, t.extra);
      tracks.push_back(tj);
    }
    lists.push_back({{"id", l.id}, {"name", l.name}, {"tracks", tracks}});
  }
  return {{"volume", pl.volume}, {"crossfade", pl.crossfade}, {"curve", pl.curve}, {"loop", pl.loop}, {"shuffle", pl.shuffle},
          {"stopFade", pl.stopFade}, {"currentId", pl.currentId}, {"lists", lists}};
}

Playlists normalizePlaylists(const json& j) {
  Playlists base = createPlaylists();
  if (!j.is_object() || !j.contains("lists") || !j["lists"].is_array() || j["lists"].empty()) return base;
  Playlists out;
  int i = 0;
  for (auto& lj : j["lists"]) {
    Playlist l;
    l.id = str(lj, "id");
    if (l.id.empty()) l.id = newId();
    l.name = str(lj, "name");
    if (l.name.empty()) l.name = "Playlist " + std::to_string(i + 1);
    if (lj.is_object() && lj.contains("tracks") && lj["tracks"].is_array())
      for (auto& tj : lj["tracks"]) {
        if (!tj.is_object() || (str(tj, "file").empty() && str(tj, "fileRelative").empty())) continue;
        PlaylistTrack t = createPlaylistTrack(str(tj, "file"));
        if (auto id = str(tj, "id"); !id.empty()) t.id = id;
        t.fileRelative = str(tj, "fileRelative");
        t.label = str(tj, "label");
        t.volume = clampNum(tj, "volume", 0, kSilenceDb, 12);
        t.extra = extraOf(tj, {"id", "file", "fileRelative", "label", "volume"});
        l.tracks.push_back(std::move(t));
      }
    out.lists.push_back(std::move(l));
    ++i;
  }
  out.volume = clampNum(j, "volume", 0, kSilenceDb, 12);
  out.crossfade = clampNum(j, "crossfade", base.crossfade, 0, 30);
  auto curve = str(j, "curve");
  out.curve = (curve == "scurve" || curve == "linear" || curve == "fast-start" || curve == "slow-start") ? curve : "scurve";
  out.loop = !(j.contains("loop") && j["loop"] == false);
  out.shuffle = boolean(j, "shuffle", false);
  out.stopFade = clampNum(j, "stopFade", base.stopFade, 0, 30);
  auto cur = str(j, "currentId");
  out.currentId = std::any_of(out.lists.begin(), out.lists.end(), [&](auto& l) { return l.id == cur; }) ? cur : out.lists[0].id;
  return out;
}

// ---------- show files ----------

std::string serializeShow(const Show& show, const std::string& showPath,
                          const std::function<std::string(const std::string&, const std::string&)>& relativeFn) {
  json lists = json::array();
  for (auto& l : show.cueLists) {
    std::vector<Cue> cues = l.cues;
    if (!showPath.empty() && relativeFn)
      walkCues(cues, [&](Cue& c, int, Cue*) { if (isMedia(c.type) && !c.file.empty()) c.fileRelative = relativeFn(showPath, c.file); return true; });
    json cj = json::array();
    for (auto& c : cues) cj.push_back(toJson(c));
    json lj{{"id", l.id}, {"name", l.name}, {"cues", cj}};
    mergeExtra(lj, l.extra);
    lists.push_back(lj);
  }
  json out{{"format", kShowFormat}, {"version", kShowVersion}, {"settings", show.settings}, {"cueLists", lists},
           {"soundPad", toJson(show.soundPad)}, {"playlists", toJson(show.playlists)}};
  return out.dump(2);
}

Show deserializeShow(const std::string& text) {
  json data;
  try { data = json::parse(text); } catch (const json::exception&) { throw std::runtime_error("This file is not a Cue Stream show."); }
  if (!data.is_object() || str(data, "format") != kShowFormat) throw std::runtime_error("This file is not a Cue Stream show.");
  if (!data.contains("version") || !data["version"].is_number() || data["version"].get<double>() > kShowVersion)
    throw std::runtime_error("This show was saved by a newer version of Cue Stream.");
  Show show = createShow();
  if (data.contains("settings") && data["settings"].is_object()) show.settings.update(data["settings"]);
  show.cueLists.clear();
  if (data.contains("cueLists") && data["cueLists"].is_array())
    for (auto& lj : data["cueLists"]) {
      CueList l;
      l.id = str(lj, "id");
      if (l.id.empty()) l.id = newId();
      l.name = str(lj, "name", "Cue List");
      if (l.name.empty()) l.name = "Cue List";
      if (lj.contains("cues") && lj["cues"].is_array())
        for (auto& c : lj["cues"]) if (c.is_object() && cueTypeFromString(str(c, "type"))) l.cues.push_back(cueFromJson(c));
      l.extra = extraOf(lj, {"id", "name", "cues"});
      show.cueLists.push_back(std::move(l));
    }
  if (show.cueLists.empty()) show.cueLists.push_back(createCueList());
  show.soundPad = normalizeSoundPad(data.value("soundPad", json()));
  show.playlists = normalizePlaylists(data.value("playlists", json()));
  return show;
}

} // namespace cs
