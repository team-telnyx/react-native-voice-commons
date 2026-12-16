import type { HybridObject } from 'react-native-nitro-modules';
/** Internal bounded JSON envelope; applications consume the finite typed SDK facade. */
export interface TelnyxCallReportV2 extends HybridObject<{ ios: 'swift'; android: 'kotlin' }> {
  execute(inputJson: string): Promise<string>;
}
