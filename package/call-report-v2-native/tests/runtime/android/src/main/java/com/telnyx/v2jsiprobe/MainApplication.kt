package com.telnyx.v2jsiprobe

import android.app.Application
import com.facebook.react.*
import com.facebook.react.defaults.DefaultReactNativeHost
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import com.facebook.react.shell.MainReactPackage
import com.facebook.react.soloader.OpenSourceMergedSoMapping
import com.facebook.soloader.SoLoader
import com.margelo.nitro.NitroModulesPackage
import com.telnyx.callreportv2.rn.TelnyxCallReportV2Package

class MainApplication : Application(), ReactApplication {
  override val reactNativeHost: ReactNativeHost = object : DefaultReactNativeHost(this) {
    override fun getPackages(): List<ReactPackage> = listOf(MainReactPackage(), NitroModulesPackage(), TelnyxCallReportV2Package())
    override fun getJSMainModuleName() = "index"
    override fun getUseDeveloperSupport() = false
    override val isNewArchEnabled = false
    override val isHermesEnabled = true
  }
  override val reactHost: ReactHost get() = getDefaultReactHost(applicationContext, reactNativeHost)
  override fun onCreate() { super.onCreate(); SoLoader.init(this, OpenSourceMergedSoMapping) }
}
