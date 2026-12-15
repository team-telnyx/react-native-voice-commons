export const AUDIO_RESET_DELAY_MS = 200;

const INTERRUPTED_STATES = new Set(['disconnected', 'failed']);
const CONNECTED_STATES = new Set(['connected', 'completed']);

/**
 * Calls onRecovered when ICE comes back after a disconnect, including after an ICE restart.
 * Returns a function that stops watching.
 */
export function watchIceRecovery(call: unknown, onRecovered: () => void): () => void {
  const peerConnection = (call as any)?.peer?.getPeerConnection?.();
  if (!peerConnection || typeof peerConnection.addEventListener !== 'function') {
    return () => {};
  }

  let interrupted = false;
  const onChange = () => {
    const state = peerConnection.iceConnectionState;
    if (INTERRUPTED_STATES.has(state)) {
      interrupted = true;
    } else if (interrupted && CONNECTED_STATES.has(state)) {
      interrupted = false;
      onRecovered();
    }
  };

  peerConnection.addEventListener('iceconnectionstatechange', onChange);
  return () => peerConnection.removeEventListener('iceconnectionstatechange', onChange);
}
