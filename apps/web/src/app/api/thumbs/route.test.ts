import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobFiles, jobs, migrateDb, users, volumes } from '@aim/core/db';
import { thumbPath, thumbStorePath } from '@aim/core/media';
import { SESSION_COOKIE, createSession } from '../../../server/auth.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import { GET, runtime } from './[rowid]/route.ts';

/** Stands in for a WebP: the route sends the stored bytes as they are. */
const WEBP = Buffer.from('RIFF\u0010\u0000\u0000\u0000WEBPVP8 thumb-10', 'latin1');
/** Stands in for the store's WebP of a content: another picture than the job folder's. */
const STORED = Buffer.from('RIFF\u0010\u0000\u0000\u0000WEBPVP8 stored-160', 'latin1');
const SUM = 'ab0123456789abcdef0123456789abcd';
const SUM_GONE = 'cd0123456789abcdef0123456789abcd';
const FILE = { relpath: 'DCIM/100MSDCF/DSC00010.ARW', size: 24_100_000, mtime: 1_759_312_800 };

let configDir: string;
let cookie: string;

const get = (rowid: string, withSession = true): Promise<Response> =>
  GET(new Request(`http://localhost/api/thumbs/${rowid}`, { headers: withSession ? { cookie } : {} }), {
    params: Promise.resolve({ rowid }),
  });

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-thumbs-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  const db = getDb();
  migrateDb(db);
  db.insert(volumes).values({ id: 'v1', label: 'SONY', last_seen: '2026-10-01T00:00:00Z' }).run();
  db.insert(jobs)
    .values([
      { id: 1, volume_id: 'v1', status: 'success', started_at: '2026-10-01T10:00:00Z' },
      { id: 2, volume_id: 'v1', status: 'success', started_at: '2026-10-02T10:00:00Z' },
    ])
    .run();
  db.insert(jobFiles)
    .values([
      // Job 1 imported these: 10 has its thumbnail, 11 has none, 12 is flagged but its file is gone.
      { id: 10, job_id: 1, ...FILE, status: 'imported', thumb: 1 },
      { id: 11, job_id: 1, relpath: 'DCIM/100MSDCF/DSC00011.ARW', size: 5, mtime: 7, status: 'imported', thumb: 0 },
      { id: 12, job_id: 1, relpath: 'DCIM/100MSDCF/DSC00012.ARW', size: 5, mtime: 7, status: 'imported', thumb: 1 },
      // Job 2 found them again: 20 is file 10, 21 is file 11; 22 has 10's relpath but another size.
      { id: 20, job_id: 2, ...FILE, status: 'skipped', reason: 'already_imported', previous_job_id: 1 },
      { id: 21, job_id: 2, relpath: 'DCIM/100MSDCF/DSC00011.ARW', size: 5, mtime: 7, status: 'skipped', reason: 'already_imported', previous_job_id: 1 },
      { id: 22, job_id: 2, ...FILE, size: 1, status: 'skipped', reason: 'already_imported', previous_job_id: 1 },
      // The store: 30 has its thumbnail by checksum, 31 has the file gone, 32 holds a checksum that is no checksum, 33 has none, 34 and 35 hold a valid checksum with a thumb that is no size; 40 is an
      // older row of 30's content with no thumbnail of its own.
      { id: 30, job_id: 1, relpath: 'DCIM/100MSDCF/DSC00030.ARW', size: 5, mtime: 7, status: 'imported', thumb: 160, checksum: SUM },
      { id: 31, job_id: 1, relpath: 'DCIM/100MSDCF/DSC00031.ARW', size: 5, mtime: 7, status: 'imported', thumb: 160, checksum: SUM_GONE },
      { id: 32, job_id: 1, relpath: 'DCIM/100MSDCF/DSC00032.ARW', size: 5, mtime: 7, status: 'imported', thumb: 160, checksum: '../../../etc/passwd' },
      { id: 33, job_id: 1, relpath: 'DCIM/100MSDCF/DSC00033.ARW', size: 5, mtime: 7, status: 'imported', thumb: 160, checksum: null },
      { id: 34, job_id: 1, relpath: 'DCIM/100MSDCF/DSC00034.ARW', size: 5, mtime: 7, status: 'imported', thumb: 2, checksum: SUM },
      { id: 35, job_id: 1, relpath: 'DCIM/100MSDCF/DSC00035.ARW', size: 5, mtime: 7, status: 'imported', thumb: 1000, checksum: SUM },
      { id: 40, job_id: 2, relpath: 'DCIM/100MSDCF/OLD.ARW', size: 5, mtime: 7, status: 'imported', thumb: 0, checksum: SUM },
    ])
    .run();
  await mkdir(path.dirname(thumbPath(configDir, 1, 10)), { recursive: true });
  await writeFile(thumbPath(configDir, 1, 10), WEBP);
  await mkdir(path.dirname(thumbStorePath(configDir, 160, SUM)), { recursive: true });
  await writeFile(thumbStorePath(configDir, 160, SUM), STORED);

  const user = db
    .insert(users)
    .values({ username: 'admin', password_hash: 'unused', created_at: new Date().toISOString() })
    .returning({ id: users.id })
    .get();
  cookie = `${SESSION_COOKIE}=${(await createSession(db, user.id, { remember: false })).token}`;
});

afterEach(async () => {
  resetDbForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

describe('GET /api/thumbs/{rowid}', () => {
  it('runs on the nodejs runtime', () => {
    expect(runtime).toBe('nodejs');
  });

  it('answers 401 without a session', async () => {
    const res = await get('10', false);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('sends a flagged file’s WebP, private and immutable', async () => {
    const res = await get('10');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(WEBP);
  });

  it('sends a file skipped as already imported the thumbnail of the job that imported it', async () => {
    const res = await get('20');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(WEBP);
  });

  it('sends the store’s WebP of a row whose thumb is a size, and of an older row of the same content', async () => {
    for (const rowid of ['30', '40']) {
      const res = await get(rowid);
      expect(res.status, rowid).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/webp');
      expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
      expect(Buffer.from(await res.arrayBuffer())).toEqual(STORED);
    }
  });

  it.each([
    { rowid: '11', why: 'an unflagged file' },
    { rowid: '12', why: 'a flagged file whose WebP is gone (cleared while the row was read)' },
    { rowid: '21', why: 'a skipped file whose importing row has no thumbnail' },
    { rowid: '22', why: 'a skipped file no row of the importing job matches by relpath, size and mtime' },
    { rowid: '31', why: 'a row whose store file is missing' },
    { rowid: '32', why: 'a row whose checksum is not 32 lower-case hex (written straight into the table)' },
    { rowid: '33', why: 'a row with a store size and no checksum' },
    { rowid: '34', why: 'a row whose thumb is neither 1 nor a store size (2), with a valid checksum' },
    { rowid: '35', why: 'a row whose thumb is neither 1 nor a store size (1000), with a valid checksum' },
    { rowid: '99', why: 'an unknown row' },
    { rowid: 'abc', why: 'a rowid that is not a number' },
  ])('answers 404 for $why', async ({ rowid }) => {
    const res = await get(rowid);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Thumbnail not found' });
  });
});
