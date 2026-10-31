#include "main_window.hpp"

#include <QAction>
#include <QApplication>
#include <QColor>
#include <QFont>
#include <QSignalBlocker>
#include <QTreeWidgetItemIterator>
#include <QFile>
#include <QFileDialog>
#include <QFileInfo>
#include <QHBoxLayout>
#include <QHeaderView>
#include <QKeySequence>
#include <QLabel>
#include <QMenuBar>
#include <QMessageBox>
#include <QPushButton>
#include <QShortcut>
#include <QStatusBar>
#include <QTabBar>
#include <QTimer>
#include <QTreeWidget>
#include <QVBoxLayout>

#include <cmath>

namespace cs::app {

namespace {
enum Column { ColNumber, ColName, ColTarget, ColPreWait, ColAction, ColPostWait, ColState, ColCount };
constexpr int kIdRole = Qt::UserRole + 1;

QString q(const std::string& s) { return QString::fromStdString(s); }

QString timeOrBlank(double secs) { return secs > 0 ? q(formatTime(secs)) : QString(); }

QString continueText(ContinueMode m) {
  switch (m) {
    case ContinueMode::AutoContinue: return QStringLiteral("→ auto-continue");
    case ContinueMode::AutoFollow: return QStringLiteral("↓ auto-follow");
    default: return {};
  }
}

QString targetText(const Cue& c, Show& show) {
  if (isMedia(c.type)) return q(basename(c.file));
  if (c.target) {
    if (auto loc = findCue(show, *c.target)) {
      const Cue& t = *loc->cue;
      return t.number.empty() ? q(t.name.empty() ? defaultCueName(t, &show) : t.name) : QStringLiteral("Q") + q(t.number);
    }
    return QStringLiteral("(missing)");
  }
  return {};
}

QString actionText(const Cue& c) {
  switch (c.type) {
    case CueType::Wait: case CueType::Fade: return timeOrBlank(c.duration);
    case CueType::Image: return c.duration > 0 ? q(formatTime(c.duration)) : QStringLiteral("hold");
    case CueType::Group: return c.mode == "sequence" ? QStringLiteral("sequence") : QStringLiteral("parallel");
    default: return {};
  }
}
} // namespace

MainWindow::MainWindow(QWidget* parent) : QMainWindow(parent) {
  clock_.start();
  buildUi();
  buildMenus();
  setShow(createShow(), {});
  ticker_ = new QTimer(this);
  ticker_->setTimerType(Qt::PreciseTimer);
  connect(ticker_, &QTimer::timeout, this, &MainWindow::tick);
  ticker_->start(5);
}

void MainWindow::buildUi() {
  setWindowTitle(QStringLiteral("Cue Stream"));
  resize(1180, 720);
  auto* central = new QWidget(this);
  auto* v = new QVBoxLayout(central);
  v->setContentsMargins(10, 10, 10, 6);

  auto* top = new QHBoxLayout;
  auto* stop = new QPushButton(QStringLiteral("STOP\nEsc"), central);
  stop->setObjectName("stop");
  stop->setMinimumSize(130, 90);
  goButton_ = new QPushButton(QStringLiteral("GO"), central);
  goButton_->setObjectName("go");
  goButton_->setMinimumSize(240, 90);
  nextLabel_ = new QLabel(central);
  nextLabel_->setObjectName("next");
  nextLabel_->setWordWrap(true);
  top->addWidget(stop);
  top->addWidget(goButton_);
  top->addWidget(nextLabel_, 1);
  v->addLayout(top);

  lists_ = new QTabBar(central);
  lists_->setExpanding(false);
  v->addWidget(lists_);

  cues_ = new QTreeWidget(central);
  cues_->setColumnCount(ColCount);
  cues_->setHeaderLabels({"Q", "Name", "Target / file", "Pre-wait", "Action", "Post-wait", ""});
  cues_->setRootIsDecorated(true);
  cues_->setUniformRowHeights(true);
  cues_->setAlternatingRowColors(false);
  cues_->header()->setStretchLastSection(false);
  cues_->header()->setSectionResizeMode(ColName, QHeaderView::Stretch);
  cues_->setColumnWidth(ColNumber, 60);
  cues_->setColumnWidth(ColTarget, 220);
  cues_->setColumnWidth(ColState, 190);
  v->addWidget(cues_, 1);
  setCentralWidget(central);

  status_ = new QLabel(this);
  statusBar()->addWidget(status_, 1);

  connect(goButton_, &QPushButton::clicked, this, &MainWindow::go);
  connect(stop, &QPushButton::clicked, this, &MainWindow::stopAll);
  connect(lists_, &QTabBar::currentChanged, this, [this] { rebuildList(); });
  // Clicking a top-level cue moves the playhead there, like the Electron app.
  connect(cues_, &QTreeWidget::itemClicked, this, [this](QTreeWidgetItem* item) {
    if (!item || item->parent() || !currentList()) return;
    engine_->setPlayhead(currentList()->id, item->data(0, kIdRole).toString().toStdString());
    refreshStatus();
  });

  auto* goKey = new QShortcut(QKeySequence(Qt::Key_Space), this);
  goKey->setContext(Qt::ApplicationShortcut);
  connect(goKey, &QShortcut::activated, this, &MainWindow::go);
  auto* stopKey = new QShortcut(QKeySequence(Qt::Key_Escape), this);
  stopKey->setContext(Qt::ApplicationShortcut);
  connect(stopKey, &QShortcut::activated, this, &MainWindow::stopAll);

  setStyleSheet(R"(
    QWidget { background: #13161d; color: #e7eaf0; font-size: 13px; }
    QPushButton#go { background: #1f8a4c; border: 0; border-radius: 10px; font-size: 40px; font-weight: 800; }
    QPushButton#go:disabled { background: #22262f; color: #5b6272; }
    QPushButton#stop { background: #d64545; border: 0; border-radius: 10px; font-size: 22px; font-weight: 800; }
    QLabel#next { font-size: 20px; padding-left: 14px; }
    QTabBar::tab { background: #1b1f28; padding: 6px 14px; border-radius: 6px; margin-right: 4px; }
    QTabBar::tab:selected { background: #2b3242; }
    QTreeWidget { background: #161a22; border: 1px solid #262c38; }
    QTreeWidget::item { height: 24px; }
    QTreeWidget::item:selected { background: #24324a; }
    QHeaderView::section { background: #1b1f28; color: #9aa3b4; border: 0; padding: 4px; }
    QStatusBar { color: #9aa3b4; }
  )");
}

void MainWindow::buildMenus() {
  auto* file = menuBar()->addMenu(QStringLiteral("&File"));
  file->addAction(QStringLiteral("&New Show"), QKeySequence::New, this, &MainWindow::newShow);
  file->addAction(QStringLiteral("&Open Show…"), QKeySequence::Open, this, &MainWindow::chooseShow);
  file->addAction(QStringLiteral("Save Show &As…"), QKeySequence::SaveAs, this, &MainWindow::saveShowAs);
  file->addSeparator();
  file->addAction(QStringLiteral("&Quit"), QKeySequence::Quit, qApp, &QApplication::quit);
  auto* play = menuBar()->addMenu(QStringLiteral("&Playback"));
  play->addAction(QStringLiteral("GO"), this, &MainWindow::go);
  play->addAction(QStringLiteral("Stop All"), this, &MainWindow::stopAll);
  play->addAction(QStringLiteral("Pause All"), this, [this] { engine_->pauseAll(); });
  play->addAction(QStringLiteral("Resume All"), this, [this] { engine_->resumeAll(); });
}

void MainWindow::setShow(Show show, const QString& path) {
  if (engine_) engine_->stopAll();
  show_ = std::move(show);
  path_ = path;
  engine_ = std::make_unique<Engine>(backend_, [this] { return clock_.nsecsElapsed() / 1e9; }, [this]() -> Show& { return show_; });
  engine_->onBroadcast = [this](const Cue& c) { flash(QStringLiteral("Broadcast cue: ") + q(broadcastSummary(c)) + QStringLiteral(" (the studio arrives in a later stage)")); };
  engine_->on([this](const std::string& kind, const std::string& data) {
    if (kind == "error") flash(q(data));
  });
  engine_->initPlayheads();
  QSignalBlocker block(lists_);
  while (lists_->count()) lists_->removeTab(0);
  for (auto& l : show_.cueLists) lists_->addTab(q(l.name));
  lists_->setCurrentIndex(0);
  setWindowTitle((path.isEmpty() ? QStringLiteral("Untitled show") : QFileInfo(path).completeBaseName()) + QStringLiteral(" — Cue Stream"));
  rebuildList();
}

void MainWindow::newShow() { setShow(createShow(), {}); }

void MainWindow::chooseShow() {
  auto path = QFileDialog::getOpenFileName(this, QStringLiteral("Open Show"), {}, QStringLiteral("Cue Stream shows (*.cueline);;All files (*)"));
  if (!path.isEmpty()) openShow(path);
}

bool MainWindow::openShow(const QString& path) {
  QFile f(path);
  if (!f.open(QIODevice::ReadOnly)) {
    QMessageBox::warning(this, QStringLiteral("Open Show"), QStringLiteral("Couldn’t open %1.").arg(path));
    return false;
  }
  try {
    setShow(deserializeShow(f.readAll().toStdString()), path);
    return true;
  } catch (const std::exception& e) {
    QMessageBox::warning(this, QStringLiteral("Open Show"), QString::fromUtf8(e.what()));
    return false;
  }
}

void MainWindow::saveShowAs() {
  auto path = QFileDialog::getSaveFileName(this, QStringLiteral("Save Show"), path_, QStringLiteral("Cue Stream shows (*.cueline)"));
  if (path.isEmpty()) return;
  if (!path.endsWith(QStringLiteral(".cueline"))) path += QStringLiteral(".cueline");
  QFile f(path);
  if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
    QMessageBox::warning(this, QStringLiteral("Save Show"), QStringLiteral("Couldn’t save to %1.").arg(path));
    return;
  }
  f.write(QByteArray::fromStdString(serializeShow(show_)));
  path_ = path;
  setWindowTitle(QFileInfo(path).completeBaseName() + QStringLiteral(" — Cue Stream"));
}

const CueList* MainWindow::currentList() const {
  int i = lists_->currentIndex();
  if (i < 0 || i >= static_cast<int>(show_.cueLists.size())) return nullptr;
  return &show_.cueLists[static_cast<size_t>(i)];
}

void MainWindow::addRows(QTreeWidgetItem* parent, std::vector<Cue>& cues) {
  for (auto& c : cues) {
    auto* item = parent ? new QTreeWidgetItem(parent) : new QTreeWidgetItem(cues_);
    item->setData(0, kIdRole, q(c.id));
    item->setText(ColNumber, q(c.number));
    item->setText(ColName, q(c.name.empty() ? defaultCueName(c, &show_) : c.name) + (c.armed ? QString() : QStringLiteral("  (disarmed)")));
    item->setText(ColTarget, targetText(c, show_));
    item->setText(ColPreWait, timeOrBlank(c.preWait));
    item->setText(ColAction, actionText(c));
    item->setText(ColPostWait, c.postWait > 0 ? q(formatTime(c.postWait)) : continueText(c.continueMode));
    if (!c.notes.empty()) item->setToolTip(ColName, q(c.notes));
    if (c.type == CueType::Group) {
      addRows(item, c.children);
      item->setExpanded(!c.collapsed);
    }
  }
}

void MainWindow::rebuildList() {
  cues_->clear();
  if (auto* list = currentList()) addRows(nullptr, const_cast<CueList*>(list)->cues);
  refreshStatus();
}

void MainWindow::go() {
  auto* list = currentList();
  if (!list) return;
  engine_->go(list->id);
  refreshStatus();
}

void MainWindow::stopAll() {
  engine_->stopAll();
  refreshStatus();
}

void MainWindow::tick() {
  engine_->tick();
  static int frame = 0;
  if (++frame % 6 == 0) refreshStatus(); // ~33 times a second
}

void MainWindow::refreshStatus() {
  auto* list = currentList();
  auto head = list ? engine_->getPlayhead(list->id) : std::nullopt;
  QTreeWidgetItemIterator it(cues_);
  while (*it) {
    auto* item = *it;
    auto id = item->data(0, kIdRole).toString().toStdString();
    bool isHead = head && *head == id;
    QFont font = item->font(ColName);
    font.setBold(isHead);
    for (int c = 0; c < ColCount; ++c) {
      item->setFont(c, font);
      item->setBackground(c, isHead ? QColor(36, 50, 74) : QColor(0, 0, 0, 0));
    }
    QString state;
    if (auto st = engine_->status(id)) {
      if (st->error) state = QStringLiteral("⚠ ") + q(*st->error);
      else if (st->paused) state = QStringLiteral("❚❚ paused");
      else if (st->phase == Phase::PreWait) state = QStringLiteral("pre-wait ") + q(formatTime(st->preWaitElapsed));
      else if (st->remaining && std::isfinite(*st->remaining)) state = QStringLiteral("▶ ") + q(formatTime(*st->remaining)) + QStringLiteral(" left");
      else state = QStringLiteral("▶ running");
      item->setForeground(ColState, st->error ? QColor(240, 166, 58) : QColor(47, 191, 113));
    }
    item->setText(ColState, state);
    ++it;
  }
  if (head) {
    if (auto loc = findCue(show_, *head)) {
      const Cue& c = *loc->cue;
      nextLabel_->setText(QStringLiteral("<span style='color:#9aa3b4'>Next</span>&nbsp;&nbsp;<b>%1</b>&nbsp;&nbsp;%2")
                              .arg(c.number.empty() ? QString() : QStringLiteral("Q") + q(c.number),
                                   (c.name.empty() ? q(defaultCueName(c, &show_)) : q(c.name)).toHtmlEscaped()));
    }
  } else {
    nextLabel_->setText(QStringLiteral("<span style='color:#9aa3b4'>End of cue list</span>"));
  }
  goButton_->setEnabled(head.has_value());
  int running = static_cast<int>(engine_->activeRuns().size());
  if (status_->property("flashUntil").toLongLong() < clock_.elapsed())
    status_->setText(QStringLiteral("%1 cues · %2 running").arg(allCues(show_).size()).arg(running));
}

void MainWindow::flash(const QString& text) {
  status_->setText(text);
  status_->setProperty("flashUntil", static_cast<qlonglong>(clock_.elapsed() + 4000));
}

} // namespace cs::app
