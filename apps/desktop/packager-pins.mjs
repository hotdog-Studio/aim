// The programs the desktop packager downloads, pinned in ONE small place (design 6.10, Task 231): Electron's own zips and the packager's Linux archives (7-Zip, which
// unpacks fpm's archive, and fpm itself, which writes the .deb). Three readers hold the same facts and none of them types them again: the packager's configuration
// (apps/desktop/electron-builder.config.mjs: Electron's version and the zips' hashes it gives the packager), the build (scripts/build-desktop.mjs: what the packager
// would have to download, checked before any slow step) and the fetcher that puts them where the packager looks (scripts/fetch-packager.mjs, run once as a layer of the
// lane image). The lane image's hash takes in THIS file and the fetcher and nothing else of them, so a change to the build or the configuration that is not a pin
// does not fetch 300 MB again: keep every other kind of fact out of here. A data module: it imports nothing and reads nothing.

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

/** Where the packager's own archives (the builder binaries) are: `<this>/<release>/<file>`. */
export const BUILDER_RELEASES_URL = 'https://github.com/electron-userland/electron-builder-binaries/releases/download';

/** The hosts the fetcher may ask, and the hosts a redirect may lead to (by name: the downloader refuses any other, and a subdomain of one is the same host). */
export const PACKAGER_HOSTS = { allowed: ['github.com'], redirects: ['github.com', 'githubusercontent.com'] };

/**
 * The archives the packager fetches for a .deb, by the architecture of the HOST it runs on (it picks them by `process.arch`, whatever the package's own architecture is): the 7-Zip that
 * unpacks the .7z toolset, and fpm itself (a .7z with its own Ruby) from release `fpm@2.1.4`. The packager keeps each, after a download, at `<its cache>/<release>/<file>` and checks the
 * hash before it touches the network; `env` and `type` name the variable of a local copy of the 7-Zip one (the build's pre-check honours it). A test compares each hash with the packager's source.
 * `--dir` needs none of them.
 */
export const LINUX_ARCHIVES = {
  x64: [
    { label: '7-Zip', release: '7zip@1.0.0', file: '7zip-linux-x64.tar.gz', sha256: 'd151bb44b2a9d9bfc52813ce4cac042916394a0ab8a56bd5d221a5dc9ef8d5d7', env: 'ELECTRON_BUILDER_7ZIP_PATH', type: 'file' },
    { label: 'fpm', release: 'fpm@2.1.4', file: 'fpm-1.17.0-ruby-3.4.3-linux-amd64.7z', sha256: '44b0ec6025c14ec137f56180e62675c0eae36233cdce53d0953d9c73ced8989f' },
  ],
  arm64: [
    { label: '7-Zip', release: '7zip@1.0.0', file: '7zip-linux-arm64.tar.gz', sha256: '5aff5034206b78f8261249ceb922b5c7e04c9bdb733784d8f5b6df9732cf1f79', env: 'ELECTRON_BUILDER_7ZIP_PATH', type: 'file' },
    { label: 'fpm', release: 'fpm@2.1.4', file: 'fpm-1.17.0-ruby-3.4.3-linux-arm64v8.7z', sha256: '338b50cfa7f12d745a997d1a3d000bcd0410008050fa7d8c4476a78a61c0564e' },
  ],
};
