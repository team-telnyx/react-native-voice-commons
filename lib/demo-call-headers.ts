/**
 * Demo-only SIP custom headers sent with every outbound demo call, like the native
 * Android/iOS demo apps (X-test1/X-test2), so the demo exercises the SDK's custom-header
 * path and its call report records the header names (call_started.options.custom_header_names).
 * Values carry no user data.
 */
export const DEMO_CUSTOM_HEADERS: Record<string, string> = {
  'X-test1': 'rn-test1',
  'X-test2': 'rn-test2',
};
