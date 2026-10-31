cmake_minimum_required(VERSION 3.24)
project(CueStream VERSION 3.0.0 LANGUAGES CXX)

# Cue Stream, native edition. See PLAN.md for the architecture and the stages.
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(CS_BUILD_TESTS "Build the core tests" ON)
option(CS_BUILD_APP "Build the Qt app (needs Qt 6)" ON)

if(MSVC)
  add_compile_options(/W4 /permissive- /utf-8 /EHsc)
else()
  add_compile_options(-Wall -Wextra -Wpedantic)
endif()

# ---------- core: show logic, no UI or media dependencies ----------
add_library(cuestream_core
  core/src/model.cpp
  core/src/engine.cpp
  core/src/pad_player.cpp
  core/src/playlist_player.cpp
)
target_include_directories(cuestream_core PUBLIC core/include)
target_include_directories(cuestream_core SYSTEM PUBLIC third_party)
add_library(CueStream::core ALIAS cuestream_core)

# ---------- tests ----------
if(CS_BUILD_TESTS)
  include(FetchContent)
  FetchContent_Declare(Catch2
    GIT_REPOSITORY https://github.com/catchorg/Catch2.git
    GIT_TAG v3.7.1
    GIT_SHALLOW TRUE)
  FetchContent_MakeAvailable(Catch2)
  add_executable(cuestream_tests
    tests/model_test.cpp
    tests/engine_test.cpp
    tests/pad_test.cpp
    tests/playlist_test.cpp
  )
  target_link_libraries(cuestream_tests PRIVATE CueStream::core Catch2::Catch2WithMain)
  target_compile_definitions(cuestream_tests PRIVATE CS_FIXTURES="${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures")
  enable_testing()
  include(CTest)
  include(Catch)
  catch_discover_tests(cuestream_tests)
endif()

# ---------- app ----------
if(CS_BUILD_APP)
  add_subdirectory(app)
endif()
