// Stage 1 window: open a .cueline show, see its cue lists, and run them with GO and Stop.
#pragma once

#include "cuestream/engine.hpp"
#include "cuestream/model.hpp"
#include "silent_backend.hpp"

#include <QElapsedTimer>
#include <QMainWindow>

#include <memory>

class QLabel;
class QPushButton;
class QTabBar;
class QTimer;
class QTreeWidget;
class QTreeWidgetItem;

namespace cs::app {

class MainWindow : public QMainWindow {
  Q_OBJECT
public:
  explicit MainWindow(QWidget* parent = nullptr);
  bool openShow(const QString& path);

private:
  void buildUi();
  void buildMenus();
  void newShow();
  void chooseShow();
  void saveShowAs();
  void go();
  void stopAll();
  void tick();
  void rebuildList();
  void refreshStatus();
  void addRows(QTreeWidgetItem* parent, std::vector<Cue>& cues);
  const CueList* currentList() const;
  void setShow(Show show, const QString& path);
  void flash(const QString& text);

  Show show_;
  QString path_;
  SilentBackend backend_;
  std::unique_ptr<Engine> engine_;
  QElapsedTimer clock_;
  QTimer* ticker_ = nullptr;

  QTabBar* lists_ = nullptr;
  QTreeWidget* cues_ = nullptr;
  QPushButton* goButton_ = nullptr;
  QLabel* nextLabel_ = nullptr;
  QLabel* status_ = nullptr;
};

} // namespace cs::app
