export declare const AUDIO_RESET_DELAY_MS = 200;
/**
 * Calls onRecovered when ICE comes back after a disconnect, including after an ICE restart.
 * Returns a function that stops watching.
 */
export declare function watchIceRecovery(call: unknown, onRecovered: () => void): () => void;
