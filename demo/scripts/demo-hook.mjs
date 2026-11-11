// The demo's Script exporter (Task 179): runs after each job with the job manifest on stdin (docs/operations.md, "Script exporter") and
// leaves what it was given in /import/script/job-<id>.json, so a person can open it. A `.mjs` script runs under the worker's own Node,
// so no executable bit is needed on a checkout from any OS. docker-compose.demo.yml mounts this folder read-only as /config/scripts.
import { Buffer } from 'node:buffer';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const dir = '/import/script';
await mkdir(dir, { recursive: true });
await writeFile(path.join(dir, `job-${process.env.AIM_JOB_ID ?? 'unknown'}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`demo hook: wrote job-${process.env.AIM_JOB_ID}.json (${manifest.files?.length ?? 0} files)\n`);
