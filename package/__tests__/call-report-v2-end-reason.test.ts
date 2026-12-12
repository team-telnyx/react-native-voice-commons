import { v2EndReason } from '../lib/call-report-v2';

const base = { answered: false, direction: 'outbound' as const };

describe('v2EndReason JS-parity classification', () => {
  it('classifies app-initiated ends by answer state and direction', () => {
    expect(v2EndReason({ ...base, initiator: 'app:hangup', answered: true })).toBe('local_hangup');
    expect(v2EndReason({ initiator: 'app:hangup', direction: 'inbound' })).toBe('rejected');
    expect(v2EndReason({ initiator: 'app:hangup', direction: 'outbound' })).toBe('cancelled');
  });

  it('classifies answered remote ends as remote_hangup regardless of cause', () => {
    expect(
      v2EndReason({
        ...base,
        initiator: 'remote:bye',
        answered: true,
        cause: 'USER_BUSY',
        sipCode: 486,
      })
    ).toBe('remote_hangup');
    expect(
      v2EndReason({
        ...base,
        initiator: 'remote:bye',
        answered: true,
        cause: 'NORMAL_CLEARING',
        sipCode: 16,
      })
    ).toBe('remote_hangup');
  });

  it('maps remote busy and no-answer evidence like the JS telemetry package', () => {
    expect(v2EndReason({ ...base, initiator: 'remote:bye', cause: 'USER_BUSY' })).toBe('busy');
    expect(v2EndReason({ ...base, initiator: 'remote:bye', cause: 'CALL_REJECTED_BUSY' })).toBe(
      'busy'
    );
    expect(v2EndReason({ ...base, initiator: 'remote:bye', sipCode: 486 })).toBe('busy');
    expect(v2EndReason({ ...base, initiator: 'remote:bye', sipCode: 600 })).toBe('busy');
    expect(v2EndReason({ ...base, initiator: 'remote:bye', cause: 'NO_ANSWER' })).toBe('no_answer');
    expect(v2EndReason({ ...base, initiator: 'remote:bye', cause: 'NO_USER_RESPONSE' })).toBe(
      'no_answer'
    );
    expect(
      v2EndReason({ ...base, initiator: 'remote:bye', cause: 'ORIGINATOR_CANCEL_TIMEOUT' })
    ).toBe('no_answer');
    expect(v2EndReason({ ...base, initiator: 'remote:bye', sipCode: 480 })).toBe('no_answer');
    expect(v2EndReason({ ...base, initiator: 'remote:bye', sipCode: 408 })).toBe('no_answer');
    expect(
      v2EndReason({ ...base, initiator: 'remote:bye', cause: 'NORMAL_CLEARING', sipCode: 16 })
    ).toBe('remote_hangup');
    expect(
      v2EndReason({ ...base, initiator: 'remote:bye', cause: 'CALL_REJECTED', sipCode: 603 })
    ).toBe('remote_hangup');
  });

  it('classifies lost sessions and sdk failures exactly like the JS mapEndReason', () => {
    expect(v2EndReason({ ...base, recovering: true })).toBe('network_lost');
    expect(v2EndReason({ ...base, initiator: 'sdk:server-disconnect' })).toBe('network_lost');
    expect(v2EndReason({ ...base, initiator: 'sdk:answer-failed' })).toBe('failed');
    expect(v2EndReason({ ...base, initiator: 'sdk:beforeunload', answered: true })).toBe(
      'local_hangup'
    );
    expect(v2EndReason({ ...base, initiator: 'sdk:beforeunload' })).toBe('cancelled');
    expect(v2EndReason({ ...base, execute: true })).toBe('unknown');
    expect(v2EndReason({ ...base, execute: false })).toBe('network_lost');
    expect(v2EndReason({ ...base, initiator: 'other' })).toBe('unknown');
  });
});
