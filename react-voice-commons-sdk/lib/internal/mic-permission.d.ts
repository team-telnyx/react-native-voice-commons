/**
 * Ensures the microphone permission is granted on Android so a push
 * notification answer (which never passes through app UI) can capture audio.
 * Other platforms always succeed.
 */
export declare function ensureMicrophonePermission(): Promise<boolean>;
