// Show data model: cues, cue lists, sound pad, playlists, and the .cueline file format.
// A port of src/show/model.js. Files written by the Electron app load here and the other way
// round; keys this version doesn't know are kept and written back unchanged.
#pragma once

#include <nlohmann/json.hpp>

#include <functional>
#include <optional>
#include <string>
#include <vector>

namespace cs {

using json = nlohmann::json;

inline constexpr const char* kShowFormat = "cueline-show";
inline constexpr int kShowVersion = 1;
inline constexpr double kSilenceDb = -60.0;
inline constexpr double kInfinity = std::numeric_limits<double>::infinity();

enum class CueType { Audio, Video, Image, Fade, Wait, Start, Stop, Pause, Goto, Group, Memo, Broadcast };
enum class ContinueMode { None, AutoContinue, AutoFollow };

std::optional<CueType> cueTypeFromString(const std::string& s);
const char* toString(CueType t);
const char* label(CueType t);
const char* toString(ContinueMode m);
ContinueMode continueModeFromString(const std::string& s);  // unknown -> None

bool isMedia(CueType t);   // audio, video, image
bool isVisual(CueType t);  // video, image
bool hasDuration(CueType t);
bool needsTarget(CueType t);

// Which cue type an imported or dropped file becomes (by extension).
std::optional<CueType> cueTypeForFile(const std::string& path);
bool isAudioFile(const std::string& path);
bool isVideoFile(const std::string& path);
bool isImageFile(const std::string& path);

// ---------- per-track EQ and dynamics (src/show/fx.js) ----------

struct EqBand { bool on = true; double freq = 1000; double gain = 0; double q = 1; };
struct Fx {
  bool enabled = false;
  EqBand hpf{false, 80, 0, 1};
  EqBand low{true, 120, 0, 1};
  EqBand mid1{true, 500, 0, 1};
  EqBand mid2{true, 2500, 0, 1};
  EqBand high{true, 8000, 0, 1};
  struct { bool on = false; double threshold = -24, ratio = 3, attack = 0.01, release = 0.25, knee = 6, makeup = 0; } comp;
  struct { bool on = false; double ceiling = -1; } limit;
};
json toJson(const Fx& fx);
Fx fxFromJson(const json& j);  // fills in anything missing, like normalizeFx

// ---------- cues ----------

// One flat struct for every cue type, like the JavaScript objects: each type uses its own fields.
struct Cue {
  std::string id;
  CueType type = CueType::Memo;
  std::string number, name, notes, color = "none";
  double preWait = 0, postWait = 0;
  ContinueMode continueMode = ContinueMode::None;
  bool armed = true;
  std::string hotkey;

  // media (audio, video, image)
  std::string file, fileRelative;
  double startTime = 0, endTime = 0;
  double loops = 1;  // 0 = loop forever
  double volume = 0; // dB (also: fade cue target level)
  double pan = 0;
  std::string output;
  double fadeIn = 0, fadeOut = 0;
  std::string fadeInCurve = "scurve", fadeOutCurve = "scurve";
  Fx fx;
  bool mute = false;
  // visual (video, image)
  std::string fit = "contain";
  double opacity = 1; // also: fade cue target opacity
  int layer = 1;
  double duration = 0; // image hold time (0 = until stopped), wait/fade length

  // fade, start, stop, pause, goto
  std::optional<std::string> target;
  std::string curve = "scurve";
  bool stopTargetWhenDone = true, fadeVolume = true, fadeOpacity = false;
  double fadeTime = 0; // stop

  // group
  std::string mode = "parallel"; // or "sequence"
  std::vector<Cue> children;
  bool collapsed = false;

  // broadcast
  std::string action = "scene", scene, sceneId, canvas = "both", source;

  json extra = json::object(); // keys from newer versions, written back unchanged
};

struct CueList {
  std::string id;
  std::string name = "Main Cue List";
  std::vector<Cue> cues;
  json extra = json::object();
};

// ---------- sound pad ----------

struct MidiBinding { std::string type; int num = 0; int ch = 0; json raw; };

struct Pad {
  std::string id, label, file, fileRelative, color = "none";
  double volume = 0;
  std::string mode = "oneshot";   // oneshot | loop | hold | toggle
  std::string retrigger = "stop"; // restart | stop | overlap
  double fadeIn = 0; std::string fadeInCurve = "scurve";
  double fadeOut = 0.05;
  double startTime = 0, endTime = 0;
  int group = 0;
  std::string key;
  std::optional<json> midi;
  std::string output;
  Fx fx;
  json extra = json::object();
};

struct PadBank { std::string id, name; std::vector<Pad> pads; };

struct SoundPad {
  int rows = 4, cols = 4;
  double volume = 0, fadeTime = 3;
  bool secondPressStops = true;
  std::vector<PadBank> banks;
};

// ---------- playlists ----------

struct PlaylistTrack { std::string id, file, fileRelative, label; double volume = 0; json extra = json::object(); };
struct Playlist { std::string id, name = "Playlist"; std::vector<PlaylistTrack> tracks; };
struct Playlists {
  double volume = 0, crossfade = 3;
  std::string curve = "scurve";
  bool loop = true, shuffle = false;
  double stopFade = 2;
  std::string currentId;
  std::vector<Playlist> lists;
};

struct Show {
  json settings = json::object();
  std::vector<CueList> cueLists;
  SoundPad soundPad;
  Playlists playlists;
};

// ---------- creation ----------

std::string newId();
Cue createCue(CueType type);
CueList createCueList(const std::string& name = "Main Cue List");
Show createShow();
Pad createPad();
PadBank createPadBank(const std::string& name, int count);
SoundPad createSoundPad(int rows = 4, int cols = 4);
void resizePadGrid(SoundPad& sp, int rows, int cols);
PlaylistTrack createPlaylistTrack(const std::string& file = "");
Playlist createPlaylist(const std::string& name = "Playlist");
Playlists createPlaylists();

std::vector<Pad*> allPads(SoundPad& sp);
std::vector<PlaylistTrack*> allTracks(Playlists& pl);

// ---------- tree helpers ----------

struct CueLocation {
  Cue* cue = nullptr;
  std::vector<Cue>* siblings = nullptr;
  size_t index = 0;
  int depth = 0;
  Cue* parent = nullptr;
  CueList* list = nullptr;
};

// Calls fn(cue, depth, parent) depth first; return false from fn to stop.
bool walkCues(std::vector<Cue>& cues, const std::function<bool(Cue&, int, Cue*)>& fn, int depth = 0, Cue* parent = nullptr);
std::vector<Cue*> allCues(Show& show);
std::optional<CueLocation> findCue(Show& show, const std::string& id);
bool isDescendant(const Cue& group, const std::string& id);
std::optional<Cue> removeCue(Show& show, const std::string& id);
std::vector<Cue> reidCues(const std::vector<Cue>& cues); // paste/duplicate: fresh ids, internal targets remapped

// ---------- numbering, names, time ----------

std::string nextCueNumber(Show& show, const std::string& afterNumber, double step = 1);
std::string defaultCueName(const Cue& cue, Show* show);
std::string broadcastSummary(const Cue& cue);
std::string basename(const std::string& path);
std::string formatTime(double sec, bool showSign = false);
std::optional<double> parseTime(const std::string& input);
double dbToGain(double db);
std::string formatDb(double db);
double curveProgress(const std::string& curve, double t);
double fadeValueDb(double fromDb, double toDb, const std::string& curve, double t);

struct Segment { double start = 0, end = 0, length = 0; };
Segment mediaSegment(const Cue& cue, double fileDuration);

// ---------- files ----------

json toJson(const Cue& c);
Cue cueFromJson(const json& j); // like normalizeCues for one cue (throws on unknown type)
json toJson(const SoundPad& sp);
SoundPad normalizeSoundPad(const json& j);
json toJson(const Playlists& pl);
Playlists normalizePlaylists(const json& j);

// relativeFn(showPath, file) -> path stored as fileRelative, when given.
std::string serializeShow(const Show& show, const std::string& showPath = "",
                          const std::function<std::string(const std::string&, const std::string&)>& relativeFn = nullptr);
Show deserializeShow(const std::string& text); // throws std::runtime_error with a user-facing message

} // namespace cs
