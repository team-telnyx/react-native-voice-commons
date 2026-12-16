export { Connection } from './connection';
export { TelnyxRTC } from './client';
export { Call, CallState } from './call';
export type { CallTerminationReason } from './messages/call';
export type { TelnyxEnvironment } from './env';

// Interfaces
export * from './client-options';
export * from './call-options';
export * from './ice-servers';

// Messages
export * from './messages/media';

// Debug Stats (v1 - WebSocket based)
export { WebRTCReporter } from './webrtc-reporter';
export type { WebRTCReporterOptions } from './webrtc-reporter';
export {
  StatsEvent,
  WebRTCStatsEvent,
  WebRTCStatsTag,
  createDebugReportStartMessage,
  createDebugReportStopMessage,
  createDebugReportDataMessage,
  createStatsEvent,
} from './messages/debug-stats';

// Call Reports (v2 - HTTP POST based)
export type {
  CallReportConfig,
  CallReportPayload,
  CallReportSummary,
  CallReportLog,
  StatsInterval,
} from './call-report-models';
export { DEFAULT_CALL_REPORT_CONFIG } from './call-report-models';

// Signaling host resolution (shared with the V2 environment derivation)
export { resolveSignalingHost, DEV_HOST, PROD_HOST } from './env';

// Call Quality Metrics
export { OutboundAudioMonitor } from './outbound-audio-monitor';
export type { OutboundAudioStall, AudioPacketCounts } from './outbound-audio-monitor';
export { CallQualityLevel, calculateMOS, getQuality } from './quality-metrics';
export type { CallQualityMetrics, QualityStatsRecord } from './quality-metrics';
export {
  QualityMetricsCollector,
  DEFAULT_QUALITY_METRICS_INTERVAL_MS,
} from './quality-metrics-collector';

// Local-candidate V2 native bridge. Does not load Nitro unless explicitly constructed.
export { CallReportV2Client } from './call-report-v2';
export type {
  V2Configuration,
  V2Fact,
  V2CallHandle,
  V2CallState,
  V2EndReason,
  V2Environment,
  V2LoginType,
  V2PushContext,
  V2PushProvider,
  V2PushChannel,
  V2PushMessageKind,
  V2NotificationInstrumentation,
  V2PushNotificationFact,
  V2CallNotificationFact,
  V2PushAttachmentFact,
  V2CallActionFact,
  V2PushRegistrationFact,
  V2PushDiagnosticFact,
  NativePushRecord,
} from './call-report-v2';
export { V2_OBSERVATION_SOURCE, v2ObservationId, recordNativePushFact, v2EnvironmentForSignalingHost } from './call-report-v2';
