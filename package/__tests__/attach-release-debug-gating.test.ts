import { createAttachCallMessage } from '../lib/messages/attach';

/**
 * VSDK-1316: the attach-message push-metadata block must not print call
 * identifiers in release builds. The whole block is gated behind `__DEV__`;
 * this test locks that in for every site in the block (the payload logs and
 * the three per-identifier logs) so a future ungated `console.log` here fails
 * CI instead of shipping a call ID/session/leg into release device logs.
 */
describe('attach push metadata logging is dev-only (VSDK-1316)', () => {
  const payload = {
    voice_sdk_id: 'vsid-123',
    call_id: 'call-123',
    telnyx_session_id: 'sess-123',
    telnyx_leg_id: 'leg-123',
    metadata: null,
  };

  afterEach(() => {
    jest.restoreAllMocks();
    (global as any).__DEV__ = true;
  });

  it('logs nothing when __DEV__ is false (release)', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    (global as any).__DEV__ = false;

    const message = createAttachCallMessage(payload);

    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    // Gating must not change message construction: metadata still lands.
    expect(message.params.callID).toBe('call-123');
    expect(message.params.voice_sdk_id).toBe('vsid-123');
    expect(message.params.telnyx_session_id).toBe('sess-123');
    expect(message.params.telnyx_leg_id).toBe('leg-123');
  });

  it('still logs the push-metadata block in dev', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    (global as any).__DEV__ = true;

    createAttachCallMessage(payload);

    expect(logSpy).toHaveBeenCalled();
  });
});
