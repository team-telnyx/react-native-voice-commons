import { PermissionsAndroid, Platform } from 'react-native';

/**
 * Ensures the RECORD_AUDIO permission is granted before answering or dialing
 * (Android only). iOS returns true immediately. Returns true when the
 * permission is granted, false when the user denied it or the request failed.
 */
export async function ensureMicrophonePermission(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }

  try {
    const granted = await PermissionsAndroid.check(
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
    );

    if (granted) {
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
