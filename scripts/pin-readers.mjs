// The two readers of the pins the repo keeps in text files (moved out of scripts/lane-tools.mjs, which holds the lane's install steps and changes with them): the Dockerfile's
// `ARG <name>=<value>` lines and the ASC MHL requirements. The tools manifest's checks and the fetch read the pins through these, so the lane image's tag no longer depends on the lane's
// tool list. scripts/lane-tools.mjs exports both as it always did.
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

/** The `ascmhl==<version>` pin of scripts/ascmhl-requirements.txt (R506), or undefined when the file has none. */
export function ascmhlVersion(text = readFileSync(new URL('ascmhl-requirements.txt', import.meta.url), 'utf8')) {
  return /^ascmhl==(\d[\w.]{0,15}) /m.exec(text)?.[1];
}

/** The value of the Dockerfile's `ARG <name>=<value>` line, or undefined when there is none. */
export function dockerfilePin(dockerfile, name) {
  const prefix = `ARG ${name}=`;
  const line = dockerfile.split('\n').find((l) => l.startsWith(prefix));
  const value = line?.slice(prefix.length).trim();
  return value === '' ? undefined : value;
}
