package com.telnyx.callreportv2.rn

import com.facebook.react.TurboReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfoProvider

class TelnyxCallReportV2Package : TurboReactPackage() {
  companion object {
    init {
      System.loadLibrary("TelnyxCallReportV2RN")
    }
  }

  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? = null
  override fun getReactModuleInfoProvider() = ReactModuleInfoProvider { emptyMap() }
}
