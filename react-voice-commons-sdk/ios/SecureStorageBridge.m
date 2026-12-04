#import <React/RCTBridgeModule.h>

// Keychain-backed secure credential storage (see SecureStorageBridge.swift):
// items are stored with After First Unlock (ThisDeviceOnly) accessibility so a
// PushKit cold-start can read SIP credentials while the device is locked.
@interface RCT_EXTERN_MODULE(SecureStorageBridge, NSObject)

RCT_EXTERN_METHOD(getSecureItem:(NSString *)key
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setSecureItem:(NSString *)key
                  value:(NSString *)value
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(removeSecureItem:(NSString *)key
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
