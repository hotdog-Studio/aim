// The version the build carries (`NEXT_PUBLIC_APP_VERSION`, inlined into the web bundle; docs/versioning.md).

/** `vX.Y.Z` for the footer; undefined for no version or "dev" (a local build carries none), so the footer is hidden. */
export function versionLabel(version: string | undefined): string | undefined {
  const bare = (version ?? '').trim().replace(/^v/i, '');
  return bare === '' || bare.toLowerCase() === 'dev' ? undefined : `v${bare}`;
}
