import { RCLONE_FLAG_ALLOWLIST, isAllowedFlag, isDeniedFlag } from './flags.ts';

describe('isAllowedFlag', () => {
  it('refuses the backend options that send a backend through a proxy (R115)', () => {
    const proxied = ['--sftp-socks-proxy=attacker:1080', '--ftp-socks-proxy=x', '--sftp-http-proxy=x', '--webdav-proxy=x', '--s3-x-proxy'];
    expect(proxied.filter((f) => isDeniedFlag(f))).toEqual(proxied);
    expect(proxied.filter((f) => isAllowedFlag(f))).toEqual([]);
    // The pattern alone lets them through: only the deny list stops them.
    expect(RCLONE_FLAG_ALLOWLIST.test('--sftp-socks-proxy=attacker:1080')).toBe(true);
    // Only the name's end decides.
    expect(isAllowedFlag('--s3-proxy-mode=x')).toBe(true);
    expect(isAllowedFlag('--s3-storage-class=proxy')).toBe(true);
  });
});
