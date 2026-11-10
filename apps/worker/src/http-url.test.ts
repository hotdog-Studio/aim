import { NO_CREDENTIALS, hasNoCredentials, httpUrl, scrubUserinfo } from './http-url.ts';

describe('scrubUserinfo', () => {
  it('drops the user name and password of an address, whatever the scheme, and keeps the rest of the text', () => {
    expect(scrubUserinfo('Request cannot be constructed from a URL that includes credentials: http://bob:s3cret@127.0.0.1:9/x')).toBe(
      'Request cannot be constructed from a URL that includes credentials: http://127.0.0.1:9/x',
    );
    expect(scrubUserinfo('failed: HTTPS://bob@photos.example/api and ftp://u:p@h/')).toBe('failed: HTTPS://photos.example/api and ftp://h/');
  });

  it('removes everything up to the last @ of the authority, so a password holding an unencoded @ leaves nothing behind', () => {
    expect(scrubUserinfo('bad address https://user:p@ss@host/x')).toBe('bad address https://host/x');
    expect(scrubUserinfo('https://user:p@ss@host')).toBe('https://host');
    expect(scrubUserinfo('http://bob:pw@host?next=a@b#c@d')).toBe('http://host?next=a@b#c@d');
  });

  it('scrubs every address of a message and leaves one without a login unchanged', () => {
    expect(scrubUserinfo('from http://a:b@one.example/x to https://c@two.example:8443/y done')).toBe('from http://one.example/x to https://two.example:8443/y done');
    expect(scrubUserinfo('no login at https://host.example:8080/a/b?q=1 here, mail me@x.y')).toBe('no login at https://host.example:8080/a/b?q=1 here, mail me@x.y');
    expect(scrubUserinfo('nothing like an address, or ://x@y without a scheme')).toBe('nothing like an address, or ://x@y without a scheme');
    expect(scrubUserinfo('')).toBe('');
  });

  it('leaves a //a@b inside a path alone', () => {
    expect(scrubUserinfo('ENOENT: /srv//a@b/file')).toBe('ENOENT: /srv//a@b/file');
    expect(scrubUserinfo('GET http://host//a@b failed')).toBe('GET http://host//a@b failed');
    expect(scrubUserinfo('http://host/x//a@b and http://bob:pw@host/y')).toBe('http://host/x//a@b and http://host/y');
  });
});

describe('httpUrl', () => {
  it('takes http and https addresses without a login and refuses the rest, with the message it was given', () => {
    expect(httpUrl().safeParse('https://photos.example/me@home').success).toBe(true);
    expect(httpUrl().safeParse('ftp://photos.example').success).toBe(false);
    expect(httpUrl().safeParse('https://bob:pw@photos.example').error?.issues.map((i) => i.message)).toEqual([NO_CREDENTIALS]);
    expect(httpUrl('use the token').safeParse('https://bob@photos.example').error?.issues.map((i) => i.message)).toEqual(['use the token']);
    expect([hasNoCredentials('not a url'), hasNoCredentials('https://bob@h'), hasNoCredentials('https://h')]).toEqual([true, false, true]);
  });
});
