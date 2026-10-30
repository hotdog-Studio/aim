import { describe, expect, it } from 'vitest';
import { splitVariant } from './variant.ts';

describe('splitVariant', () => {
  it("splits a derived file's <variant>: prefix from its location (R139)", () => {
    expect(splitVariant('proxy:5f1c9b2e-0d4a-4c1e-9f3a-2b7d8e6c4a10', 'immich')).toEqual({
      variant: 'proxy',
      location: '5f1c9b2e-0d4a-4c1e-9f3a-2b7d8e6c4a10',
    });
    expect(splitVariant('proxy:/srv/photos/proxy/MOV00004.mp4', 'folder')).toEqual({
      variant: 'proxy',
      location: '/srv/photos/proxy/MOV00004.mp4',
    });
    expect(splitVariant('web_small-2:https://dav.example/a.jpg', 'webdav')).toEqual({
      variant: 'web_small-2',
      location: 'https://dav.example/a.jpg',
    });
  });

  it("keeps an original's location whole: a path, an asset id, an http(s) URL", () => {
    const originals = [
      '/srv/photos/2026/DSC04512.ARW',
      '5f1c9b2e-0d4a-4c1e-9f3a-2b7d8e6c4a10',
      'https://f000.backblazeb2.com/file/photos/DSC04512.ARW',
      'http://photos.lan/a.jpg',
      'Proxy:abc', // a variant token is lower case
      ':abc',
      'DCIM/a:b.jpg',
    ];
    for (const location of originals) expect(splitVariant(location, 'folder')).toEqual({ location });
  });

  it('reads any <scheme>:// as the start of a URL, not a variant: only a variant token before one is a variant', () => {
    for (const url of ['s3://bucket/2026/a.jpg', 'ftp://nas.lan/a.jpg', 'sftp://nas.lan/photos/a.jpg', 'webdav://dav.lan/a.jpg', 'file:///srv/a.jpg']) {
      for (const type of ['webdav', 'folder', 'rclone', undefined]) expect(splitVariant(url, type)).toEqual({ location: url });
    }
    expect(splitVariant('proxy:s3://bucket/a.mp4', 'webdav')).toEqual({ variant: 'proxy', location: 's3://bucket/a.mp4' });
  });

  it("reads an rclone location's own remote as no variant: only a prefix before the remote is one", () => {
    expect(splitVariant('b2:photos/2026/DSC04512.ARW', 'rclone')).toEqual({ location: 'b2:photos/2026/DSC04512.ARW' });
    expect(splitVariant('nas-backup:2026/a.jpg', 'rclone')).toEqual({ location: 'nas-backup:2026/a.jpg' });
    expect(splitVariant('proxy:b2:photos/2026/MOV00004.mp4', 'rclone')).toEqual({
      variant: 'proxy',
      location: 'b2:photos/2026/MOV00004.mp4',
    });
    expect(splitVariant('proxy:My Drive:2026/a.mp4', 'rclone')).toEqual({ variant: 'proxy', location: 'My Drive:2026/a.mp4' });
  });

  it("reads a failed derived file's bare <variant>: as its variant with no location, for any type (R143)", () => {
    for (const type of ['folder', 'immich', 'rclone', undefined]) {
      expect(splitVariant('proxy:', type)).toEqual({ variant: 'proxy', location: null });
    }
  });
});
