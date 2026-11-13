import { dropRootProblems } from './drop-roots.ts';

type Exporter = Parameters<typeof dropRootProblems>[0]['exporters'][number];

const folder = (name: string, config: Record<string, unknown>): Exporter => ({ id: name.toLowerCase(), type: 'folder', name, enabled: true, order: 0, config });

// Task 184: the overlap with the drop folder is judged on Windows roots whatever they are spelled, on every machine.
describe('dropRootProblems by platform', () => {
  const drop = 'D:\\Drop';

  it('Windows: a root inside the drop folder typed with / and another case, and one that holds it, are found', () => {
    const exporters = [folder('Inside', { root: 'd:/drop/phone/' }), folder('Above', { root: 'D:/' }), folder('Beside', { root: 'D:\\Dropbox' })];
    expect(dropRootProblems({ exporters }, drop, 'win32')).toEqual([
      { path: 'exporters.0.config.root', message: 'Inside the drop folder', name: 'Inside', root: 'd:/drop/phone/' },
      { path: 'exporters.1.config.root', message: 'Contains the drop folder', name: 'Above', root: 'D:/' },
    ]);
  });

  it('Windows: a drop folder on another drive overlaps nothing', () => {
    expect(dropRootProblems({ exporters: [folder('Elsewhere', { root: 'E:\\Drop' })] }, drop, 'win32')).toEqual([]);
  });

  it('Linux and macOS: a root that differs from the drop folder only in case is another folder', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(dropRootProblems({ exporters: [folder('Other', { root: '/srv/Drop/x' })] }, '/srv/drop', platform)).toEqual([]);
      expect(dropRootProblems({ exporters: [folder('Same', { root: '/srv/drop/x' })] }, '/srv/drop', platform)).toHaveLength(1);
    }
  });
});
