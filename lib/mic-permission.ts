import { PermissionsAndroid, Platform } from 'react-native';

/** The SDK's Call Report V2 telemetry (TelnyxVoipClient.callReportV2), when the caller has it. */
export interface MicrophoneDenialReporter {
  noteMicrophoneDenied(): Promise<void>;
}

/**
 * Ensures the RECORD_AUDIO permission is granted before answering or dialing
 * (Android only). iOS returns true immediately. Returns true when the
 * permission is granted, false when the user denied it or the request failed.
 *
 * A denial means the SDK never runs getUserMedia, so JS's media_permission
 * (granted false, NotAllowedError 42001) would be missing from the report:
 * pass the client's callReportV2 so the denial is reported (SDK-wide, since no
 * call exists yet). Reporting never affects the flow.
 */
export async function ensureMicrophonePermission(
  reporter?: MicrophoneDenialReporter | null
): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }

  let granted = false;
  try {
    granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);

    if (granted) {
      return true;
    }

    const requestResult = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
    );

    granted = requestResult === PermissionsAndroid.RESULTS.GRANTED;
  } catch (error) {
    console.warn('ensureMicrophonePermission: failed to request RECORD_AUDIO:', error);
    granted = false;
  }
  if (!granted && reporter) {
    try {
      void reporter.noteMicrophoneDenied().catch(() => undefined);
    } catch {
      // Reporting never affects the call flow.
    }
  }
  return granted;
}
