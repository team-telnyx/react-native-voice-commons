#include "TelnyxCallReportV2RNOnLoad.hpp"

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  return margelo::nitro::telnyx::callreportv2::initialize(vm);
}
