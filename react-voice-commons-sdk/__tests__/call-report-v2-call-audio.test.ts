import * as TelnyxSDK from '@telnyx/react-native-voice-sdk';
import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import { TelnyxVoipClient } from '../src/telnyx-voip-client';

const lastOwner = (): Record<string, any> =>
  (TelnyxSDK.CallReportV2Client as unknown as jest.Mock).mock.results.at(-1)!.value;

const tokenConfig = { type: 'token', token: 'token-value' } as any;

const activation = {
  name: 'callkit_audio_activation_result',
  timestampMs: 1733600000000,
  fields: { active: true, succeeded: false, error_code: 561017449, call_ids: ['call-1'] },
};

const activationLog = {
  level: 'info',
  message:
    'callkit_audio_activation_result ' +
    '{"active":true,"succeeded":false,"error_code":561017449,"call_ids":["call-1"]}',
  timestamp: new Date(1733600000000).toISOString(),
};

describe('iOS call audio events in Call Report V2', () => {
  let listeners: Record<string, (event: unknown) => void>;
  let remove: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    listeners = {};
    remove = jest.fn();
    (NativeModules as any).CallKitBridge = {};
    (NativeEventEmitter as unknown as jest.Mock).mockImplementation(() => ({
      addListener: (name: string, listener: (event: unknown) => void) => {
        listeners[name] = listener;
        return { remove };
      },
    }));
  });

  afterEach(() => {
    delete (NativeModules as any).CallKitBridge;
    (Platform as any).OS = 'ios';
    jest.restoreAllMocks();
  });

  it('logs an event with its fields and the time it happened', async () => {
    const client = new TelnyxVoipClient();
    await (client as any)._ensureCallReportV2(tokenConfig);

    listeners.CallAudioEvent(activation);

    expect(lastOwner().reportLogEntry).toHaveBeenCalledTimes(1);
    expect(lastOwner().reportLogEntry).toHaveBeenCalledWith(activationLog);
  });

  it('keeps an event from before login and logs it once', async () => {
    const client = new TelnyxVoipClient();
    listeners.CallAudioEvent(activation);

    await (client as any)._ensureCallReportV2(tokenConfig);
    await (client as any)._ensureCallReportV2(tokenConfig);

    expect(lastOwner().reportLogEntry).toHaveBeenCalledTimes(1);
    expect(lastOwner().reportLogEntry).toHaveBeenCalledWith(activationLog);
  });

  it('never throws into the call flow when reporting fails', async () => {
    const client = new TelnyxVoipClient();
    await (client as any)._ensureCallReportV2(tokenConfig);
    lastOwner().reportLogEntry.mockRejectedValueOnce(new Error('bridge down'));

    await expect(client.callReportV2.noteCallAudioEvent(activation)).resolves.toBeUndefined();
  });

  it('listens only on iOS with V2 on, and stops on dispose', async () => {
    new TelnyxVoipClient({ enableCallReportsV2: false });
    expect(listeners.CallAudioEvent).toBeUndefined();

    (Platform as any).OS = 'android';
    new TelnyxVoipClient();
    expect(listeners.CallAudioEvent).toBeUndefined();

    (Platform as any).OS = 'ios';
    const client = new TelnyxVoipClient();
    expect(listeners.CallAudioEvent).toBeDefined();
    await client.dispose();
    expect(remove).toHaveBeenCalled();
  });
});
