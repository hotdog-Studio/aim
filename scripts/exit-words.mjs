// The words for an exit code that is Windows' loader's and not the program's (Task w3vcrt, Jenkins build 13): Hugin's programs "exited 3221225781" on a fresh Windows 11,
// which is 0xC0000135, STATUS_DLL_NOT_FOUND: the loader could not find a DLL the program imports (Microsoft's Visual C++ runtime). The number alone says nothing to a
// person, so where the real-tool gate prints a tool's exit code it adds the sentence, and keeps the number. The worker says the same sentence where a tool it ran did not
// start (apps/worker/src/exit-words.ts; scripts/exit-words.test.mjs pins the two together). Every other exit code is left as it was.

/** What 0xC0000135 means, in the words both places use. */
export const DLL_NOT_FOUND_WORDS = 'Windows could not start it: a DLL it needs is missing (0xC0000135)';

/** STATUS_DLL_NOT_FOUND as Node reports it (unsigned) and as a signed 32-bit number. */
const DLL_NOT_FOUND = new Set([0xc0000135, -1_073_741_515]);

/** The words for `code`, or undefined when it is not one this knows. */
export const exitWords = (code) => (DLL_NOT_FOUND.has(code) ? DLL_NOT_FOUND_WORDS : undefined);
