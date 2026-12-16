describe('VoicePnBridge speaker controls', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const loadBridge = async () => {
    jest.resetModules();
    const { NativeModules } = require('react-native');
    NativeModules.VoicePnBridge = {
      setSpeakerEnabled: jest.fn().mockResolvedValue(true),
      isSpeakerEnabled: jest.fn().mockResolvedValue(false),
    };

    const { VoicePnBridge } = await import('../../src/internal/voice-pn-bridge');
    return { VoicePnBridge, nativeBridge: NativeModules.VoicePnBridge };
  };

  it('sets the native speaker route', async () => {
    const { VoicePnBridge, nativeBridge } = await loadBridge();

    await expect(VoicePnBridge.setSpeakerEnabled(true)).resolves.toBe(true);
    expect(nativeBridge.setSpeakerEnabled).toHaveBeenCalledWith(true);
  });

  it('reads the native speaker route', async () => {
    const { VoicePnBridge, nativeBridge } = await loadBridge();
    nativeBridge.isSpeakerEnabled.mockResolvedValue(true);

    await expect(VoicePnBridge.isSpeakerEnabled()).resolves.toBe(true);
  });

  it('toggles the native speaker route', async () => {
    const { VoicePnBridge, nativeBridge } = await loadBridge();

    await expect(VoicePnBridge.toggleSpeaker()).resolves.toBe(true);
    expect(nativeBridge.setSpeakerEnabled).toHaveBeenCalledWith(true);
  });

  it('toggles the native speaker route off when currently enabled', async () => {
    const { VoicePnBridge, nativeBridge } = await loadBridge();
    nativeBridge.isSpeakerEnabled.mockResolvedValue(true);

    await expect(VoicePnBridge.toggleSpeaker()).resolves.toBe(true);
    expect(nativeBridge.setSpeakerEnabled).toHaveBeenCalledWith(false);
  });

  it('rejects when setting the native speaker route fails', async () => {
    const { VoicePnBridge, nativeBridge } = await loadBridge();
    const error = new Error('native set failed');
    nativeBridge.setSpeakerEnabled.mockRejectedValue(error);

    await expect(VoicePnBridge.setSpeakerEnabled(true)).rejects.toThrow('native set failed');
  });

  it('rejects when reading the native speaker route fails', async () => {
    const { VoicePnBridge, nativeBridge } = await loadBridge();
    const error = new Error('native read failed');
    nativeBridge.isSpeakerEnabled.mockRejectedValue(error);

    await expect(VoicePnBridge.isSpeakerEnabled()).rejects.toThrow('native read failed');
  });

  it('rejects when toggling cannot read the current speaker route', async () => {
    const { VoicePnBridge, nativeBridge } = await loadBridge();
    const error = new Error('native toggle read failed');
    nativeBridge.isSpeakerEnabled.mockRejectedValue(error);

    await expect(VoicePnBridge.toggleSpeaker()).rejects.toThrow('native toggle read failed');
    expect(nativeBridge.setSpeakerEnabled).not.toHaveBeenCalled();
  });

  describe('addSpeakerStateListener', () => {
    const loadWithEmitter = async () => {
      const loaded = await loadBridge();
      const reactNative = require('react-native');
      const remove = jest.fn();
      const addListener = jest.fn(() => ({ remove }));
      reactNative.NativeEventEmitter.mockImplementation(() => ({ addListener }));
      reactNative.NativeModules.CallKitBridge = {};
      return { ...loaded, reactNative, addListener, remove };
    };

    it('forwards native route changes and removes the subscription', async () => {
      const { VoicePnBridge, addListener, remove } = await loadWithEmitter();
      const listener = jest.fn();

      const unsubscribe = VoicePnBridge.addSpeakerStateListener(listener);
      const [eventName, nativeHandler] = addListener.mock.calls[0] as unknown as [
        string,
        (event: { isSpeakerEnabled: boolean }) => void,
      ];
      nativeHandler({ isSpeakerEnabled: true });

      expect(eventName).toBe('AudioRouteChanged');
      expect(listener).toHaveBeenCalledWith(true);

      unsubscribe();
      expect(remove).toHaveBeenCalledTimes(1);
    });

    it('does nothing on Android', async () => {
      const { VoicePnBridge, reactNative, addListener } = await loadWithEmitter();
      reactNative.Platform.OS = 'android';

      try {
        const unsubscribe = VoicePnBridge.addSpeakerStateListener(jest.fn());
        unsubscribe();
        expect(addListener).not.toHaveBeenCalled();
      } finally {
        reactNative.Platform.OS = 'ios';
      }
    });
  });
});

describe('VoicePnBridge pending push cleanup', () => {
  const loadBridge = async (clearPendingVoipPushIfMatches: jest.Mock) => {
    jest.resetModules();
    const { NativeModules } = require('react-native');
    NativeModules.VoicePnBridge = { clearPendingVoipPushIfMatches };

    const { VoicePnBridge } = await import('../../src/internal/voice-pn-bridge');
    return VoicePnBridge;
  };

  it('asks native to clear the push only if it matches', async () => {
    const nativeClear = jest.fn().mockResolvedValue(false);
    const VoicePnBridge = await loadBridge(nativeClear);

    await expect(VoicePnBridge.clearPendingVoipPushIfMatches('callkit-a')).resolves.toBe(false);
    expect(nativeClear).toHaveBeenCalledWith('callkit-a');
  });

  it('reports nothing cleared when native fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const VoicePnBridge = await loadBridge(jest.fn().mockRejectedValue(new Error('native failed')));

    await expect(VoicePnBridge.clearPendingVoipPushIfMatches('callkit-a')).resolves.toBe(false);
    jest.restoreAllMocks();
  });
});

describe('VoicePnBridge call started marker', () => {
  const loadBridge = async (
    nativeBridge: Record<string, jest.Mock> = {}
  ): Promise<Record<string, any>> => {
    jest.resetModules();
    const { NativeModules } = require('react-native');
    NativeModules.VoicePnBridge = nativeBridge;

    const { VoicePnBridge } = await import('../../src/internal/voice-pn-bridge');
    return VoicePnBridge;
  };

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('marks the durable call started flag through native', async () => {
    const markCallStarted = jest.fn().mockResolvedValue(true);
    const VoicePnBridge = await loadBridge({ markCallStarted });

    await expect(VoicePnBridge.markCallStarted('call-1')).resolves.toBe(true);
    expect(markCallStarted).toHaveBeenCalledWith('call-1');
  });

  it('reads the durable call started flag through native', async () => {
    const hasCallStarted = jest.fn().mockResolvedValue(true);
    const VoicePnBridge = await loadBridge({ hasCallStarted });

    await expect(VoicePnBridge.hasCallStarted('call-1')).resolves.toBe(true);
    expect(hasCallStarted).toHaveBeenCalledWith('call-1');
  });

  it('treats a failed read as unknown and a failed write as best effort', async () => {
    const VoicePnBridge = await loadBridge({
      hasCallStarted: jest.fn().mockRejectedValue(new Error('native failed')),
      markCallStarted: jest.fn().mockRejectedValue(new Error('native failed')),
    });

    await expect(VoicePnBridge.hasCallStarted('call-1')).resolves.toBe(false);
    await expect(VoicePnBridge.markCallStarted('call-1')).resolves.toBe(false);
  });

  it('skips empty call ids without touching native', async () => {
    const markCallStarted = jest.fn().mockResolvedValue(true);
    const hasCallStarted = jest.fn().mockResolvedValue(true);
    const VoicePnBridge = await loadBridge({ markCallStarted, hasCallStarted });

    await expect(VoicePnBridge.hasCallStarted('')).resolves.toBe(false);
    await expect(VoicePnBridge.markCallStarted('')).resolves.toBe(false);
    expect(markCallStarted).not.toHaveBeenCalled();
    expect(hasCallStarted).not.toHaveBeenCalled();
  });
});
