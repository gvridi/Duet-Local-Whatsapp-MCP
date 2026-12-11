const path = require('node:path');

function profileDirectory({ platform = process.platform, packaged, executable, sourceRoot, appData }) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  // A macOS executable is inside a signed .app bundle. Never write profiles there.
  if (platform === 'darwin') return paths.join(appData, 'WhatsApp Duet');
  const root = packaged ? paths.dirname(paths.dirname(executable)) : sourceRoot;
  return paths.join(root, '.duet-data');
}

// Chromium keeps WhatsApp Web's data up to 164 characters below the profile folder
// (Code Cache, and Service Worker CacheStorage inside each account partition). Windows
// refuses paths over 259 characters by default, so a deep profile folder makes WhatsApp Web
// fail to save and show "A database error occurred on your browser. Please relink your device."
const WINDOWS_MAX_PATH = 259;
const DEEPEST_STORAGE_BELOW_PROFILE = 164;
function profilePathWarning(profile, platform = process.platform) {
  if (platform !== 'win32' || !profile) return null;
  if (profile.length + DEEPEST_STORAGE_BELOW_PROFILE <= WINDOWS_MAX_PATH) return null;
  const maxProfileLength = WINDOWS_MAX_PATH - DEEPEST_STORAGE_BELOW_PROFILE;
  return {
    code: 'profile_path_too_long',
    profile,
    profileLength: profile.length,
    maxProfileLength,
    message: `Duet's profile folder path is ${profile.length} characters long (${profile}). WhatsApp Web stores files up to ${DEEPEST_STORAGE_BELOW_PROFILE} characters below it, which goes past the Windows path limit of ${WINDOWS_MAX_PATH + 1} characters. WhatsApp Web then fails with "A database error occurred on your browser" and linking does not work, even after scanning the QR code. Move the Duet folder to a short path such as C:\\duet (profile path at most ${maxProfileLength} characters) and open it from there.`
  };
}

function browserUserAgent(chrome, platform = process.platform) {
  const identity = platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7'
    : platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64';
  // Chrome on Apple Silicon also uses the reduced Intel Mac identity.
  return `Mozilla/5.0 (${identity}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}

module.exports = { profileDirectory, profilePathWarning, browserUserAgent };
