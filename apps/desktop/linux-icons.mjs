// The one fact the packager's configuration and the icon renderer share (design 6.10, Task 231): the folder of PNG files by size, below the build resources folder, that the packager installs into
// the icon theme as the Linux package's icons. A module of constants and nothing else, so that scripts/app-icons.mjs can be run on its own without loading the configuration (which reads the release's
// version when it is loaded).
export const LINUX_ICON_FOLDER = 'icons/linux';
