// Tests for the theme script check scripts/smoke.mjs runs on the built page (SW-B-08). Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HEAD_SCRIPT } from '../apps/web/src/lib/theme.ts';
import { themeScriptProblem } from './theme-script.mjs';

const page = (body) => `<!DOCTYPE html><html lang="en"><head><title>Sign in · AIM</title></head><body class="x">${body}</body></html>`;
const SCRIPT = `<script>${HEAD_SCRIPT}</script>`;
const SKIP = '<a href="#main">Skip to content</a>';

describe('themeScriptProblem', () => {
  it('passes a page whose body opens with the script, then the skip link', () => {
    assert.equal(themeScriptProblem(page(`<div hidden></div>${SCRIPT}${SKIP}<main>Sign in</main>`), HEAD_SCRIPT), undefined);
  });

  it('fails a page without the script, and one whose script differs from the layout’s', () => {
    assert.match(themeScriptProblem(page(`${SKIP}<main></main>`), HEAD_SCRIPT), /no inline <script>/);
    const changed = `<script>${HEAD_SCRIPT.replace('aim-theme', 'other-key')}</script>`;
    assert.match(themeScriptProblem(page(`${changed}${SKIP}`), HEAD_SCRIPT), /no inline <script>/);
  });

  it('fails a script that is not inline (an external one is a request the first paint does not wait for)', () => {
    assert.match(themeScriptProblem(page(`<script src="/theme.js" defer></script>${SKIP}`), HEAD_SCRIPT), /no inline <script>/);
  });

  it('fails a script in <head>: the layout keeps it out of there on purpose', () => {
    const html = `<!DOCTYPE html><html><head>${SCRIPT}</head><body>${SKIP}</body></html>`;
    assert.match(themeScriptProblem(html, HEAD_SCRIPT), /not inside <body>/);
  });

  it('fails a script after the skip link: the first content could paint before it runs', () => {
    assert.match(themeScriptProblem(page(`${SKIP}${SCRIPT}`), HEAD_SCRIPT), /comes after "Skip to content"/);
  });

  it('says so when the page has no first content to place the script before', () => {
    assert.match(themeScriptProblem(page(SCRIPT), HEAD_SCRIPT), /has no "Skip to content"/);
  });
});
