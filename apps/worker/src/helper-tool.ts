// The Windows helper in the tools report (Task 205): `aim-helper.exe` is found by its own path, as a file, the way the worker starts it
// (`startOwnHelper` refuses a relative path and a missing file), never by looking for it in the tools folder or on PATH. Like every other
// answer of the report it is a file-system fact: nothing is started, so a helper that is there but too old for cameras (it lists no
// `wpd.*` command in its `hello`) is found; the `wpd` source type is then registered all the same and an instance of it is refused (`sources/wpd.ts`), which the worker says in its log and in one report.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { HELPER_TOOL } from './tool-needs.ts';
import type { ToolLookup } from './tool-needs.ts';

/** `base`, except that the helper's name is answered from `file` (the path the worker starts the helper from). */
export function withHelperTool(base: ToolLookup, file: string, exists: (file: string) => boolean = existsSync): ToolLookup {
  return (name) => {
    if (name !== HELPER_TOOL) return base(name);
    const found = path.isAbsolute(file) && exists(file);
    return Promise.resolve(found ? { name, path: file, via: 'tools', runnable: true } : undefined);
  };
}
