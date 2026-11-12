/**
 * The request header the web app's own timers and reconnects send (as `1`) so that the server
 * authenticates the request in full without sliding the session (the owner's D60). One name, imported
 * by the browser code (`lib/api.ts`, the event hub) and by the server (`server/auth.ts`), so a rename
 * cannot reach one side only. Header names are case-insensitive; the lower-case form is the one a
 * Request's headers report.
 */
export const AUTOMATIC_HEADER = 'x-aim-automatic';
