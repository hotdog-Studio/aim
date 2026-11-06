import type { ReactElement } from 'react';

// The glyphs are Material Symbols (outlined), Google, Apache License 2.0, inlined as SVG like the
// brand mark in TopBar (no icon library, R328). Paths from the google/material-design-icons
// repository, symbols/web/<name>/materialsymbolsoutlined/<name>_24px.svg, fetched 2026-11-06 (R340).

const GLYPH = 'size-4 fill-current';

/** Material Symbols "notifications" (outlined). */
export function BellIcon(): ReactElement {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 -960 960 960" className={GLYPH}>
      <path d="M160-200v-80h80v-280q0-83 50-147.5T420-792v-28q0-25 17.5-42.5T480-880q25 0 42.5 17.5T540-820v28q80 20 130 84.5T720-560v280h80v80H160Zm320-300Zm0 420q-33 0-56.5-23.5T400-160h160q0 33-23.5 56.5T480-80ZM320-280h320v-280q0-66-47-113t-113-47q-66 0-113 47t-47 113v280Z" />
    </svg>
  );
}

/** Material Symbols "logout" (outlined). */
export function LogoutIcon(): ReactElement {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 -960 960 960" className={GLYPH}>
      <path d="M200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h280v80H200v560h280v80H200Zm440-160-55-58 102-102H360v-80h327L585-622l55-58 200 200-200 200Z" />
    </svg>
  );
}
