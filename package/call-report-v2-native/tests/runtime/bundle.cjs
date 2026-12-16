const path = require('node:path');
const host = process.env.TELNYX_V2_RN_HOST;
const platform = process.argv[2] || 'android';
if (!['ios', 'android'].includes(platform)) throw new Error('Expected ios or android');
if (!host) throw new Error('Set TELNYX_V2_RN_HOST to the existing RN0.79/Nitro0.16 host checkout');
const Metro = require(path.join(host, 'node_modules/metro'));
const { getDefaultConfig } = require(path.join(host, 'node_modules/expo/metro-config'));
(async () => {
  const config = getDefaultConfig(host);
  // runBuild does not do loadConfig's normalization: include projectRoot explicitly.
  config.watchFolders = [host, __dirname];
  config.resolver.nodeModulesPaths = [path.join(host, 'node_modules')];
  config.resolver.useWatchman = false;
  config.resolver.unstable_enablePackageExports = false;
  config.maxWorkers = 2;
  config.resetCache = true;
  config.reporter = { update() {} };
  await Metro.runBuild(config, {
    entry: path.join(__dirname, 'index.js'),
    bundleOut: path.join(__dirname, platform === 'ios' ? 'ios/index.ios.bundle' : 'android/src/main/assets/index.android.bundle'),
    sourceMap: false,
    platform, dev: false, minify: false,
  });
})().catch(error => { console.error(error); process.exitCode = 1; });
