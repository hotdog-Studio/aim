// check-rulings.mjs — every ruling number cited in code or tests resolves to a live entry in the register (RX-10, Task 174).
//
//   node scripts/check-rulings.mjs            # exit 1 listing each offending citation (file:line  R<n>  why)
//   node scripts/check-rulings.mjs --list     # also print the citations that resolve to a RETIRED or UNUSED entry (informational)
//
// A citation is an `R<n>` word (R81, R743; R800-R933 counts both ends) in a tracked source file. It is refused when the register
// (`docs/superpowers/plans/rulings-register.md`, headings `### R<n> — <area> — <STATUS>`) has no entry for it, or the entry's status
// is SUPERSEDED or LOST: cite the ruling that replaced it, or write the missing entry. A line that cites a superseded ruling beside
// its replacement ("R703, which amends R699") is fine. `corepack pnpm test:scripts` runs it through `check-rulings.test.mjs`.
//
// Reads the tracked sources (a directory walk with the same exclusions where there is no `.git`, as in `preflight:linux`'s archive tree).
// Docs are not read: the spec and the plan are area D's. A quoted camera model on a line that names `camera` or `model` (Canon's
// 'R5') is not a ruling.
import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { listFiles } from './list-files.mjs';

export const REGISTER = 'docs/superpowers/plans/rulings-register.md';

/** Tracked files that count as "code or tests": sources, scripts, pipeline and container files. The register, the plan and other docs are not. */
const EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.sh', '.yml', '.yaml'];
const SOURCE = { test: (file) => EXTENSIONS.some((e) => file.endsWith(e)) || /(?:^|\/)(?:Jenkinsfile|Dockerfile)/.test(file) };
const SKIPPED = /^(?:docs\/|test\/fixtures\/|\.superpowers\/|pnpm-lock\.yaml$)/;

// `R12` as a word (R3D, HDR2 and R2_BUCKET are other tokens). There is no R0.
const CITE = /(?<!\w)R([1-9]\d{0,3})(?!\w)/g;
// Not rulings: Canon's "EOS R5" and the camera string 'R5', which the transform and PTP tests use as a model name.
const MODEL_BEFORE = 'EOS ';
const QUOTES = new Set(['"', "'", '`']);
const NAMES_A_MODEL = /\b(?:camera|model)\b/i;

/** The register's entries: Map<number, status> from the `### R<n> — <area> — <STATUS…>` headings. */
export function parseRegister(text) {
  const entries = new Map();
  for (const line of text.split('\n')) {
    if (!line.startsWith('### R')) continue;
    const parts = line.slice(4).split(' — ');
    const n = /^R(\d+)$/.exec(parts[0] ?? '')?.[1];
    if (n !== undefined) entries.set(Number(n), parts.slice(2).join(' — ').trim());
  }
  return entries;
}

/** Whether a status says the number must not be cited. */
export const isDead = (status) => /^(?:SUPERSEDED|LOST)\b/.test(status);

/** Whether a status is a retired or never-written number: allowed (history, a retirement note) but listed with --list. */
export const isHistory = (status) => /^(?:RETIRED|UNUSED)\b/.test(status);

/** The numbers a SUPERSEDED status names as the replacement (`by R542`), without the entry itself. */
export function replacements(n, status) {
  return [...status.matchAll(/\bby R(\d+)/g)].map((m) => Number(m[1])).filter((m) => m !== n);
}

/** Every citation in `text`: [{ line, n, content }]. */
export function citations(text) {
  const found = [];
  for (const [i, content] of text.split('\n').entries()) {
    for (const m of content.matchAll(CITE)) {
      const before = content.slice(0, m.index);
      const after = content[m.index + m[0].length];
      if (before.endsWith(MODEL_BEFORE) || (QUOTES.has(content[m.index - 1] ?? '') && content[m.index - 1] === after && NAMES_A_MODEL.test(content))) continue;
      found.push({ line: i + 1, n: Number(m[1]), content });
    }
  }
  return found;
}

/** The refused citations of `files` ({ file, text }) against `entries`, and the ones that cite history. */
export function check(entries, files) {
  const refused = [];
  const history = [];
  for (const { file, text } of files) {
    for (const { line, n, content } of citations(text)) {
      const status = entries.get(n);
      if (status === undefined) refused.push({ file, line, n, why: 'no entry in the register' });
      else if (isDead(status)) {
        const cited = new Set(citations(content).map((c) => c.n));
        const beside = replacements(n, status).some((m) => cited.has(m));
        if (!beside) refused.push({ file, line, n, why: `the entry is ${status}` });
      } else if (isHistory(status)) history.push({ file, line, n, why: status });
    }
  }
  return { refused, history };
}

/** Reads the register and the tracked sources of the checkout at `root`. */
export function load(root) {
  const entries = parseRegister(readFileSync(path.join(root, REGISTER), 'utf8').replaceAll('\r\n', '\n'));
  const tracked = listFiles(root)
    .filter((f) => SOURCE.test(f) && !SKIPPED.test(f) && !f.startsWith('scripts/check-rulings'));
  const files = tracked.map((file) => ({ file, text: readFileSync(path.join(root, file), 'utf8') }));
  return { entries, files };
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '..');
  const { entries, files } = load(root);
  const { refused, history } = check(entries, files);
  const fmt = (r) => `${r.file}:${r.line}  R${r.n}  ${r.why}`;
  if (process.argv.includes('--list')) for (const r of history) console.log(`history  ${fmt(r)}`);
  for (const r of refused) console.error(fmt(r));
  console.log(`check-rulings: ${entries.size} register entries, ${files.length} files, ${refused.length} refused, ${history.length} cite retired or unused entries`);
  process.exit(refused.length === 0 ? 0 : 1);
}
