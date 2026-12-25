// list-files.mjs — the files of a checkout, as the repo's check script (check-state-fetches) reads them.
//
// In a git checkout (a `.git` at the root) it is `git ls-files`: exactly the tracked files. Anywhere else, such as the `git archive` tree
// `preflight:linux` runs `test:scripts` in, or a release tarball, it walks the directory and leaves out what .gitignore keeps out of a
// checkout (node_modules, build output, generated cards and results), so the two give the same files for a clean tree.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { git } from './git.mjs';

/** Directory names skipped at any depth (the .gitignore entries that are bare names, plus `.git` itself). */
const SKIPPED_NAMES = new Set(['.git', 'node_modules', '.aim', '.next', 'dist', 'coverage', 'results', '.superpowers', '.scannerwork', '.claude']);

/** Directories skipped by their path from the root (the .gitignore entries that name a place). */
const SKIPPED_PATHS = new Set(['config', 'e2e/camera', 'e2e/config', 'e2e/drop', 'e2e/fake', 'e2e/import', 'apps/web/cypress/screenshots', 'apps/web/cypress/videos',
  'vendor', 'aim-desktop', 'aim-appimage', 'docs/superpowers', 'scripts/sdd', 'apps/desktop/build/icons',
  // what the Linux desktop check leaves in the folder it is run from (CHECK_FOLDER and DOWNLOADS of scripts/desktop-check-linux.mjs)
  'desktop-check', 'Téléchargements']);

/** Folders whose subdirectories are generated and ignored while the files directly in them are tracked (test/fixtures/cards/README.md). */
const SKIPPED_SUBDIRECTORIES_OF = new Set(['test/fixtures/cards']);

/** Every file under `root` as a posix path relative to it, sorted, without the ignored directories. */
export function walkFiles(root) {
  const found = [];
  const visit = (relDir) => {
    for (const entry of readdirSync(path.join(root, relDir), { withFileTypes: true })) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_NAMES.has(entry.name) && !SKIPPED_PATHS.has(rel) && !SKIPPED_SUBDIRECTORIES_OF.has(relDir)) visit(rel);
      } else if (entry.isFile() && entry.name !== '.git') {
        found.push(rel);
      }
    }
  };
  visit('');
  // Code-unit order, as git ls-files lists paths (not the locale's).
  return found.toSorted((a, b) => (a < b ? -1 : Number(a > b)));
}

/** The tracked files of the checkout at `root`, or, with no `.git` there, the files found by walking it. */
export function listFiles(root) {
  if (!existsSync(path.join(root, '.git'))) return walkFiles(root);
  return git(root, ['ls-files', '-z']).split('\0').filter(Boolean);
}
