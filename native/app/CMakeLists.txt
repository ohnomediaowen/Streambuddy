find_package(Qt6 6.5 REQUIRED COMPONENTS Widgets)
qt_standard_project_setup()

qt_add_executable(CueStream WIN32 MACOSX_BUNDLE
  main.cpp
  main_window.cpp
  main_window.hpp
  silent_backend.hpp
)
target_link_libraries(CueStream PRIVATE CueStream::core Qt6::Widgets)
target_compile_definitions(CueStream PRIVATE CS_VERSION="${PROJECT_VERSION}")
set_target_properties(CueStream PROPERTIES
  OUTPUT_NAME CueStream # no space: Qt's deploy tools can't take one; the bundle and folder get the full name
  MACOSX_BUNDLE_GUI_IDENTIFIER com.ohnomedia.cuestream.native
  MACOSX_BUNDLE_BUNDLE_NAME "Cue Stream"
  MACOSX_BUNDLE_BUNDLE_VERSION ${PROJECT_VERSION}
  MACOSX_BUNDLE_SHORT_VERSION_STRING ${PROJECT_VERSION}
)

# Windows: the app and its Qt DLLs go in bin/ (where Qt's deploy step puts them); macOS: the .app bundle.
include(GNUInstallDirs)
install(TARGETS CueStream BUNDLE DESTINATION . RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
qt_generate_deploy_app_script(TARGET CueStream OUTPUT_SCRIPT deploy_script NO_UNSUPPORTED_PLATFORM_ERROR)
install(SCRIPT ${deploy_script})
