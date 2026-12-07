'use strict';
Object.defineProperty(exports, '__esModule', { value: true });
exports.ensureMicrophonePermission = ensureMicrophonePermission;
const react_native_1 = require('react-native');
/**
 * Ensures the microphone permission is granted on Android so a push
 * notification answer (which never passes through app UI) can capture audio.
 * Other platforms always succeed.
 */
async function ensureMicrophonePermission() {
  if (react_native_1.Platform.OS !== 'android') {
    return true;
  }
  try {
    const alreadyGranted = await react_native_1.PermissionsAndroid.check(
      react_native_1.PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
    );
    if (alreadyGranted) {
      return true;
    }
    const requestResult = await react_native_1.PermissionsAndroid.request(
      react_native_1.PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
    );
    return requestResult === react_native_1.PermissionsAndroid.RESULTS.GRANTED;
  } catch (error) {
    console.warn('ensureMicrophonePermission: failed to request RECORD_AUDIO:', error);
    return false;
  }
}
