// The one string order the e2e suite sorts and compares by (SW-A-10). `localeCompare` follows the
// host's ICU data: it puts `a.txt` before `B.txt`, and a file name beside its punctuation-stripped
// twin, so a list sorted on Jenkins could differ from one sorted here. Like stack.ts, this has no
// state and needs no Node, so a spec, a task and a unit test all import it.

/** Orders strings by Unicode code point (a name's characters, not its UTF-16 halves), for a sort. */
export function byCodePoint(a: string, b: string): number {
  const left = Array.from(a, (ch) => ch.codePointAt(0) ?? 0);
  const right = Array.from(b, (ch) => ch.codePointAt(0) ?? 0);
  const common = Math.min(left.length, right.length);
  for (let i = 0; i < common; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}
