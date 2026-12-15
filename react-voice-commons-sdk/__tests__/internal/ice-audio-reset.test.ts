import { watchIceRecovery } from '../../src/internal/calls/ice-audio-reset';

function createCall() {
  const listeners = new Set<() => void>();
  const peerConnection = {
    iceConnectionState: 'connected',
    addEventListener: jest.fn((_event: string, listener: () => void) => listeners.add(listener)),
    removeEventListener: jest.fn((_event: string, listener: () => void) =>
      listeners.delete(listener)
    ),
  };
  const setIceState = (state: string) => {
    peerConnection.iceConnectionState = state;
    listeners.forEach((listener) => listener());
  };
  return { call: { peer: { getPeerConnection: () => peerConnection } }, setIceState, listeners };
}

describe('watchIceRecovery', () => {
  it('reports recovery after a disconnect, and only once per disconnect', () => {
    const { call, setIceState } = createCall();
    const onRecovered = jest.fn();
    watchIceRecovery(call, onRecovered);

    setIceState('connected');
    expect(onRecovered).not.toHaveBeenCalled();

    setIceState('disconnected');
    setIceState('checking');
    setIceState('connected');
    setIceState('completed');
    expect(onRecovered).toHaveBeenCalledTimes(1);
  });

  it('reports recovery after a failed ICE restarts', () => {
    const { call, setIceState } = createCall();
    const onRecovered = jest.fn();
    watchIceRecovery(call, onRecovered);

    setIceState('failed');
    setIceState('completed');
    expect(onRecovered).toHaveBeenCalledTimes(1);
  });

  it('stops listening when cleaned up', () => {
    const { call, setIceState, listeners } = createCall();
    const onRecovered = jest.fn();
    const stop = watchIceRecovery(call, onRecovered);
    stop();

    setIceState('disconnected');
    setIceState('connected');
    expect(onRecovered).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it('does nothing without a peer connection', () => {
    expect(() => watchIceRecovery({}, jest.fn())()).not.toThrow();
  });
});
