// The names of the Linux AppImage files and of the Windows update file: the one place that says what the packager calls them, read by the AppImage build (scripts/appimage-build.mjs) and by the release's
// bookkeeping (scripts/ci-desktop.mjs). It uses nothing but this file, so the Windows lane's script can name the AppImages without loading the build's Docker code.

/** The architecture word of the AppImage's file name: the packager calls x64 `x86_64`. */
const FILE_ARCH = { x64: 'x86_64', arm64: 'arm64' };

/** The architectures an AppImage is built for, in the order the release lists them. */
export const APPIMAGE_ARCHES = Object.keys(FILE_ARCH);

function fileArch(arch) {
  if (!Object.hasOwn(FILE_ARCH, arch)) throw new Error(`'${arch}' is not an architecture the AppImage is built for (${APPIMAGE_ARCHES.join(' or ')})`);
  return FILE_ARCH[arch];
}

/** The file name of the AppImage of `version` for `arch`: the one rule the copy-out, the packager's `artifactNames` and the release share. */
export function appImageFileName(version, arch) {
  return `AIM-${version}-linux-${fileArch(arch)}.AppImage`;
}

/** The update file the packager writes beside the Windows installer: the build, the install check and the release all take the name from here. */
export const WINDOWS_UPDATE_FILE = 'latest.yml';

/** The update file the packager writes beside the AppImage: `latest-linux.yml` for x64, `latest-linux-arm64.yml` for arm64. */
export function updateFileName(arch) {
  fileArch(arch);
  return arch === 'x64' ? 'latest-linux.yml' : `latest-linux-${arch}.yml`;
}
