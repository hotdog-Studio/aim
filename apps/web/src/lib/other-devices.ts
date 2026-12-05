// The words and the small rules of the Settings section "Other devices" (design 6.7), apart from the component so a unit test can reach them.
// The shell chooses every sentence about the door (`apps/desktop/src/texts.ts`); what is here is the page's own text and how a failed call is shown.

/** The section's own anchor, inside the pane "Desktop app" (the tray's "Other devices…" opens the app at the pane: `DESKTOP_APP_ANCHOR`). */
export const OTHER_DEVICES_ANCHOR = 'other-devices';

/** The anchor of the Account section, which the section links to while no browser sign-in exists. */
export const ACCOUNT_ANCHOR = 'account';

/** How often the section asks the shell for the state while it is shown and the switch is on. */
export const POLL_MS = 3000;

/** What the section says while no browser sign-in user exists: another device can only sign in with a name and a password. */
export const NEEDS_SIGN_IN = 'Other devices sign in with a name and password. Create the browser sign-in first.';

/** What the section says when the login is off (`AIM_AUTH=off`): the shell refuses too, with the same sentence (`PROBLEM_LOGIN_OFF`; `web-mirror.test.ts` compares them). */
export const LOGIN_OFF = 'Other devices need the sign-in to be on.';

/** The two standing sentences under the switch: the connection is plain http, and what Windows asks. */
export const NOT_ENCRYPTED = 'The connection is not encrypted. Use this only on a network you trust.';
export const FIREWALL = 'Windows may ask to allow "Node.js JavaScript Runtime" through its firewall: that is AIM. An administrator has to allow it for private networks.';

/** What a call that failed without a sentence of the shell's is shown as. */
export const CALL_FAILED = 'AIM could not change that just now.';

/** The longest sentence of the shell that is shown; the shell's own are far shorter, and nothing longer is text of its. */
const MAX_SENTENCE = 300;

/** The part of an error that the shell's refusal put in: the sentence. Anything that is not a short message is the general sentence. */
export function sentenceOf(error: unknown): string {
  if (!(error instanceof Error)) return CALL_FAILED;
  const message = error.message.trim();
  return message === '' || message.length > MAX_SENTENCE ? CALL_FAILED : message;
}
