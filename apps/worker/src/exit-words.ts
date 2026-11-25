// The words for an exit code that is Windows' loader's and not the program's (Task w3vcrt, Jenkins build 13): a bundled tool that exits 3221225781 is 0xC0000135,
// STATUS_DLL_NOT_FOUND, the loader could not find a DLL the program imports (Microsoft's Visual C++ runtime on a PC that has none). A person reads the sentence, not the number
// (which is kept). A POSIX exit code is 0 to 255, so no code here can come from another system. scripts/exit-words.mjs says the same sentence in the real-tool gate, and
// scripts/exit-words.test.mjs pins the two together.

/** What 0xC0000135 means, in the words the real-tool gate uses too. */
export const DLL_NOT_FOUND_WORDS = 'Windows could not start it: a DLL it needs is missing (0xC0000135)';

/** STATUS_DLL_NOT_FOUND as Node reports it (unsigned) and as a signed 32-bit number. */
const DLL_NOT_FOUND: ReadonlySet<number> = new Set([0xc0000135, -1_073_741_515]);

/** `: <words>` for a code this knows, else nothing: what follows an exit number that a sentence of its own already shows. */
export function exitWordsAfter(code: number | null): string {
  const words = exitCodeWords(code);
  return words === undefined ? '' : `: ${words}`;
}

/** `exited with code 3` as every failed tool run says it, with the words after the number when the code is one this knows (a bundled tool the loader could not start). */
export function exitedWithCode(code: number | null): string {
  return `exited with code ${code}${exitWordsAfter(code)}`;
}

/** The words for a tool's exit code, or undefined when it is not one this knows. */
export function exitCodeWords(code: number | null): string | undefined {
  return code !== null && DLL_NOT_FOUND.has(code) ? DLL_NOT_FOUND_WORDS : undefined;
}
