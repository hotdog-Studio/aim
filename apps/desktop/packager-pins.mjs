// The programs the desktop packager downloads for the unpacked Linux app, pinned in ONE small place (design 6.10, Task 231): Electron's own zips. Three readers hold the same facts and none of them types them again: the packager's configuration
// (apps/desktop/electron-builder.config.mjs: Electron's version and the zips' hashes it gives the packager), the build (scripts/build-desktop.mjs: what the packager
// would have to download, checked before any slow step) and the fetcher that puts them where the packager looks (scripts/fetch-packager.mjs, run once as a layer of the
// lane image). The lane image's hash takes in THIS file and the fetcher and nothing else of them, so a change to the build or the configuration that is not a pin
// does not fetch the zips again: keep every other kind of fact out of here. A data module: it imports nothing and reads nothing.

/** Electron's version, pinned: the installed package's own (scripts/desktop-config.test.mjs compares them). */
export const ELECTRON_VERSION = '45.3.4';

/** Electron's zip for a platform and architecture, as the packager names it (Node's platform name, `win32` or `linux`). */
export const electronZipName = (platform, arch) => `electron-v${ELECTRON_VERSION}-${platform}-${arch}.zip`;

/** Where Electron's release assets are (the folder the downloader and its cache key are made from). */
export const ELECTRON_RELEASE_URL = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}`;

/** The SHA-256 of each zip the packager downloads for a target: Windows x64, Linux x64 and Linux arm64 (the release's own, equal to `checksums.json` of the installed electron package; a test compares them). */
export const ELECTRON_CHECKSUMS = {
  [electronZipName('win32', 'x64')]: 'b177908b5c48dad990612d7861fc8f03f8c06be0ca3351383a83cc11dd8e9144',
  [electronZipName('linux', 'x64')]: '696689916f56fc12dd3085527351751ff0845c37eda45df420fc0d7aecc841f3',
  [electronZipName('linux', 'arm64')]: '619d0431bc7653acb10af4f803538322b8665926daf0938b87e6139ffb004b9d',
};

/** The hosts the fetcher may ask, and the hosts a redirect may lead to (by name: the downloader refuses any other, and a subdomain of one is the same host). */
export const PACKAGER_HOSTS = { allowed: ['github.com'], redirects: ['github.com', 'githubusercontent.com'] };
