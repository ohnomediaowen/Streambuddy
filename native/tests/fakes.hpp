// A fake media backend and clock for the show-logic tests (the same fakes the JavaScript tests use).
#pragma once

#include "cuestream/media.hpp"

#include <cmath>
#include <functional>
#include <optional>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace cs::test {

struct LogEntry { std::string what, id; double value = 0; };

class FakeHandle : public MediaHandle {
public:
  FakeHandle(std::string id, std::vector<LogEntry>& log, double volume, bool video) : id_(std::move(id)), log_(log), volume(volume), video_(video) {}
  void stop(double fade, bool = false) override { stopped = true; stopFade = fade; log_.push_back({"stop", id_, fade}); }
  void pause(double) override { log_.push_back({"pause", id_}); }
  void resume() override { log_.push_back({"resume", id_}); }
  void setVolumeNow(double db) override { volume = db; }
  void rampVolume(const std::vector<double>& values, double dur) override {
    volume = values.back();
    rampDur = dur;
    rampFirst = values.front();
    ramps.push_back({values.front(), values.back(), dur});
  }
  void setOpacityNow(double v) override { opacity = v; }
  void rampOpacity(const std::vector<double>& values, double) override { opacity = values.back(); }
  void seek(double t) override { log_.push_back({"seek", id_, t}); }
  void* videoSource() override { return video_ ? this : nullptr; }

  bool stopped = false;
  double stopFade = -1;
  double volume = 0, opacity = 1;
  std::optional<double> rampDur;
  double rampFirst = 0;
  struct Ramp { double first, last, dur; };
  std::vector<Ramp> ramps;
  std::string id_;

private:
  std::vector<LogEntry>& log_;
  bool video_;
};

// Durations come from `duration(cue)`; nullopt means "not loaded yet" (then loading succeeds at once).
class FakeBackend : public MediaBackend {
public:
  std::function<std::optional<double>(const Cue&)> duration = [](const Cue& c) -> std::optional<double> { return c.file.empty() ? std::nullopt : std::optional<double>(10); };
  std::function<std::string(const Cue&)> idOf = [](const Cue& c) { return c.id.empty() ? c.file : c.id; };
  std::vector<LogEntry> log;
  std::map<std::string, std::shared_ptr<FakeHandle>> handles;
  std::vector<std::shared_ptr<FakeHandle>> all;

  std::optional<double> getDuration(const Cue& cue) override { return duration(cue); }
  void ensureLoaded(const Cue&, std::function<void(std::optional<std::string>)> done) override { done(std::nullopt); }
  std::shared_ptr<MediaHandle> play(const Cue& cue, const PlayOptions& o) override {
    auto id = idOf(cue);
    log.push_back({"play", id, std::round(o.offset * 1000) / 1000});
    auto h = std::make_shared<FakeHandle>(id, log, o.volumeDb, isVideo(cue));
    handles[id] = h;
    all.push_back(h);
    return h;
  }
  std::vector<std::string> plays() const {
    std::vector<std::string> out;
    for (auto& l : log) if (l.what == "play") out.push_back(l.id);
    return out;
  }
  bool logged(const std::string& what) const {
    for (auto& l : log) if (l.what == what) return true;
    return false;
  }
};

} // namespace cs::test
