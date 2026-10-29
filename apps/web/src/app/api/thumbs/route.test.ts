import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobFiles, jobs, migrateDb, users, volumes } from '@aim/core/db';
import { thumbPath } from '@aim/core/media';
import { SESSION_COOKIE, createSession } from '../../../server/auth.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import { GET, runtime } from './[rowid]/route.ts';

/** Stands in for a WebP: the route sends the stored bytes as they are. */
const WEBP = Buffer.from('RIFF\u0010\u0000\u0000\u0000WEBPVP8 thumb-10', 'latin1');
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
    ])
    .run();
  await mkdir(path.dirname(thumbPath(configDir, 1, 10)), { recursive: true });
  await writeFile(thumbPath(configDir, 1, 10), WEBP);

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

  it.each([
    { rowid: '11', why: 'an unflagged file' },
    { rowid: '12', why: 'a flagged file whose WebP is gone (cleared while the row was read)' },
    { rowid: '21', why: 'a skipped file whose importing row has no thumbnail' },
    { rowid: '22', why: 'a skipped file no row of the importing job matches by relpath, size and mtime' },
    { rowid: '99', why: 'an unknown row' },
    { rowid: 'abc', why: 'a rowid that is not a number' },
  ])('answers 404 for $why', async ({ rowid }) => {
    const res = await get(rowid);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Thumbnail not found' });
  });
});
