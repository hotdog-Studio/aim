// The programs the desktop packager downloads for the desktop app, pinned in ONE small place: Electron's own zip, for each target. Two readers hold the same facts and neither of them types them again: the packager's configuration
// (apps/desktop/electron-builder.config.mjs: Electron's version and the zips' hashes it gives the packager) and the build (scripts/build-desktop.mjs: what the packager
// would have to download, checked before any slow step). The packager itself does the download, once, when the build runs with `--fetch` (the AppImage build does, in its
// container), and keeps the zips in its own cache; no other script fetches them. Keep every other kind of fact out of here. A data module: it imports nothing and reads nothing.

/** Electron's version, pinned: the installed package's own (scripts/desktop-config.test.mjs compares them). */
export const ELECTRON_VERSION = '45.3.4';

/** Electron's zip for a platform and architecture, as the packager names it (Node's platform name). */
export const electronZipName = (platform, arch) => `electron-v${ELECTRON_VERSION}-${platform}-${arch}.zip`;

/** Where Electron's release assets are (the folder the downloader and its cache key are made from). */
export const ELECTRON_RELEASE_URL = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}`;

/** The SHA-256 of each zip the packager downloads for a target: Windows x64 and the two Linux ones (the release's own, equal to `checksums.json` of the installed electron package; a test compares them). */
export const ELECTRON_CHECKSUMS = {
  [electronZipName('win32', 'x64')]: 'b177908b5c48dad990612d7861fc8f03f8c06be0ca3351383a83cc11dd8e9144',
  [electronZipName('linux', 'x64')]: '696689916f56fc12dd3085527351751ff0845c37eda45df420fc0d7aecc841f3',
  [electronZipName('linux', 'arm64')]: '619d0431bc7653acb10af4f803538322b8665926daf0938b87e6139ffb004b9d',
};

/** The hosts the packager's downloads may come from, and the hosts a redirect may lead to (by name: the downloader refuses any other, and a subdomain of one is the same host). */
export const PACKAGER_HOSTS = { allowed: ['github.com'], redirects: ['github.com', 'githubusercontent.com'] };
