#include "main_window.hpp"

#include <QApplication>
#include <QStringList>

int main(int argc, char** argv) {
  QApplication app(argc, argv);
  QApplication::setApplicationName(QStringLiteral("Cue Stream"));
  QApplication::setOrganizationName(QStringLiteral("ohnomedia"));
  QApplication::setApplicationVersion(QStringLiteral(CS_VERSION));

  cs::app::MainWindow window;
  // A show file given on the command line (or by double-clicking it) opens straight away.
  const QStringList args = QApplication::arguments();
  for (int i = 1; i < args.size(); ++i)
    if (args[i].endsWith(QStringLiteral(".cueline"), Qt::CaseInsensitive)) { window.openShow(args[i]); break; }
  window.show();
  return QApplication::exec();
}
