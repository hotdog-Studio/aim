/** Escape as a keyboard sends it, through the debugger, so the browser's own close request for a modal dialog sees it. */
export function pressEscape(): void {
  cy.window({ log: false }).then((win) => win.focus());
  for (const type of ['keyDown', 'keyUp']) {
    cy.then(() =>
      Cypress.automation('remote:debugger:protocol', {
        command: 'Input.dispatchKeyEvent',
        params: { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
      }),
    );
  }
}
