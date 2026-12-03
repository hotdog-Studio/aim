// The packager's configuration for the Linux app (design 6.10): `corepack pnpm build:desktop --target=linux --dir` passes THIS file to electron-builder as `--config`
// (scripts/build-desktop.mjs), the Windows build passes electron-builder.config.mjs. Both come from one function; the Linux one adds the one fact of the packaged package.json
// that the Windows installer must not carry (the desktop name). scripts/desktop-config.test.mjs pins the difference.
import { createConfig } from './electron-builder.config.mjs';

export default createConfig({ target: 'linux' });
