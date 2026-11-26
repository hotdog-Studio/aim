// The packager's configuration for the Linux app and its .deb (design 6.10, Task 231): `corepack pnpm build:desktop --target=linux` passes THIS file to electron-builder as `--config`
// (scripts/build-desktop.mjs), the Windows build passes electron-builder.config.mjs. Both come from one function; the Linux one adds the two facts of the packaged package.json
// that the .deb needs (its homepage and the desktop name), which the Windows installer must not carry. scripts/desktop-config.test.mjs pins the difference.
import { createConfig } from './electron-builder.config.mjs';

export default createConfig({ target: 'linux' });
