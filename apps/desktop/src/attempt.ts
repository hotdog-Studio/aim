// The one small helper the shell's parts share: a call whose failure is nobody's business.

/** Does `action`, and says nothing when it fails: a window that is already gone has nothing to show. */
export function attempt(action: () => void): void {
  try {
    action();
  } catch {
    // Nothing to show it to.
  }
}
