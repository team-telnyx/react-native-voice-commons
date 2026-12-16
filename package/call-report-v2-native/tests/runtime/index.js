/* Real RN/Hermes/JSI probe, not a Jest native-module mock. */
const React = require('react');
const { AppRegistry, Text } = require('react-native');
AppRegistry.registerComponent(
  'V2Probe',
  () => () => React.createElement(Text, null, 'V2 native JSI acceptance')
);
(async () => {
  const { NitroModules } = require('react-native-nitro-modules');
  const native = NitroModules.createHybridObject('TelnyxCallReportV2');
  const invoke = async (command) => JSON.parse(await native.execute(JSON.stringify(command)));
  const sessionHandle = await invoke({
    operation: 'configure',
    configuration: {
      nativeClientKey: 'real-jsi-runtime-probe',
      sdkInstanceId: 'real-jsi-runtime-instance',
      sdkVersion: '1.2.1-beta.1',
      osVersion: 'runtime-fixture',
      flavor: 'react-native',
      environment: 'production',
      loginType: 'sip_credentials',
      captureOnly: true,
      enabled: true,
    },
  });
  const execute = (operation, values = {}) => invoke({ operation, sessionHandle, ...values });
  let rejects = 0;
  const rejected = async (operation) => {
    try {
      await operation();
    } catch (error) {
      rejects++;
      return;
    }
    throw new Error('Invalid native input unexpectedly succeeded');
  };
  const old = await execute('beginCall', { callId: 'same-call', replace: false });
  const current = await execute('beginCall', { callId: 'same-call', replace: true });
  if (old === current) throw new Error('Call lease failed to rotate');
  await rejected(() =>
    execute('submit', { facts: [{ kind: 'callState', callHandle: old, state: 'active' }] })
  );
  await rejected(() =>
    execute('submit', {
      facts: [{ kind: 'callState', callHandle: current, state: 'invalid-enum' }],
    })
  );
  await rejected(() =>
    execute('submit', {
      facts: [
        {
          kind: 'stats',
          callHandle: current,
          numbers: { 'in.bytesReceived': 'not-a-number' },
          intervalMs: 1000,
        },
      ],
    })
  );
  await rejected(() => native.execute('{broken json'));
  await execute('submit', {
    facts: [
      {
        kind: 'callState',
        callHandle: current,
        state: 'active',
        timestamp: '2026-11-04T00:00:00.000Z',
      },
    ],
  });
  const frames = await execute('capturedFrames');
  if (
    rejects !== 4 ||
    frames.length !== 1 ||
    JSON.parse(frames[0]).params.payload.state !== 'active'
  )
    throw new Error('Invalid inputs changed owner state');
  await execute('shutdown');
  console.log('RN_V2_JSI_PASS rejected=4 valid_same_owner=1 process_survived=true');
})().catch((error) => console.error('RN_V2_JSI_FAIL', String(error), error.stack));
