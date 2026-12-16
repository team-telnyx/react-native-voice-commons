import { PermissionsAndroid, Platform } from 'react-native';

/**
 * Ensures the microphone permission is granted on Android so a push
 * notification answer (which never passes through app UI) can capture audio.
 * Other platforms always succeed.
 */
export async function ensureMicrophonePermission(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }

  try {
    const alreadyGranted = await PermissionsAndroid.check(
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
    );
    if (alreadyGranted) {
      return true;
    }

    const requestResult = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
    );
    return requestResult === PermissionsAndroid.RESULTS.GRANTED;
  } catch (error) {
    console.warn('ensureMicrophonePermission: failed to request RECORD_AUDIO:', error);
    return false;
  }
}
