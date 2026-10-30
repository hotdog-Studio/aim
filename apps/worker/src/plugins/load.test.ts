import { chmod, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkPluginModules } from './load.ts';

let root: string;
let plugins: string;
let modules: string;

// A stand-in for the worker's node_modules with one package no other node_modules has, so the
// drop-in can only resolve it through the link.
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aim-plugins-'));
  plugins = path.join(root, 'plugins');
  modules = path.join(root, 'app', 'node_modules');
  const pkg = path.join(modules, 'aim-link-probe');
  await mkdir(pkg, { recursive: true });
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'aim-link-probe', type: 'module', exports: './index.js' }));
  await writeFile(path.join(pkg, 'index.js'), "export const probe = 'linked';\n");
});
afterEach(async () => {
  await chmod(plugins, 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

describe('linkPluginModules', () => {
  it('links node_modules in the plugins directory so a drop-in resolves bare imports', async () => {
    await mkdir(plugins);
    await writeFile(path.join(plugins, 'probe.mjs'), "export { probe } from 'aim-link-probe';\n");
    const warn = vi.fn();
    await linkPluginModules(plugins, modules, warn);
    const link = path.join(plugins, 'node_modules');
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await realpath(link)).toBe(await realpath(modules));
    const mod = (await import(pathToFileURL(path.join(plugins, 'probe.mjs')).href)) as { probe: string };
    expect(mod.probe).toBe('linked');
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves a node_modules directory the operator put there alone', async () => {
    await mkdir(path.join(plugins, 'node_modules'), { recursive: true });
    const warn = vi.fn();
    await linkPluginModules(plugins, modules, warn);
    expect((await lstat(path.join(plugins, 'node_modules'))).isDirectory()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps its own link from a previous start without a warning', async () => {
    await mkdir(plugins);
    const warn = vi.fn();
    await linkPluginModules(plugins, modules, warn);
    await linkPluginModules(plugins, modules, warn);
    expect((await lstat(path.join(plugins, 'node_modules'))).isSymbolicLink()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('creates nothing when there is no plugins directory', async () => {
    const warn = vi.fn();
    await linkPluginModules(plugins, modules, warn);
    await expect(lstat(plugins)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(warn).not.toHaveBeenCalled();
  });

  // Root ignores directory permissions; the Linux preflight runs the suite as the node user.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'only warns when the link cannot be made',
    async () => {
      await mkdir(plugins);
      await chmod(plugins, 0o555);
      const warn = vi.fn();
      await expect(linkPluginModules(plugins, modules, warn)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(path.join(plugins, 'node_modules')));
    },
  );
});
