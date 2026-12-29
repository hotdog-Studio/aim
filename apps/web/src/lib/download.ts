/**
 * Offers `value` to the person as a downloaded JSON file called `name`: a Blob behind an object URL, a link with `download` that is
 * clicked, then taken away. The URL is let go in a later turn of the event loop: some browsers cancel a download whose URL goes at once.
 */
export function downloadJson(name: string, value: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
