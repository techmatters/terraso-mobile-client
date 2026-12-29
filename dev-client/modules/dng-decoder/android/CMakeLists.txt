project(DngDecoder)
cmake_minimum_required(VERSION 3.9.0)

set(PACKAGE_NAME DngDecoder)
set(CMAKE_VERBOSE_MAKEFILE ON)
set(CMAKE_CXX_STANDARD 20)

# The C++ colour core (TIFF parse, demosaic, colour pipeline, median-cut) lives
# in the standalone native-color-core repo, pinned by dev-client/native-core.version
# and pulled into dev-client/vendor by scripts/fetch-native-core.sh.
#   - normal build: link the prebuilt per-ABI libcolorcore.a (no core compile)
#   - local core dev: drop a source checkout at vendor/native-color-core/cpp
#     (or set NATIVE_CORE_SRC=1 so the fetch skips) and it compiles from source
set(VENDOR ${CMAKE_SOURCE_DIR}/../../../vendor/native-color-core)

if(EXISTS ${VENDOR}/android/${ANDROID_ABI}/libcolorcore.a)
  message(STATUS "DngDecoder: linking prebuilt native-color-core (${ANDROID_ABI})")
  add_library(colorcore STATIC IMPORTED)
  set_target_properties(colorcore PROPERTIES IMPORTED_LOCATION
          ${VENDOR}/android/${ANDROID_ABI}/libcolorcore.a)
  set(CORE_INCLUDE ${VENDOR}/include)
else()
  file(GLOB ENGINE_SOURCES ${VENDOR}/cpp/*.cpp)
  if(NOT ENGINE_SOURCES)
    message(FATAL_ERROR
      "native-color-core: no prebuilt for ${ANDROID_ABI} at ${VENDOR}/android/${ANDROID_ABI} "
      "and no source at ${VENDOR}/cpp. Run dev-client/scripts/fetch-native-core.sh, "
      "or add a source checkout for local core development.")
  endif()
  message(STATUS "DngDecoder: compiling native-color-core from source")
  add_library(colorcore STATIC ${ENGINE_SOURCES})
  set(CORE_INCLUDE ${VENDOR}/cpp)
endif()

add_library(${PACKAGE_NAME} SHARED
        src/main/cpp/cpp-adapter.cpp
        src/main/cpp/DngDecoderJni.cpp
)

include(${CMAKE_SOURCE_DIR}/../nitrogen/generated/android/DngDecoder+autolinking.cmake)

include_directories(
        "src/main/cpp"
        ${CORE_INCLUDE}
)

find_library(LOG_LIB log)

target_link_libraries(
        ${PACKAGE_NAME}
        colorcore
        ${LOG_LIB}
        android
)
