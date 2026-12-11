const { test } = require('node:test');
const assert = require('node:assert/strict');
const { profileDirectory, profilePathWarning, browserUserAgent } = require('../src/platform.cjs');

test('Windows profiles too deep for WhatsApp storage are flagged with the limit, other platforms never', () => {
  assert.equal(profilePathWarning('C:\\duet\\.duet-data', 'win32'), null);
  assert.equal(profilePathWarning('C:\\' + 'x'.repeat(81) + '\\.duet-data', 'win32'), null, '95 characters still fits');
  const deep = 'C:\\Users\\someone\\AppData\\Roaming\\Some App\\workspaces\\' + 'a'.repeat(100) + '\\duet\\.duet-data';
  const warning = profilePathWarning(deep, 'win32');
  assert.equal(warning.code, 'profile_path_too_long');
  assert.equal(warning.profileLength, deep.length);
  assert.equal(warning.maxProfileLength, 95);
  assert.match(warning.message, /database error occurred on your browser/);
  assert.match(warning.message, /C:\\duet/);
  assert.equal(profilePathWarning('C:\\' + 'x'.repeat(82) + '\\.duet-data', 'win32').profileLength, 96);
  assert.equal(profilePathWarning('/Users/test/' + 'a'.repeat(300), 'darwin'), null);
});

test('Mac profiles stay outside the app bundle and are stable across source/installed runs', () => {
  const inputs = { platform: 'darwin', appData: '/Users/test/Library/Application Support', sourceRoot: '/Users/test/Downloads/duet', executable: '/Users/test/Applications/WhatsApp-Duet.app/Contents/MacOS/WhatsApp-Duet' };
  assert.equal(profileDirectory({ ...inputs, packaged: true }), '/Users/test/Library/Application Support/WhatsApp Duet');
  assert.equal(profileDirectory({ ...inputs, packaged: false }), profileDirectory({ ...inputs, packaged: true }));
});

test('Windows packaged profile location remains compatible with existing linked accounts', () => {
  assert.equal(profileDirectory({ platform: 'win32', packaged: true, executable: 'C:\\duet\\release\\WhatsApp-Duet-win32-x64\\WhatsApp-Duet.exe' }), 'C:\\duet\\release\\.duet-data');
  assert.equal(profileDirectory({ platform: 'win32', packaged: false, sourceRoot: 'C:\\duet' }), 'C:\\duet\\.duet-data');
});

test('browser identity follows the platform without leaking the Electron product token', () => {
  assert.match(browserUserAgent('142.0.0.0', 'darwin'), /Macintosh; Intel Mac OS X 10_15_7/);
  assert.doesNotMatch(browserUserAgent('142.0.0.0', 'darwin'), /Windows|Electron/);
  assert.match(browserUserAgent('142.0.0.0', 'win32'), /Windows NT 10.0; Win64; x64/);
});

test('Mac packaging declares permissions, requires signing success and excludes private data', async () => {
  const { packageOptions } = await import('../scripts/package-options.mjs');
  const options = packageOptions({ platform: 'darwin', arch: 'arm64' });
  assert.equal(options.platform, 'darwin');
  assert.equal(options.arch, 'arm64');
  assert.equal(options.osxSign.identity, '-');
  assert.equal(options.osxSign.identityValidation, false, 'Ad-hoc signing must not search for a Developer ID certificate');
  assert.equal(options.osxSign.continueOnError, false);
  assert(options.extendInfo.NSCameraUsageDescription);
  assert(options.extendInfo.NSMicrophoneUsageDescription);
  assert.equal(options.overwrite, false);
  for (const file of ['/.duet-data/session', '/release/.duet-data/session', '/.git/config', '/work/archive.zip']) {
    assert(options.ignore.some(pattern => pattern.test(file)), `Must exclude ${file}`);
  }
  assert.throws(() => packageOptions({ platform: 'darwin', arch: 'ia32' }), /Supported builds/);
});
