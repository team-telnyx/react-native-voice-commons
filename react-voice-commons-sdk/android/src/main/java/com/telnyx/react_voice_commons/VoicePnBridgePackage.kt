package com.telnyx.react_voice_commons

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class VoicePnBridgePackage : ReactPackage {
    
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        // Both SDK bridge modules ship from this single ReactPackage: React
        // Native resolves one ReactPackage instance per dependency (autolinking
        // or the app's explicit package list), so a second standalone package
        // for the secure-storage bridge would leave consumers registering
        // either the push bridge or the storage bridge, never both. Returning
        // both modules here means every host that registers
        // VoicePnBridgePackage — explicitly, as the demo app does in
        // MainApplication.kt, or through autolinking — gets both modules.
        return listOf(
            VoicePnBridgeModule(reactContext),
            SecureStorageBridgeModule(reactContext),
        )
    }
    
    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}