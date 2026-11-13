// A second AIM process for the instance-lock tests: takes the lock of the folder in argv[2] the way main.ts does.
//   hold   prints `locked`, keeps the lock until stdin closes, releases it and exits 0
//   start  takes the lock and releases it at once; a refused start prints its message on stderr and exits with its code
import { once } from 'node:events';
import { acquireInstanceLock, startFailure } from '../../src/config-dir.ts';

const [dir, mode] = process.argv.slice(2);
try {
  const release = await acquireInstanceLock(dir!);
  console.log(`locked ${process.pid}`);
  if (mode === 'hold') {
    process.stdin.resume();
    await once(process.stdin, 'end');
  }
  await release();
} catch (e) {
  const failure = startFailure(e);
  if (failure === undefined) throw e;
  console.error(failure.message);
  process.exit(failure.code);
}
