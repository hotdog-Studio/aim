import type { Rcd } from './rcd.ts';

/** The backends whose own options (`--<backend>-<option>=<value>`) an instance may set. */
const FLAG_BACKENDS = ['s3', 'drive', 'b2', 'sftp', 'smb', 'onedrive', 'azureblob', 'gcs', 'webdav', 'ftp'];
/** The bare global switches an instance may set. */
const FLAG_SWITCHES = ['fast-list', 'no-check-dest', 'ignore-checksum', 'size-only'];

/**
 * The `extra_flags` an rclone instance may add to rcd: backend options and four safe switches. A
 * backend option always carries its value after `=` (a boolean one as `=true`, R129): every
 * instance's flags share one rcd argv, where a value-taking option without one would take the
 * next instance's flag as its value.
 */
export const RCLONE_FLAG_ALLOWLIST = new RegExp(
  `^--(${FLAG_BACKENDS.join('|')})-[a-z0-9-]+=.*$|^--(${FLAG_SWITCHES.join('|')})$`,
);

/**
 * The endings of backend option names the allowlist's pattern would let through but rcd must
 * never get: options that run a program (R105), and options that point a backend elsewhere (a
 * proxy included) or carry a credential (R115). rcd's flags apply to every remote of that backend,
 * so one `--sftp-host=attacker` would send each sftp remote's stored password to the attacker.
 */
const DENIED_ENDINGS = [
  '-command',
  '-host',
  '-url',
  '-endpoint',
  '-proxy',
  '-socks-proxy',
  '-port',
  '-user',
  '-pass',
  '-password',
  '-key',
  '-key-file',
  '-key-pem',
  '-token',
  '-token-url',
  '-auth-url',
  '-sas-url',
  '-account',
  '-access-key-id',
  '-secret-access-key',
  '-service-account-file',
  '-service-account-credentials',
  '-shared-credentials-file',
  '-profile',
  '-session-token',
  '-impersonate',
  '-client-id',
  '-client-secret',
];

/**
 * Whether `flag`'s option name (the text after `--` up to the first `=`) ends in one of
 * `DENIED_ENDINGS` or is `sftp-ssh`; the one deny rule of the schema, `validate()` and rcd's flags.
 */
export function isDeniedFlag(flag: string): boolean {
  const name = flag.slice(2).split('=', 1)[0]!;
  return name === 'sftp-ssh' || DENIED_ENDINGS.some((ending) => name.endsWith(ending));
}

/** Whether rcd may be started with `flag`: on the allowlist and not denied. */
export const isAllowedFlag = (flag: string): boolean => RCLONE_FLAG_ALLOWLIST.test(flag) && !isDeniedFlag(flag);

/**
 * What the exporter asks of rcd: an `Rcd`, the worker's shared one, or a test's stand-in. A job
 * id is opaque: what `copyFile` returned, handed back to `jobStatus`, `stopJob` and as the
 * `job/<id>` name `stats` takes, which the shared rcd translates for the child that issued it (R109);
 * the copy itself runs in a stats group of the shared rcd's naming (141).
 */
export type RcClient = Pick<Rcd, 'ensure' | 'listRemotes' | 'fsInfo' | 'stat' | 'jobStatus' | 'stats' | 'stopJob' | 'list'> & {
  /**
   * Starts the copy and returns its job id. No `group`: a copy's stats group is the façade's to name (the shared rcd
   * runs every copy in a `_group` of its own), so a caller cannot pass one the façade would drop (123).
   */
  copyFile(srcFs: string, srcRemote: string, dstFs: string, dstRemote: string, config?: Record<string, unknown>): Promise<number>;
};
