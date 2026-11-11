// What the built page must carry for the colour theme (SW-B-08), as scripts/smoke.mjs checks it over
// HTTP. A stored Light or Dark reaches <html> before the first paint only if the inline script is in
// the served markup and runs before any content. It opens <body>, not <head>: apps/web/src/app/layout.tsx
// says why (React's hydration of a <head> child, and the text node Cypress's proxy writes there).

/**
 * Why `html` does not ship the theme script where it must, or undefined when it does: `script` (the
 * layout's HEAD_SCRIPT) inline and exactly as the layout writes it, inside <body>, ahead of
 * `firstContent` (the skip link, the first thing in the page).
 */
export function themeScriptProblem(html, script, firstContent = 'Skip to content') {
  const at = html.indexOf(`<script>${script}</script>`);
  if (at === -1) return 'the page carries no inline <script> with the theme script (HEAD_SCRIPT)';
  const body = html.indexOf('<body');
  if (body === -1 || at < body) return 'the theme script is not inside <body>';
  const content = html.indexOf(firstContent);
  if (content === -1) return `the page has no "${firstContent}" to place the theme script before`;
  if (at > content) return `the theme script comes after "${firstContent}": content could paint before it runs`;
  return undefined;
}
