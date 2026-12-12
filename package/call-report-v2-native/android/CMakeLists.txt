cmake_minimum_required(VERSION 3.13)
project(TelnyxCallReportV2RN)

set(CMAKE_CXX_STANDARD 20)
add_library(TelnyxCallReportV2RN SHARED src/main/cpp/cpp-adapter.cpp)
include(${CMAKE_CURRENT_SOURCE_DIR}/../nitrogen/generated/android/TelnyxCallReportV2RN+autolinking.cmake)
