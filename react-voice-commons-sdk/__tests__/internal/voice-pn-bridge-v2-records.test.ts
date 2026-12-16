import { NativeModules } from 'react-native';
import { VoicePnBridge } from '../../src/internal/voice-pn-bridge';

const loadBridgeWithNative = (native: Record<string, unknown>) => {
  jest.resetModules();
  const { NativeModules } = require('react-native');
  (NativeModules as any).VoicePnBridge = native;
  return require('../../src/internal/voice-pn-bridge').VoicePnBridge;
};

describe('VoicePnBridge Call Report V2 records', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('takePendingPushReceipts', () => {
    it('parses a stored receipts array verbatim', async () => {
      const receipts = [
        {
          push_id: 'push-1',
          call_id: 'call-1',
          message_kind: 'incoming_call',
          channel: 'fcm_data',
          provider: 'fcm',
          received_at_ms: 1733600000000,
        },
        { push_id: 'push-2', call_id: 'call-2', message_kind: 'missed_call' },
      ];
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        takePendingPushReceipts: jest.fn().mockResolvedValue(JSON.stringify(receipts)),
      });

      await expect(VoicePnBridgeLoaded.takePendingPushReceipts()).resolves.toEqual(receipts);
    });

    it.each([
      ['missing native module value', undefined],
      ['null', null],
      ['empty string', ''],
      ['non-JSON text', 'not-json{'],
    ])('yields no receipts for %p', async (_name, raw) => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        takePendingPushReceipts: jest.fn().mockResolvedValue(raw as any),
      });

      await expect(VoicePnBridgeLoaded.takePendingPushReceipts()).resolves.toEqual([]);
    });

    it('yields no receipts when the stored payload is not an array', async () => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        takePendingPushReceipts: jest.fn().mockResolvedValue('{"push_id":"push-1"}'),
      });

      await expect(VoicePnBridgeLoaded.takePendingPushReceipts()).resolves.toEqual([]);
    });

    it('drops entries that are not objects and keeps the object ones', async () => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        takePendingPushReceipts: jest
          .fn()
          .mockResolvedValue(
            JSON.stringify([null, 'push-1', 42, { push_id: 'push-1', call_id: 'call-1' }])
          ),
      });

      await expect(VoicePnBridgeLoaded.takePendingPushReceipts()).resolves.toEqual([
        { push_id: 'push-1', call_id: 'call-1' },
      ]);
    });

    it('yields no receipts when the native side rejects', async () => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        takePendingPushReceipts: jest.fn().mockRejectedValue(new Error('bridge failed')),
      });

      await expect(VoicePnBridgeLoaded.takePendingPushReceipts()).resolves.toEqual([]);
    });
  });

  describe('takePendingCallCleanups', () => {
    it('parses a stored cleanups array verbatim', async () => {
      const cleanups = [
        {
          push_id: 'push-1',
          call_id: 'call-1',
          message_kind: 'answered_elsewhere',
          removed_at_ms: 1733600100000,
        },
      ];
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        takePendingCallCleanups: jest.fn().mockResolvedValue(JSON.stringify(cleanups)),
      });

      await expect(VoicePnBridgeLoaded.takePendingCallCleanups()).resolves.toEqual(cleanups);
    });

    it.each([['malformed json', '{oops']])('yields no cleanups for %p', async (_name, raw) => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        takePendingCallCleanups: jest.fn().mockResolvedValue(raw as any),
      });

      await expect(VoicePnBridgeLoaded.takePendingCallCleanups()).resolves.toEqual([]);
    });

    it('yields no cleanups when the native side rejects', async () => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        takePendingCallCleanups: jest.fn().mockRejectedValue(new Error('bridge failed')),
      });

      await expect(VoicePnBridgeLoaded.takePendingCallCleanups()).resolves.toEqual([]);
    });
  });

  describe('getIncomingPushIdForCall', () => {
    it('returns the native mapping when present', async () => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        getIncomingPushIdForCall: jest.fn().mockResolvedValue('push-1'),
      });

      await expect(VoicePnBridgeLoaded.getIncomingPushIdForCall('call-1')).resolves.toBe('push-1');
    });

    it.each([
      ['an empty string', ''],
      ['falsy values', null],
    ])('maps %p call ids to null without touching the native side', async (_name, callId) => {
      const native = { getIncomingPushIdForCall: jest.fn() };
      const VoicePnBridgeLoaded = loadBridgeWithNative(native);

      await expect(
        VoicePnBridgeLoaded.getIncomingPushIdForCall(callId as unknown as string)
      ).resolves.toBeNull();
      expect(native.getIncomingPushIdForCall).not.toHaveBeenCalled();
    });

    it('collapses an empty native mapping to null', async () => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        getIncomingPushIdForCall: jest.fn().mockResolvedValue(''),
      });

      await expect(VoicePnBridgeLoaded.getIncomingPushIdForCall('call-1')).resolves.toBeNull();
    });

    it('maps a rejecting native call to null', async () => {
      const VoicePnBridgeLoaded = loadBridgeWithNative({
        getIncomingPushIdForCall: jest.fn().mockRejectedValue(new Error('bridge failed')),
      });

      await expect(VoicePnBridgeLoaded.getIncomingPushIdForCall('call-1')).resolves.toBeNull();
    });
  });
});
