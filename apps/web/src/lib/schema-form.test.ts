import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  claimed,
  humanise,
  isPathKey,
  labelOf,
  linesOf,
  messagesAt,
  optionsFrom,
  optionsUrl,
  propertiesOf,
  schemaClaims,
  testOptionsKey,
  textOf,
  typeOf,
  valueFromText,
  widgetOf,
  withValue,
} from './schema-form.ts';

/** A config schema as the worker emits it (`z.toJSONSchema(config, { io: 'input' })`). */
const schema = z.toJSONSchema(
  z.object({
    url: z.string().meta({ description: 'Where the server answers' }),
    api_key: z.string().meta({ secret: true }),
    concurrency: z.number().int().min(1).max(16).default(4),
    min_free_gb: z.number().min(0).default(0),
    visibility: z.enum(['timeline', 'archive']).default('timeline'),
    verify: z.boolean().default(true),
    remote: z.string().meta({ options: 'rclone/remotes' }),
    root: z.string().default('/import').meta({ widget: 'dir' }),
    tags: z.array(z.string()).default([]),
    auth: z.object({ user: z.string(), password: z.string().meta({ secret: true }) }),
    headers: z.record(z.string(), z.string()),
    targets: z.array(z.object({ name: z.string() })),
    nickname: z.string().nullable(),
  }),
  { io: 'input' },
) as Record<string, unknown>;
const prop = (key: string): Record<string, unknown> =>
  (schema.properties as Record<string, Record<string, unknown>>)[key]!;

describe('propertiesOf', () => {
  it('lists the declared properties in declaration order', () => {
    expect(propertiesOf(schema).map(([key]) => key)).toEqual([
      'url', 'api_key', 'concurrency', 'min_free_gb', 'visibility', 'verify', 'remote', 'root', 'tags', 'auth',
      'headers', 'targets', 'nickname',
    ]);
  });

  it('is empty for a schema that lists none, and skips entries that are not schemas', () => {
    expect(propertiesOf({ secret: true })).toEqual([]);
    expect(propertiesOf({ properties: { a: true, b: { type: 'string' } } })).toEqual([['b', { type: 'string' }]]);
  });
});

describe('labels', () => {
  it('takes the title, else the key in words', () => {
    expect(labelOf('folder_template', { title: 'Folder layout' })).toBe('Folder layout');
    expect(labelOf('folder_template', {})).toBe('Folder template');
    expect(labelOf('min_free_gb', { title: '  ' })).toBe('Min free gb');
    expect(humanise('apiKey')).toBe('Api key');
    expect(humanise('job.finished')).toBe('Job finished');
    expect(humanise('url')).toBe('Url');
  });

  it('marks keys that hold paths or templates for the mono font', () => {
    for (const key of ['root', 'videos_root', 'folder_template', 'album_template', 'path', 'dest_path']) {
      expect(isPathKey(key), key).toBe(true);
    }
    for (const key of ['url', 'rooted', 'template_name', 'paths', 'name']) expect(isPathKey(key), key).toBe(false);
  });
});

describe('widgetOf', () => {
  it('picks the control for each kind of property', () => {
    const picked = Object.fromEntries(propertiesOf(schema).map(([key, p]) => [key, widgetOf(p)]));
    expect(picked).toEqual({
      url: 'text',
      api_key: 'secret',
      concurrency: 'integer',
      min_free_gb: 'number',
      visibility: 'enum',
      verify: 'checkbox',
      remote: 'options',
      root: 'text', // `dir` is not registered here: the plain input
      tags: 'lines',
      auth: 'fieldset',
      headers: 'json',
      targets: 'json',
      nickname: 'text',
    });
  });

  it('takes an options source that starts with test: for the list a Test answered with, before the API sources', () => {
    expect(widgetOf({ type: 'string', options: 'test:libraries' })).toBe('testOptions');
    expect(widgetOf({ type: 'string', options: 'rclone/remotes' })).toBe('options');
    expect(widgetOf({ type: 'string', options: 'test:libraries', secret: true })).toBe('secret');
    expect([testOptionsKey({ options: 'test:libraries' }), testOptionsKey({ options: 'rclone/remotes' }), testOptionsKey({})]).toEqual(['libraries', undefined, undefined]);
  });

  it('shows a field marked omit_from_file as the plain input its type has: the mark is the settings file\'s alone', () => {
    expect(widgetOf({ type: 'string', omit_from_file: true })).toBe('text');
    expect(widgetOf({ type: 'string', omit_from_file: true, widget: 'dir' }, ['dir'])).toBe('widget');
    expect(widgetOf({ type: 'string', omit_from_file: true, secret: true })).toBe('secret');
  });

  it('uses a registered widget, but never over a secret', () => {
    expect(widgetOf(prop('root'), ['dir'])).toBe('widget');
    expect(widgetOf({ type: 'string', secret: true, widget: 'dir' }, ['dir'])).toBe('secret');
    expect(widgetOf({ type: 'object', secret: true, properties: {} })).toBe('json');
    expect(widgetOf({})).toBe('json');
  });

  it('reads the type of a nullable property, and of an object by its properties', () => {
    expect(typeOf(prop('nickname'))).toBe('string');
    expect(typeOf({ properties: {} })).toBe('object');
    expect(typeOf({ type: ['null'] })).toBeUndefined();
    expect(typeOf({})).toBeUndefined();
  });
});

describe('values', () => {
  it('sets a key, or removes it for undefined, without touching the others', () => {
    const value = { a: 1, b: 'x' };
    expect(withValue(value, 'b', 'y')).toEqual({ a: 1, b: 'y' });
    expect(withValue(value, 'b', undefined)).toEqual({ a: 1 });
    expect(withValue(value, 'c', false)).toEqual({ a: 1, b: 'x', c: false });
    expect(value).toEqual({ a: 1, b: 'x' });
  });

  it('splits a textarea into trimmed lines, blanks dropped', () => {
    expect(linesOf(' a \n\n b\r\n  \nc')).toEqual(['a', 'b', 'c']);
    expect(linesOf('')).toEqual([]);
  });

  it('reads typed text: emptied text and numbers are left out so the default applies; a bad number stays bad', () => {
    expect(valueFromText('text', 'abc', {})).toBe('abc');
    expect(valueFromText('text', '', { default: '/import' })).toBeUndefined();
    expect(valueFromText('text', '', { default: '' })).toBe('');
    expect(valueFromText('secret', '', {})).toBeUndefined();
    expect(valueFromText('secret', 'new-key', {})).toBe('new-key');
    expect(valueFromText('integer', '8', {})).toBe(8);
    expect(valueFromText('number', '1.5', {})).toBe(1.5);
    expect(valueFromText('number', '', { default: 0 })).toBeUndefined();
    expect(valueFromText('number', ' ', { default: 0 })).toBeUndefined();
    // As Import behaviour does: kept as NaN, for the schema to refuse rather than the default to apply.
    expect(valueFromText('number', 'abc', {})).toBeNaN();
    expect(valueFromText('integer', '1e', {})).toBeNaN();
    expect(valueFromText('lines', 'a\nb', {})).toEqual(['a', 'b']);
  });

  it('shows a stored value as text', () => {
    expect(textOf(['a', 'b'])).toBe('a\nb');
    expect(textOf(4)).toBe('4');
    expect(textOf(false)).toBe('false');
    expect(textOf({ a: 1 })).toBe('{"a":1}');
    expect(textOf(undefined)).toBe('');
    expect(textOf(null)).toBe('');
  });

  it('reaches an options source under /api only', () => {
    expect(optionsUrl('rclone/remotes')).toBe('/api/rclone/remotes');
    for (const bad of ['../auth/logout', '/rclone', 'https://x/y', 'a//b', 'remotes?x=1', '']) {
      expect(optionsUrl(bad), bad).toBeUndefined();
    }
  });

  it('reads the choices of an options source', () => {
    expect(optionsFrom({ remotes: ['b2', 'nas'] })).toEqual(['b2', 'nas']);
    expect(optionsFrom({ total: 2, dirs: ['/a', 3] })).toEqual(['/a', '3']);
    expect(optionsFrom({ remotes: 'b2' })).toEqual([]);
    expect(optionsFrom(['x'])).toEqual(['x']);
    expect(optionsFrom(null)).toEqual([]);
  });
});

describe('errors', () => {
  const errors = [
    { path: 'exporters.0.config.url', message: 'Invalid URL' },
    { path: 'exporters.0.config.url', message: 'Not reachable' },
    { path: 'exporters.0.config.tags.1', message: 'Too long' },
    { path: 'exporters.0.config.auth', message: 'Required' },
    { path: 'exporters.0.config.auth.user', message: 'Empty' },
    { path: 'exporters.0.config.urls', message: 'Not this one' },
  ];

  it('finds the messages of a field, and of the items under a list field', () => {
    expect(messagesAt(errors, 'exporters.0.config.url')).toBe('Invalid URL Not reachable');
    expect(messagesAt(errors, 'exporters.0.config.tags')).toBe('Too long');
    expect(messagesAt(errors, 'exporters.0.config.auth', false)).toBe('Required');
    expect(messagesAt(errors, 'exporters.0.config.api_key')).toBeUndefined();
  });

  it('claims the paths the form shows: leaves with what is under them, fieldsets exactly', () => {
    const claims = schemaClaims(schema, 'exporters.0.config', ['dir']);
    expect(claims).toContainEqual({ path: 'exporters.0.config.url', nested: true });
    expect(claims).toContainEqual({ path: 'exporters.0.config.auth', nested: false });
    expect(claims).toContainEqual({ path: 'exporters.0.config.auth.password', nested: true });
    expect(claims).toContainEqual({ path: 'exporters.0.config.root', nested: true });
    expect(claims).toContainEqual({ path: 'exporters.0.config.headers', nested: true });
    expect(claimed(claims, 'exporters.0.config.tags.1')).toBe(true);
    expect(claimed(claims, 'exporters.0.config.auth.user')).toBe(true);
    expect(claimed(claims, 'exporters.0.config.auth.extra')).toBe(false);
    expect(claimed(claims, 'exporters.0.config.urls')).toBe(false);
    expect(claimed(claims, 'exporters.0.config')).toBe(false);
  });
});
