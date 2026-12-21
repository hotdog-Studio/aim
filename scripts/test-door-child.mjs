// The door in a process of its own, for the test that kills it with requests open (scripts/lan-door-hostile.test.mjs, hostile request 20). TEST ONLY: it stands the
// listening part on 127.0.0.1 (the policy of scripts/lan-door.mjs never allows loopback), takes `<listen port> <web port>` as arguments, and writes one line to its
// standard output once it holds the address. Nothing in the real door reads arguments; this file is not copied into any build.
import process from 'node:process';
import { createDoor } from './lan-door.mjs';

const [listenPort, webPort] = process.argv.slice(2).map(Number);
const door = createDoor({
  listenPort,
  webPort,
  chooseAddresses: () => ({ chosen: [{ address: '127.0.0.1', family: 4, interface: 'lo' }], overflow: [] }),
  report: (object) => process.stdout.write(`${JSON.stringify(object)}\n`),
});
await door.start();
