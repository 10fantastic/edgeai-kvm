cmake_minimum_required(VERSION 3.16)
project(ipkvm LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(POLICY CMP0167)
    cmake_policy(SET CMP0167 NEW)
endif()

find_package(Boost REQUIRED OPTIONAL_COMPONENTS system)
if(TARGET Boost::system)
    set(IPKVM_BOOST_TARGET Boost::system)
elseif(TARGET Boost::headers)
    set(IPKVM_BOOST_TARGET Boost::headers)
else()
    set(IPKVM_BOOST_TARGET Boost::boost)
endif()
find_package(Threads REQUIRED)
find_package(nlohmann_json REQUIRED)

# Pure reports/configuration/snapshot code can be tested without USB or HDMI.
add_library(ipkvm-core STATIC
    src/common/files.cpp
    src/common/settings.cpp
    src/input/reports.cpp
    src/video/snapshot.cpp
)
target_include_directories(ipkvm-core PUBLIC src)
target_link_libraries(ipkvm-core PUBLIC nlohmann_json::nlohmann_json)
target_compile_options(ipkvm-core PRIVATE -Wall -Wextra -Wpedantic)

add_executable(ipkvm-server
    src/server/main.cpp
    src/server/app.cpp
    src/server/control.cpp
    src/server/automation.cpp
    src/server/display.cpp
    src/server/http.cpp
    src/server/routes.cpp
    src/server/server.cpp
    src/input/hid.cpp
)
target_link_libraries(ipkvm-server PRIVATE ipkvm-core ${IPKVM_BOOST_TARGET} Threads::Threads)
target_compile_options(ipkvm-server PRIVATE -Wall -Wextra -Wpedantic)

option(IPKVM_BUILD_VIDEO "Build the Rockchip hardware capture/encoder" ON)
if(IPKVM_BUILD_VIDEO)
    find_path(MPP_INCLUDE_DIR rk_mpi.h PATH_SUFFIXES rockchip)
    find_library(MPP_LIBRARY NAMES rockchip_mpp)
    if(NOT MPP_INCLUDE_DIR OR NOT MPP_LIBRARY)
        message(FATAL_ERROR "Rockchip MPP headers/library required; use -DIPKVM_BUILD_VIDEO=OFF for server/unit-only builds")
    endif()
    add_executable(ipkvm-video src/video/main.cpp src/video/capture.cpp src/video/encoder.cpp)
    target_include_directories(ipkvm-video SYSTEM PRIVATE ${MPP_INCLUDE_DIR})
    target_link_libraries(ipkvm-video PRIVATE ${MPP_LIBRARY} Threads::Threads)
    target_compile_options(ipkvm-video PRIVATE -Wall -Wextra -Wpedantic)
endif()

include(CTest)
if(BUILD_TESTING)
    find_package(Python3 REQUIRED COMPONENTS Interpreter)
    add_executable(ipkvm-core-test tests/core.cpp)
    target_link_libraries(ipkvm-core-test PRIVATE ipkvm-core)
    target_compile_options(ipkvm-core-test PRIVATE -Wall -Wextra -Wpedantic)
    add_test(NAME core COMMAND ipkvm-core-test ${CMAKE_CURRENT_SOURCE_DIR})
    add_test(NAME video-mode COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/video_mode.py)
    add_test(NAME runtime-settings COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/settings_test.py)
endif()
