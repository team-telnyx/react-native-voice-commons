/**
 * @telnyx/react-voice-commons-sdk
 *
 * A high-level, state-agnostic, drop-in module for the Telnyx React Native SDK.
 *
 * This library provides a simplified interface for integrating Telnyx WebRTC
 * capabilities into React Native applications. It handles session management,
 * call state transitions, push notification processing, and native call UI
 * integration.
 */

import 'react-native-url-polyfill/auto';

// Main client
export {
  TelnyxVoipClient,
  createTelnyxVoipClient,
  destroyTelnyxVoipClient,
  createBackgroundTelnyxVoipClient,
} from './telnyx-voip-client';
export type { TelnyxVoipClientOptions } from './telnyx-voip-client';

// TelnyxVoiceApp component
export { TelnyxVoiceApp } from './telnyx-voice-app';
export type { TelnyxVoiceAppOptions, TelnyxVoiceAppProps } from './telnyx-voice-app';

// Hooks
export { useAppStateHandler } from './hooks/useAppStateHandler';
export { useTelnyxVoice } from './context/TelnyxVoiceContext';

// Models
export { Call } from './models/call';
export {
  TelnyxConnectionState,
  isTelnyxConnectionState,
  canMakeCalls,
  isConnected,
  isTransitioning,
} from './models/connection-state';
export { TelnyxCallState, isTelnyxCallState, CallStateHelpers } from './models/call-state';
export {
  isCredentialConfig,
  isTokenConfig,
  validateConfig,
  validateCredentialConfig,
  validateTokenConfig,
  createCredentialConfig,
  createTokenConfig,
} from './models/config';
export type { Config, CredentialConfig, TokenConfig, TelnyxEnvironment } from './models/config';
export type { TelnyxIceServer } from '@telnyx/react-native-voice-sdk';

// Re-export useful types from the underlying SDK
export type { Call as TelnyxCall } from '@telnyx/react-native-voice-sdk';

// Re-export call quality metrics types from the underlying SDK
export { CallQualityLevel } from '@telnyx/react-native-voice-sdk';
export type { CallQualityMetrics, QualityStatsRecord } from '@telnyx/react-native-voice-sdk';

// Export CallKit functionality
export * from './callkit';

// Native push notification helpers
export { VoicePnBridge } from './internal/voice-pn-bridge';

// Call Report V2 flush (t057): awaited before the Android call service stops
export type { CallReportV2FlushOptions } from './internal/call-report-v2';
export {
  CALL_REPORT_V2_FLUSH_TIMEOUT_MS,
  CALL_REPORT_V2_FLUSH_LINGER_MS,
  CALL_REPORT_V2_FGS_FLUSH_MAX_MS,
  CALL_REPORT_V2_FGS_FLUSH_SETTLE_MS,
} from './internal/call-report-v2';

// Export hooks
export { useAppReadyNotifier } from './hooks/useAppReadyNotifier';
