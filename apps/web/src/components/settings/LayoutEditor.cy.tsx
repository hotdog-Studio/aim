import { useState } from 'react';
import type { TreeNode } from '@aim/core/layout';
import type { PluginDescription } from '@aim/core/plugins';
import type { ExporterInstance } from '@aim/core/settings';
import type { FieldError } from '@aim/core/util';
import { layoutSchemaSplit } from '../../lib/layout-editor.ts';
import { ExporterInstanceForm } from './ExporterInstanceForm.tsx';
import { LayoutEditor } from './LayoutEditor.tsx';
import { RootPicker } from './RootPicker.tsx';
import { SchemaForm } from './SchemaForm.tsx';

type Config = Record<string, unknown>;

const PREVIEW = '/api/layout/preview';
const DIRS = { method: 'GET', pathname: '/api/fs/dirs' };
const PREFIX = 'exporters.0.config';

/** The folder exporter's config schema as the worker emits it (`z.toJSONSchema(FolderConfigSchema, { io: 'input' })`). */
const folderSchema = {
  type: 'object',
  properties: {
    preset: {
      default: 'year_date',
      type: 'string',
      enum: ['flat', 'year_month', 'year_month_name', 'month_year', 'year_date', 'year_month_day', 'camera_year_month', 'card_date', 'import_batch', 'card_mirror', 'custom'],
    },
    folder_template: { default: '{YYYY}/{YYYY}-{MM}-{DD}', type: 'string' },
    filename_template: { default: '{filename}', type: 'string' },
    split_kind: { default: false, type: 'boolean' },
    raw_subfolder: { default: '', type: 'string' },
    sidecars: { default: false, type: 'boolean' },
    lowercase_ext: { default: false, type: 'boolean' },
    date_source: { default: 'capture', type: 'string', enum: ['capture', 'mtime', 'import'] },
    unknown_date_folder: { default: 'Unsorted', type: 'string' },
    copy_all_files: { default: false, type: 'boolean' },
    root: { default: '/import', widget: 'dir', type: 'string' },
    videos_root: { widget: 'dir', type: 'string' },
    audio_root: { widget: 'dir', type: 'string' },
    create_root: { default: true, type: 'boolean' },
    require_mountpoint: { default: false, type: 'boolean' },
    min_free_gb: { default: 0, type: 'number', minimum: 0, title: 'Refuse below (GB free)', description: 'A job that would start with less free space than this, or than its own size, is refused. 0 checks the job size only.' },
    collision: { default: 'suffix', type: 'string', enum: ['suffix', 'skip', 'overwrite'] },
    verify: { default: 'stream', type: 'string', enum: ['off', 'stream', 'reread'] },
    write_manifest: { default: false, type: 'boolean' },
    asc_mhl: { default: false, type: 'boolean' },
  },
};

const yearDate: TreeNode = {
  name: '/import',
  children: [
    {
      name: '2026',
      count: 2,
      children: [{ name: '2026-10-23', count: 2, children: [{ name: 'DSC00001.JPG' }, { name: 'DSC00002.ARW' }] }],
    },
  ],
};
const flat: TreeNode = { name: '/import', children: [{ name: 'Stale.JPG' }] };
const answer = (tree: TreeNode, paths = ['/import/2026/2026-10-23/DSC00001.JPG', '/import/2026/2026-10-23/DSC00002.ARW']) => ({
  tree,
  paths,
});

/** Spies on the page's own fetch, so a request the editor never makes is provably absent. */
function spyFetch(): void {
  cy.window().then((win) => {
    cy.spy(win, 'fetch').as('fetch');
  });
}

/** The folder schema without its roots: the editor then shows no root pickers. */
const folderNoRoots = {
  ...folderSchema,
  properties: Object.fromEntries(Object.entries(folderSchema.properties).filter(([key]) => key !== 'root' && key !== 'videos_root' && key !== 'audio_root')),
};

/** The rclone exporter's config schema as the worker emits it (`RcloneConfigSchema`: the whole layout, sidecars included (R477), no roots, no collision or verify). */
const rcloneSchema = {
  type: 'object',
  properties: {
    preset: folderSchema.properties.preset,
    folder_template: folderSchema.properties.folder_template,
    filename_template: folderSchema.properties.filename_template,
    split_kind: folderSchema.properties.split_kind,
    raw_subfolder: folderSchema.properties.raw_subfolder,
    sidecars: folderSchema.properties.sidecars,
    lowercase_ext: folderSchema.properties.lowercase_ext,
    date_source: folderSchema.properties.date_source,
    unknown_date_folder: folderSchema.properties.unknown_date_folder,
    remote: { type: 'string', pattern: String.raw`^\w[\w .@+-]*$`, options: 'rclone/remotes' },
    path: { default: '', type: 'string' },
    transfers: { default: 4, type: 'integer', minimum: 1, maximum: 32 },
    checksum: { default: true, type: 'boolean' },
    bwlimit: { default: '', description: 'Bandwidth limit shared by every rclone instance, e.g. 20M or a timetable 08:00,5M 23:00,off', type: 'string' },
    extra_flags: { default: [], type: 'array', items: { type: 'string', pattern: '^--(fast-list|no-check-dest|ignore-checksum|size-only)$' } },
  },
  required: ['remote'],
};

/** The labels of the layout keys every folder-like type has (core's FolderLayoutSchema). */
const LAYOUT_LABELS = [
  'Preset', 'Folder template', 'Filename template', 'Photos, videos and audio in separate folders', 'RAW subfolder', 'Copy sidecar files', 'Lowercase extensions',
  'Date source', 'Unknown date folder',
];
/** The labels of the folder exporter's own keys, which an rclone instance has none of. */
const FOLDER_ONLY_LABELS = ['Root', 'Videos root', 'Audio root', 'Copy every file of the card', 'Collision', 'Verify', 'Write manifest', 'ASC MHL manifests'];

/** LayoutEditor is controlled: this holds the config, as the instance form does, and reports each change. */
function Harness({
  initial,
  errors = [],
  schema,
  onChange,
}: Readonly<{ initial: Config; errors?: FieldError[]; schema: Config; onChange(v: Config): void }>) {
  const [value, setValue] = useState(initial);
  return (
    <LayoutEditor
      value={value}
      errors={errors}
      pathPrefix={PREFIX}
      fields={layoutSchemaSplit(schema)?.fields ?? {}}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

/** Mounts the editor for the folder schema (`showRoot`: with its roots), or for `schema`. */
function mount(initial: Config = {}, more: { errors?: FieldError[]; showRoot?: boolean; schema?: Config } = {}): void {
  const schema = more.schema ?? (more.showRoot ? folderSchema : folderNoRoots);
  cy.mount(<Harness initial={initial} errors={more.errors} schema={schema} onChange={cy.stub().as('change')} />);
}

const field = (label: string): string => `label:contains("${label}")`;

describe('<LayoutEditor>', () => {
  beforeEach(() => {
    cy.intercept('POST', PREVIEW, { body: answer(yearDate) }).as('preview');
  });

  it('shows the stored layout, the defaults while a key is unset, and emits nothing on its own', () => {
    mount({ filename_template: '{stem}_{seq}', collision: 'skip' });
    cy.contains('label', 'Preset').find('select').should('have.value', 'year_date');
    cy.contains('label', 'Preset').find('option:selected').should('have.text', 'Year / Date');
    cy.contains('label', 'Folder template').find('input').should('have.value', '{YYYY}/{YYYY}-{MM}-{DD}').and('have.class', 'font-mono');
    cy.contains('label', 'Filename template').find('input').should('have.value', '{stem}_{seq}').and('have.class', 'font-mono');
    cy.contains('label', 'RAW subfolder').find('input').should('have.value', '').and('have.attr', 'placeholder', 'RAW');
    cy.contains('label', 'Date source').find('select').should('have.value', 'capture');
    cy.contains('label', 'Unknown date folder').find('input').should('have.value', 'Unsorted');
    cy.contains('label', 'Collision').find('select').should('have.value', 'skip');
    cy.contains('label', 'Verify').find('select').should('have.value', 'stream');
    for (const label of ['Photos, videos and audio in separate folders', 'Copy sidecar files', 'Lowercase extensions', 'Write manifest']) {
      cy.contains('label', label).find('input[type=checkbox]').should('not.be.checked');
    }
    cy.contains('label', 'Root').should('not.exist'); // showRoot is off
    cy.wait('@preview');
    cy.get('@change').should('not.have.been.called');
  });

  it('sets the folder template when a preset is chosen; Custom keeps the template', () => {
    mount();
    cy.contains('label', 'Preset').find('select').select('Year / Month');
    cy.contains('label', 'Folder template').find('input').should('have.value', '{YYYY}/{MM}');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { preset: 'year_month', folder_template: '{YYYY}/{MM}' });
    cy.contains('label', 'Preset').find('select').select('Custom');
    cy.contains('label', 'Folder template').find('input').should('have.value', '{YYYY}/{MM}');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { preset: 'custom', folder_template: '{YYYY}/{MM}' });
    // A callback `should` retries until the options are there; a `.then` snapshot would not (197, the R556 pattern).
    cy.contains('label', 'Preset').find('select')
      .find('option')
      .should(($options) => {
        expect([...$options].map((o) => o.textContent)).to.deep.equal([
          'Flat', 'Year / Month', 'Year / Month name', 'Month-Year', 'Year / Date', 'Year / Month / Day',
          'Camera / Year / Month', 'Card / Date', 'Import batch', 'Card mirror', 'Custom',
        ]);
      });
  });

  it('switches the preset to Custom when the folder template is typed in', () => {
    mount({ preset: 'year_month', folder_template: '{YYYY}/{MM}' });
    cy.contains('label', 'Preset').find('select').should('have.value', 'year_month');
    cy.contains('label', 'Folder template').find('input').type('/x');
    cy.contains('label', 'Preset').find('select').should('have.value', 'custom');
    cy.contains('label', 'Preset').find('option:selected').should('have.text', 'Custom');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { preset: 'custom', folder_template: '{YYYY}/{MM}/x' });
  });

  it('shows Custom for a stored template that is not its preset’s', () => {
    mount({ preset: 'year_month', folder_template: 'Drone/{YYYY}' });
    cy.contains('label', 'Preset').find('select').should('have.value', 'custom');
    cy.contains('label', 'Folder template').find('input').should('have.value', 'Drone/{YYYY}');
  });

  it('inserts a clicked token at the caret of the focused template input, and keeps the focus there', () => {
    mount({ filename_template: '{stem}_{seq}' });
    cy.contains('label', 'Filename template').find('input').focus();
    cy.contains('label', 'Filename template').find('input').then(($input) => {
      ($input[0] as HTMLInputElement).setSelectionRange(6, 6);
    });
    cy.contains('button', '{camera}').click();
    cy.contains('label', 'Filename template').find('input')
      .should('have.value', '{stem}{camera}_{seq}')
      .and('have.focus')
      .and(($input) => {
        expect(($input[0] as HTMLInputElement).selectionStart).to.equal(14);
      });
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { filename_template: '{stem}{camera}_{seq}' });
    // The next token goes after the first one, into the same input.
    cy.contains('button', '{YYYY}').click();
    cy.contains('label', 'Filename template').find('input').should('have.value', '{stem}{camera}{YYYY}_{seq}');
    cy.contains('label', 'Folder template').find('input').should('have.value', '{YYYY}/{YYYY}-{MM}-{DD}');
  });

  it('replaces a selection, and puts a token at the end of the folder template before any input was focused', () => {
    mount({ preset: 'year_month', folder_template: '{YYYY}/{MM}' });
    cy.contains('button', '{camera}').click();
    cy.contains('label', 'Folder template').find('input').should('have.value', '{YYYY}/{MM}{camera}').and('have.focus');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { preset: 'custom', folder_template: '{YYYY}/{MM}{camera}' });
    cy.contains('label', 'Folder template').find('input').then(($input) => {
      ($input[0] as HTMLInputElement).setSelectionRange(0, 6); // `{YYYY}`
    });
    cy.contains('button', '{import_YYYY}').click();
    cy.contains('label', 'Folder template').find('input').should('have.value', '{import_YYYY}/{MM}{camera}');
  });

  it('groups the palette as the token groups, each token a mono chip', () => {
    mount();
    // Each group is a fieldset named by its legend (S6819).
    cy.contains('legend', 'Date')
      .parent('fieldset')
      .find('button')
      .should((chips) => {
        expect([...chips].map((c) => c.textContent)).to.deep.equal(['{YYYY}', '{YY}', '{MM}', '{M}', '{MMM}', '{MMMM}', '{DD}', '{D}', '{ddd}', '{dddd}', '{HH}', '{mm}', '{ss}', '{date}', '{week}', '{quarter}']);
      });
    cy.contains('legend', 'Import').parent('fieldset').find('button').should('have.length', 4);
    cy.contains('legend', 'Source')
      .parent('fieldset')
      .find('button')
      .should((chips) => {
        expect([...chips].map((c) => c.textContent)).to.deep.equal(['{camera}', '{make}', '{card}', '{label}', '{job}']);
      });
    cy.contains('legend', 'File')
      .parent('fieldset')
      .find('button')
      .should((chips) => {
        expect([...chips].map((c) => c.textContent)).to.deep.equal(['{filename}', '{stem}', '{ext}', '{EXT}', '{kind}', '{seq}', '{variant}', '{card_path}']);
      });
    // The legend heads its row, left of the first chip, not on a border above it.
    cy.contains('legend', 'File').should(($legend) => {
      const chip = $legend.next('button')[0]?.getBoundingClientRect();
      const legend = $legend[0]?.getBoundingClientRect();
      expect(legend?.right).to.be.at.most(chip?.left ?? 0);
      expect(legend?.bottom).to.be.greaterThan(chip?.top ?? Infinity);
    });
    cy.contains('button', '{camera}').should('have.class', 'font-mono').and('have.attr', 'type', 'button');
  });

  it('gives every token chip a target at least 24 px tall: its rows are 4 px apart (WCAG 2.5.8)', () => {
    mount();
    cy.contains('p', 'Click a token to insert it at the cursor.')
      .parent()
      .find('fieldset button')
      .should('have.length', 33)
      .and(($chips) => {
        const short = [...$chips].filter((c) => c.getBoundingClientRect().height < 24).map((c) => c.textContent);
        expect(short, 'chips under 24 px tall').to.deep.equal([]);
      });
  });

  it('renders the preview the API answers as a folder tree', () => {
    cy.intercept('POST', PREVIEW, { body: answer(yearDate) }).as('preview');
    mount({ root: '/mnt/nas', folder_template: '{YYYY}/{YYYY}-{MM}-{DD}', collision: 'skip', create_root: false }, { showRoot: true });
    // Only the layout's own keys travel, with the root the paths start at.
    cy.wait('@preview').its('request.body').should('deep.equal', {
      layout: { folder_template: '{YYYY}/{YYYY}-{MM}-{DD}' },
      root: '/mnt/nas',
    });
    cy.contains('Preview of 2 sample files').should('be.visible');
    cy.contains('li', '2026/').children('ul').children('li').first().should('contain.text', '2026-10-23/');
    cy.contains('li', '2026-10-23/').should('contain.text', 'DSC00001.JPG').and('have.class', 'font-mono');
  });

  it('asks for one preview 300 ms after the last edit', () => {
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
    mount();
    cy.contains('No preview yet'); // mounted, so its first preview is due 300 ms from now
    spyFetch();
    cy.tick(299);
    cy.get('@fetch').should('not.have.been.called');
    cy.tick(1);
    cy.get('@fetch').should('have.been.calledOnce');
    cy.wait('@preview').its('request.body').should('deep.equal', { layout: {} });
    cy.contains('label', 'RAW subfolder').find('input').type('RAW');
    cy.tick(299);
    cy.get('@fetch').should('have.been.calledOnce');
    cy.tick(1);
    cy.get('@fetch').should('have.been.calledTwice');
    cy.wait('@preview').its('request.body').should('deep.equal', { layout: { raw_subfolder: 'RAW' } });
  });

  it('checks the templates as they are typed, and asks for no preview while they are wrong', () => {
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
    mount();
    cy.contains('No preview yet');
    cy.tick(300);
    cy.wait('@preview');
    spyFetch();
    cy.contains('label', 'Filename template').find('input').clear().type('{YYYY}', { parseSpecialCharSequences: false });
    cy.contains('Filename template must contain {filename}, {stem} or {seq}').should('be.visible');
    cy.contains('label', 'Folder template').find('input').type('/{nope}', { parseSpecialCharSequences: false });
    cy.contains('Unknown token {nope}').should('be.visible');
    cy.tick(1000);
    cy.get('@fetch').should('not.have.been.called');
    cy.contains('li', '2026/').should('exist'); // the last good tree stays
    cy.contains('label', 'Filename template').find('input').type('_{seq}', { parseSpecialCharSequences: false });
    cy.contains('label', 'Folder template').find('input').clear().type('{YYYY}', { parseSpecialCharSequences: false });
    cy.contains('Unknown token {nope}').should('not.exist');
    cy.contains('Filename template must contain').should('not.exist');
    cy.tick(300);
    cy.get('@fetch').should('have.been.calledOnce');
  });

  it('shows a refused preview’s reason and keeps the last good tree; no answer says Preview unavailable', () => {
    mount({ root: 'relative' }, { showRoot: true });
    cy.wait('@preview');
    cy.contains('li', '2026/').should('exist');
    cy.intercept('POST', PREVIEW, {
      statusCode: 400,
      body: { errors: [{ path: 'layout', message: 'Root must be an absolute path' }] },
    }).as('refused');
    cy.contains('label', 'RAW subfolder').find('input').type('R');
    cy.wait('@refused');
    cy.contains('Root must be an absolute path').should('be.visible');
    cy.contains('li', '2026/').should('exist');
    cy.intercept('POST', PREVIEW, { statusCode: 503, body: { error: 'Import service restarting' } }).as('down');
    cy.contains('label', 'RAW subfolder').find('input').type('A');
    cy.wait('@down');
    cy.contains('Preview unavailable').should('be.visible');
    cy.contains('Root must be an absolute path').should('not.exist');
    cy.intercept('POST', PREVIEW, { forceNetworkError: true }).as('offline');
    cy.contains('label', 'RAW subfolder').find('input').type('W');
    cy.wait('@offline');
    cy.contains('Preview unavailable').should('be.visible');
    cy.intercept('POST', PREVIEW, { body: answer(flat, ['/import/Stale.JPG']) }).as('back');
    cy.contains('label', 'RAW subfolder').find('input').clear();
    cy.wait('@back');
    cy.contains('Preview unavailable').should('not.exist');
    cy.contains('Preview of 1 sample file').should('be.visible');
  });

  it('ignores a preview answer that a newer request overtook', () => {
    let calls = 0;
    cy.intercept('POST', PREVIEW, (req) => {
      calls += 1;
      req.reply(calls === 1 ? { delay: 1500, body: answer(flat, ['/import/Stale.JPG']) } : { body: answer(yearDate) });
    }).as('preview');
    spyFetch();
    mount();
    cy.get('@fetch').should('have.been.calledOnce'); // the first request is out, its answer delayed
    cy.contains('label', 'RAW subfolder').find('input').type('R');
    cy.contains('li', '2026-10-23/').should('exist');
    cy.wait('@preview');
    cy.wait('@preview');
    cy.contains('Stale.JPG').should('not.exist');
    cy.contains('Preview of 2 sample files').should('be.visible');
  });

  it('says so before the first preview arrives', () => {
    cy.intercept('POST', PREVIEW, { delay: 1000, body: answer(yearDate) }).as('preview');
    mount();
    cy.contains('No preview yet').should('be.visible');
    cy.wait('@preview');
    cy.contains('No preview yet').should('not.exist');
  });

  it('edits the options, an emptied folder name falling back to its default', () => {
    mount();
    cy.contains('label', 'Photos, videos and audio in separate folders').find('input').check();
    cy.contains('label', 'RAW subfolder').find('input').type('RAW');
    cy.contains('label', 'Copy sidecar files').find('input').check();
    cy.contains('label', 'Lowercase extensions').find('input').check();
    cy.contains('label', 'Date source').find('select').select('mtime');
    cy.contains('label', 'Unknown date folder').find('input').clear().type('No date');
    cy.contains('label', 'Collision').find('select').select('overwrite');
    cy.contains('label', 'Verify').find('select').select('reread');
    cy.contains('label', 'Write manifest').find('input').check();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {
      split_kind: true,
      raw_subfolder: 'RAW',
      sidecars: true,
      lowercase_ext: true,
      date_source: 'mtime',
      unknown_date_folder: 'No date',
      collision: 'overwrite',
      verify: 'reread',
      write_manifest: true,
    });
    cy.contains('label', 'Unknown date folder').find('input').clear();
    cy.contains('label', 'Unknown date folder').find('input').should('have.value', ''); // as typed while editing
    cy.get('@change').its('lastCall.args.0').should('not.have.property', 'unknown_date_folder');
    cy.contains('label', 'Unknown date folder').find('input').blur();
    cy.contains('label', 'Unknown date folder').find('input').should('have.value', 'Unsorted');
    cy.contains('label', 'RAW subfolder').find('input').clear();
    cy.get('@change').its('lastCall.args.0').its('raw_subfolder').should('equal', '');
  });

  it('turns an off Verify to stream with ASC MHL manifests, and stops offering off while they are on', () => {
    mount({ verify: 'off' });
    cy.contains('label', 'Verify').find('select').should('have.value', 'off');
    cy.contains('label', 'ASC MHL manifests').find('input').check();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { verify: 'stream', asc_mhl: true });
    cy.contains('label', 'Verify').find('select').should('have.value', 'stream');
    cy.contains('label', 'Verify').find('option').should(($options) => {
      expect([...$options].map((o) => o.textContent)).to.deep.equal(['stream', 'reread']);
    });
  });

  it('turns ASC MHL manifests off again and offers every Verify choice back', () => {
    mount({ asc_mhl: true, verify: 'reread' });
    cy.contains('label', 'ASC MHL manifests').find('input').uncheck();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { asc_mhl: false, verify: 'reread' });
    cy.contains('label', 'Verify').find('option').should('have.length', 3);
  });

  it('puts each key’s errors under its own field', () => {
    const at = (key: string, message: string): FieldError => ({ path: `${PREFIX}.${key}`, message });
    mount({}, {
      showRoot: true,
      errors: [
        at('folder_template', 'Bad folder'),
        at('filename_template', 'Bad name'),
        at('split_kind', 'Bad split'),
        at('verify', 'Bad verify'),
        at('root', 'Not allowed'),
        { path: 'exporters.1.config.collision', message: 'Another instance' },
      ],
    });
    cy.contains('label', 'Folder template').find('input').should('have.attr', 'aria-invalid', 'true');
    cy.contains('label', 'Folder template').parent().should('contain.text', 'Bad folder').and('not.contain.text', 'Bad name');
    cy.contains('label', 'Filename template').parent().should('contain.text', 'Bad name');
    cy.contains('label', 'Photos, videos and audio in separate folders').parent().should('contain.text', 'Bad split');
    cy.contains('label', 'Verify').parent().should('contain.text', 'Bad verify');
    cy.contains('label', 'Collision').find('select').should('not.have.attr', 'aria-invalid');
    cy.contains('label', 'Root').find('input').should('have.attr', 'aria-invalid', 'true');
    cy.contains('Not allowed').should('be.visible');
    cy.contains('Another instance').should('not.exist');
  });

  it('shows the root pickers when asked, editing root and videos_root', () => {
    cy.intercept(DIRS, { body: { path: '', dirs: [{ name: '/import', path: '/import' }, { name: '/fast', path: '/fast' }], free_bytes: 0, is_mountpoint: false, roots: ['/import', '/fast'] } });
    mount({}, { showRoot: true });
    cy.contains('label', 'Root').find('input').should('have.value', '/import').and('have.class', 'font-mono');
    cy.contains('label', 'Videos root').find('input').should('have.value', '');
    cy.contains('Optional: videos go here instead').should('be.visible');
    cy.contains('label', 'Videos root').parent().contains('button', 'Browse').click();
    cy.contains('button', '/fast').click();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { videos_root: '/fast' });
    cy.contains('label', 'Root').find('input').clear().type('/import/photos');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { videos_root: '/fast', root: '/import/photos' });
  });

  it('edits audio_root beside videos_root, with its help', () => {
    cy.intercept(DIRS, { body: { path: '', dirs: [{ name: '/import', path: '/import' }, { name: '/takes', path: '/takes' }], free_bytes: 0, is_mountpoint: false, roots: ['/import', '/takes'] } });
    mount({}, { showRoot: true });
    cy.contains('label', 'Audio root').find('input').should('have.value', '');
    cy.contains('Optional: audio goes here instead').should('be.visible');
    cy.contains('label', 'Audio root').parent().contains('button', 'Browse').click();
    cy.contains('button', '/takes').click();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { audio_root: '/takes' });
  });

  it('turns copy_all_files on with the Card mirror preset and hides what the mirror does not use, the option staying free afterwards', () => {
    mount({ preset: 'year_month', folder_template: '{YYYY}/{MM}', videos_root: '/mnt/videos', split_kind: true, raw_subfolder: 'RAW' }, { showRoot: true });
    for (const label of ['Videos root', 'Audio root', 'Photos, videos and audio in separate folders', 'RAW subfolder']) cy.get(field(label)).should('have.length', 1);
    cy.contains('label', 'Copy every file of the card').find('input').should('not.be.checked');
    cy.contains('label', 'Preset').find('select').select('Card mirror');
    cy.contains('label', 'Folder template').find('input').should('have.value', '{import_date} {card}/{card_path}');
    cy.contains('label', 'Copy every file of the card').find('input').should('be.checked');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {
      preset: 'card_mirror',
      folder_template: '{import_date} {card}/{card_path}',
      copy_all_files: true,
      videos_root: '/mnt/videos',
      split_kind: true,
      raw_subfolder: 'RAW',
    });
    for (const label of ['Videos root', 'Audio root', 'Photos, videos and audio in separate folders', 'RAW subfolder']) cy.get(field(label)).should('not.exist');
    cy.contains('The card’s folders are copied whole under one folder per import').should('be.visible');
    cy.get(field('Root')).should('have.length', 1); // the root itself stays
    // The option is the user's from here on: off stays off, under the mirror and under the next preset.
    cy.contains('label', 'Copy every file of the card').find('input').uncheck();
    cy.contains('label', 'Preset').find('select').select('Year / Month');
    cy.contains('label', 'Copy every file of the card').find('input').should('not.be.checked');
    for (const label of ['Videos root', 'Audio root', 'Photos, videos and audio in separate folders', 'RAW subfolder']) cy.get(field(label)).should('have.length', 1);
    cy.contains('The card’s folders are copied whole').should('not.exist');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {
      preset: 'year_month',
      folder_template: '{YYYY}/{MM}',
      copy_all_files: false,
      videos_root: '/mnt/videos',
      split_kind: true,
      raw_subfolder: 'RAW',
    });
  });

  it('shows the Card mirror for a stored mirror, previews its tree, and offers {card_path} in the palette', () => {
    cy.intercept('POST', PREVIEW, { body: answer({ name: '/import', children: [{ name: '2026-10-25 Card A', count: 1, children: [{ name: 'DCIM', count: 1, children: [{ name: 'DSC00001.JPG' }] }] }] }, ['/import/2026-10-25 Card A/DCIM/DSC00001.JPG']) }).as('mirrorPreview');
    mount({ preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}', copy_all_files: true }, { showRoot: true });
    cy.contains('label', 'Preset').find('option:selected').should('have.text', 'Card mirror');
    cy.wait('@mirrorPreview').its('request.body.layout').should('deep.equal', { preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}' });
    cy.contains('2026-10-25 Card A').should('be.visible');
    cy.get(field('Videos root')).should('not.exist');
    cy.contains('button', '{card_path}').click();
    cy.contains('label', 'Folder template').find('input').should('have.value', '{import_date} {card}/{card_path}{card_path}');
  });

  it('gives an rclone schema the Card mirror preset without the copy_all_files option it does not declare', () => {
    mount({ remote: 'b2' }, { schema: { ...rcloneSchema, properties: { ...rcloneSchema.properties, preset: folderSchema.properties.preset } } });
    cy.contains('label', 'Preset').find('select').select('Card mirror');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { remote: 'b2', preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}' });
    cy.get(field('Copy every file of the card')).should('not.exist');
  });

  it('shows only the layout keys an rclone schema declares, and emits none of the others', () => {
    // A config that somehow holds folder-only keys: they go with the next edit.
    mount({ remote: 'b2', collision: 'skip', write_manifest: true }, { schema: rcloneSchema });
    for (const label of LAYOUT_LABELS) cy.get(field(label)).should('have.length', 1);
    for (const label of FOLDER_ONLY_LABELS) cy.get(field(label)).should('not.exist');
    cy.contains('button', 'Browse').should('not.exist');
    cy.contains('label', 'Lowercase extensions').find('input').check();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { remote: 'b2', lowercase_ext: true });
    cy.contains('label', 'Preset').find('select').select('Year / Month');
    cy.get('@change')
      .its('lastCall.args.0')
      .should('deep.equal', { remote: 'b2', lowercase_ext: true, preset: 'year_month', folder_template: '{YYYY}/{MM}' });
  });

  it('reads the choices, their defaults and the root default from the schema', () => {
    const p = folderSchema.properties;
    mount({}, {
      schema: {
        ...folderSchema,
        properties: {
          ...p,
          root: { ...p.root, default: '/photos' },
          date_source: { default: 'mtime', type: 'string', enum: ['mtime', 'capture'] },
          collision: { default: 'skip', type: 'string', enum: ['skip', 'overwrite'] },
          verify: { default: 'off', type: 'string', enum: ['off', 'reread'] },
        },
      },
    });
    cy.contains('label', 'Root').find('input').should('have.value', '/photos');
    const choices = { 'Date source': ['mtime', 'capture'], Collision: ['skip', 'overwrite'], Verify: ['off', 'reread'] };
    for (const [label, options] of Object.entries(choices)) {
      cy.contains('label', label).find('select').should('have.value', options[0]);
      cy.contains('label', label)
        .find('option')
        .should(($found) => {
          expect([...$found].map((o) => o.textContent)).to.deep.equal(options);
        });
    }
    cy.get('@change').should('not.have.been.called');
  });

  it('reads the flag and text defaults from the schema too', () => {
    const p = folderSchema.properties;
    mount({}, {
      schema: {
        ...folderSchema,
        properties: {
          ...p,
          preset: { ...p.preset, default: 'year_month' },
          folder_template: { default: '{YYYY}/{MM}', type: 'string' },
          filename_template: { default: '{stem}_{seq}', type: 'string' },
          split_kind: { default: true, type: 'boolean' },
          raw_subfolder: { default: 'RAW', type: 'string' },
          sidecars: { default: true, type: 'boolean' },
          lowercase_ext: { default: true, type: 'boolean' },
          unknown_date_folder: { default: 'No date', type: 'string' },
          write_manifest: { default: true, type: 'boolean' },
        },
      },
    });
    cy.contains('label', 'Preset').find('select').should('have.value', 'year_month');
    cy.contains('label', 'Folder template').find('input').should('have.value', '{YYYY}/{MM}');
    cy.contains('label', 'Filename template').find('input').should('have.value', '{stem}_{seq}');
    cy.contains('label', 'RAW subfolder').find('input').should('have.value', 'RAW');
    cy.contains('label', 'Unknown date folder').find('input').should('have.value', 'No date');
    for (const label of ['Photos, videos and audio in separate folders', 'Copy sidecar files', 'Lowercase extensions', 'Write manifest']) {
      cy.contains('label', label).find('input[type=checkbox]').should('be.checked');
    }
    cy.get('ul[id]').should('not.exist'); // the declared templates are checked, and they are fine
    // Unchecking a flag whose default is on stores false.
    cy.contains('label', 'Write manifest').find('input').uncheck();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { write_manifest: false });
    cy.contains('label', 'Write manifest').find('input').should('not.be.checked');
  });

  it('starts the preview at the root the picker shows: the schema default while none is stored', () => {
    mount({}, { showRoot: true });
    cy.contains('label', 'Root').find('input').should('have.value', '/import');
    cy.wait('@preview').its('request.body').should('deep.equal', { layout: {}, root: '/import' });
  });

  it('renders without a React warning', () => {
    cy.window().then((win) => {
      cy.spy(win.console, 'error').as('consoleError');
    });
    mount({ preset: 'card_date', folder_template: '{card}/{date}' }, { showRoot: true });
    cy.wait('@preview');
    cy.contains('label', 'Folder template').find('input').type('x');
    cy.contains('button', '{job}').click();
    cy.contains('label', 'Write manifest').find('input').check();
    // The CT dev server's own HMR client may log at any time; nothing else may.
    cy.get('@consoleError')
      .its('args')
      .should((args: unknown[][]) => {
        const logged = args.map((a) => a.map(String).join(' ')).filter((line) => !line.startsWith('[webpack-dev-server]'));
        expect(logged).to.deep.equal([]);
      });
  });
});

/** The root picker as SchemaForm renders a registered `dir` widget. */
function PickerHarness({ initial, errors = [], onChange }: Readonly<{ initial: Config; errors?: FieldError[]; onChange(v: Config): void }>) {
  const [value, setValue] = useState(initial);
  return (
    <SchemaForm
      schema={{
        type: 'object',
        properties: {
          root: { default: '/import', widget: 'dir', type: 'string', description: 'Where the files go' },
          videos_root: { widget: 'dir', type: 'string' },
        },
      }}
      value={value}
      errors={errors}
      pathPrefix={PREFIX}
      widgets={{ dir: RootPicker }}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

function mountPicker(initial: Config = {}, errors: FieldError[] = []): void {
  cy.mount(<PickerHarness initial={initial} errors={errors} onChange={cy.stub().as('change')} />);
}

const listing = (path: string, dirs: string[], more: { free_bytes?: number; is_mountpoint?: boolean; platform?: 'linux' | 'win32' | 'darwin' } = {}) => ({
  path,
  dirs: dirs.map((name) => ({ name, path: `${path}/${name}` })),
  free_bytes: 412_000_000_000,
  is_mountpoint: true,
  roots: ['/import', '/backup'],
  platform: 'linux',
  ...more,
});

describe('<RootPicker>', () => {
  it('browses the folders under its value, with the free space, and picks one', () => {
    cy.intercept(DIRS, (req) => {
      if (req.query.path === '/import') req.reply({ body: listing('/import', ['photos', 'scans']) });
      else if (req.query.path === '/import/photos') req.reply({ body: listing('/import/photos', [], { is_mountpoint: false }) });
      else req.reply({ statusCode: 404, body: { error: `No such folder: ${String(req.query.path)}` } });
    }).as('dirs');
    mountPicker();
    cy.contains('label', 'Root').find('input').should('have.value', '/import');
    cy.contains('Where the files go').should('be.visible');
    cy.contains('label', 'Root').parent().contains('button', 'Browse').should('not.have.attr', 'aria-controls');
    cy.contains('label', 'Root').parent().contains('button', 'Browse').should('have.attr', 'aria-expanded', 'false').click();
    cy.wait('@dirs').its('request.url').should('include', '?path=%2Fimport');
    // Open, Browse names the browser it controls.
    cy.contains('label', 'Root').parent().contains('button', 'Browse').invoke('attr', 'aria-controls').then((id) => {
      cy.get('[data-dirs]').should('have.attr', 'id', id);
    });
    cy.contains('412 GB free').should('be.visible');
    cy.contains('not a mountpoint').should('not.exist');
    cy.contains('button', '..').should('not.exist'); // a root has nothing above it to browse
    cy.get('[data-dirs] li button')
      .should((buttons) => {
        expect([...buttons].map((b) => b.textContent)).to.deep.equal(['photos', 'scans']);
      });
    cy.contains('[data-dirs] button', 'photos').click();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: '/import/photos' });
    cy.contains('label', 'Root').find('input').should('have.value', '/import/photos');
    cy.contains('[data-dirs]', '/import/photos').should('contain.text', 'not a mountpoint').and('contain.text', 'No subfolders');
    cy.contains('[data-dirs] button', '..').click();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: '/import' });
    cy.contains('[data-dirs] button', 'scans').should('be.visible');
    cy.contains('label', 'Root').parent().contains('button', 'Browse').should('have.attr', 'aria-expanded', 'true').click();
    cy.get('[data-dirs]').should('not.exist');
    cy.contains('label', 'Root').parent().contains('button', 'Browse').should('not.have.attr', 'aria-controls');
  });

  it('does not say "not a mountpoint" for a Windows worker, whatever the folder (Task 184)', () => {
    cy.intercept(DIRS, { body: listing('/import/photos', ['2026'], { is_mountpoint: false, platform: 'win32' }) }).as('dirs');
    mountPicker();
    cy.contains('label', 'Root').parent().contains('button', 'Browse').click();
    cy.wait('@dirs');
    cy.contains('[data-dirs] button', '2026').should('be.visible');
    cy.contains('412 GB free').should('be.visible');
    cy.contains('not a mountpoint').should('not.exist');
  });

  it('gives each folder in the listing, `..` among them, a target at least 24 × 24 px: they stand one under the other (WCAG 2.5.8)', () => {
    cy.intercept(DIRS, { body: listing('/import/photos', ['a', 'b']) }).as('dirs');
    mountPicker();
    cy.contains('label', 'Root').parent().contains('button', 'Browse').click();
    cy.wait('@dirs');
    cy.get('[data-dirs] li button')
      .should('have.length', 3)
      .and(($entries) => {
        const small = [...$entries].filter((b) => {
          const box = b.getBoundingClientRect();
          return box.width < 24 || box.height < 24;
        });
        expect(small.map((b) => b.textContent), 'entries under 24 × 24 px').to.deep.equal([]);
      });
  });

  it('lists the allowed roots for an empty value, without a free-space line', () => {
    cy.intercept(DIRS, (req) => {
      expect(req.query).not.to.have.property('path');
      req.reply({ body: { path: '', dirs: [{ name: '/import', path: '/import' }, { name: '/backup', path: '/backup' }], free_bytes: 0, is_mountpoint: false, roots: ['/import', '/backup'] } });
    }).as('roots');
    mountPicker();
    cy.contains('label', 'Videos root').parent().contains('button', 'Browse').click();
    cy.wait('@roots');
    cy.contains('free').should('not.exist');
    cy.contains('not a mountpoint').should('not.exist');
    cy.intercept(DIRS, { body: listing('/backup', ['2026']) });
    cy.contains('[data-dirs] button', '/backup').click();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { videos_root: '/backup' });
    cy.contains('[data-dirs] button', '2026').should('be.visible');
  });

  it('shows a refusal inline, and offers the allowed roots instead', () => {
    cy.intercept(DIRS, (req) => {
      if (req.query.path === undefined) req.reply({ body: listing('', []) });
      else req.reply({ statusCode: 403, body: { error: 'Path is outside the allowed roots' } });
    });
    mountPicker({ root: '/etc' });
    cy.contains('label', 'Root').parent().contains('button', 'Browse').click();
    cy.get('[role=alert]').should('have.text', 'Path is outside the allowed roots');
    cy.intercept(DIRS, { body: { path: '', dirs: [{ name: '/import', path: '/import' }], free_bytes: 0, is_mountpoint: false, roots: ['/import'] } });
    cy.contains('button', 'Allowed roots').click();
    cy.get('[role=alert]').should('not.exist');
    cy.contains('[data-dirs] button', '/import').should('be.visible');
    cy.get('@change').should('not.have.been.called'); // browsing alone changes nothing
  });

  it('says so when the worker is down', () => {
    cy.intercept(DIRS, { statusCode: 503, body: { error: 'Import service restarting' } });
    mountPicker();
    cy.contains('label', 'Root').parent().contains('button', 'Browse').click();
    cy.get('[role=alert]').should('have.text', 'Import service restarting');
  });

  it('takes a typed path; emptied, its default applies; an error shows under it', () => {
    mountPicker({}, [{ path: `${PREFIX}.root`, message: 'Not a folder' }]);
    cy.contains('label', 'Root').find('input').should('have.attr', 'aria-invalid', 'true');
    cy.contains('Not a folder').should('be.visible');
    cy.contains('label', 'Root').find('input').clear().type('/mnt/photos');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: '/mnt/photos' });
    cy.contains('label', 'Root').find('input').clear();
    cy.contains('label', 'Root').find('input').should('have.value', '');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {});
    cy.contains('label', 'Root').find('input').blur();
    cy.contains('label', 'Root').find('input').should('have.value', '/import');
  });

  it('fits a phone screen: long paths and names wrap or scroll in place instead of widening the page', () => {
    // Underscores give the browser no place to break a line.
    const long = `/import/${'Holiday_'.repeat(8)}`;
    const name = `${'IMG_'.repeat(20)}.JPG`;
    cy.intercept('POST', PREVIEW, { body: answer({ name: '/import', children: [{ name }] }, [`/import/${name}`]) });
    cy.intercept(DIRS, { body: listing(long, ['Second_folder_'.repeat(6)]) });
    cy.viewport(320, 640);
    mount({ root: long }, { showRoot: true });
    cy.contains(name).should('exist');
    cy.contains('label', 'Root').parent().contains('button', 'Browse').click();
    cy.contains('[data-dirs] button', 'Second_folder_').should('be.visible');
    cy.document().should((doc) => {
      expect(doc.documentElement.scrollWidth).to.be.at.most(doc.documentElement.clientWidth);
    });
  });
});

const folder: PluginDescription = {
  kind: 'exporter',
  typeId: 'folder',
  displayName: 'Folder',
  schema: folderSchema,
  producesLocalCopy: true,
  supportsTest: true,
  builtin: true,
};
const nas: ExporterInstance = {
  id: 'nas',
  type: 'folder',
  name: 'NAS',
  enabled: true,
  order: 0,
  config: { root: '/mnt/nas', preset: 'year_month', folder_template: '{YYYY}/{MM}' },
};

const rclone: PluginDescription = { ...folder, typeId: 'rclone', displayName: 'rclone', schema: rcloneSchema, producesLocalCopy: false };
const b2: ExporterInstance = { id: 'b2', type: 'rclone', name: 'B2', enabled: true, order: 1, config: { remote: 'b2', path: 'photos' } };

function InstanceHarness({
  initial = nas,
  plugin = folder,
  onChange,
}: Readonly<{ initial?: ExporterInstance; plugin?: PluginDescription; onChange(v: ExporterInstance): void }>) {
  const [instance, setInstance] = useState(initial);
  return (
    <ExporterInstanceForm
      list="exporters"
      instance={instance}
      index={0}
      plugin={plugin}
      errors={[]}
      widgets={{ dir: RootPicker }}
      onChange={(next) => {
        setInstance(next);
        onChange(next);
      }}
    />
  );
}

describe('<ExporterInstanceForm> for a folder type', () => {
  it('edits the layout in the layout editor and the rest in the generated form, each field once', () => {
    cy.intercept('POST', PREVIEW, { body: answer(yearDate) }).as('preview');
    cy.mount(<InstanceHarness onChange={cy.stub().as('change')} />);
    cy.wait('@preview').its('request.body').should('deep.equal', {
      layout: { preset: 'year_month', folder_template: '{YYYY}/{MM}' },
      root: '/mnt/nas',
    });
    for (const label of ['Preset', 'Folder template', 'Verify', 'Collision', 'Create root', 'Require mountpoint', 'Refuse below (GB free)']) {
      cy.get(field(label)).should('have.length', 1);
    }
    cy.get('label:contains("Root") input').should('have.length', 1);
    cy.get('label:contains("Videos root") input').should('have.length', 1);
    cy.contains('button', 'Browse').should('exist');
    cy.contains('button', 'Test').should('exist');
    cy.contains('label', 'Preset').find('select').select('Card / Date');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {
      ...nas,
      config: { root: '/mnt/nas', preset: 'card_date', folder_template: '{card}/{date}' },
    });
    cy.contains('label', 'Create root').find('input').uncheck();
    cy.get('@change').its('lastCall.args.0').its('config').should('deep.equal', {
      root: '/mnt/nas',
      preset: 'card_date',
      folder_template: '{card}/{date}',
      create_root: false,
    });
  });
});

describe('<ExporterInstanceForm> for an rclone type', () => {
  it('previews the layout under its path on the remote, and follows an edited path', () => {
    cy.intercept('POST', PREVIEW, { body: answer(yearDate) }).as('preview');
    cy.intercept('GET', '/api/rclone/remotes', { body: { remotes: ['b2'] } });
    cy.mount(<InstanceHarness initial={b2} plugin={rclone} onChange={cy.stub().as('change')} />);
    cy.wait('@preview').its('request.body').should('deep.equal', { layout: {}, root: '/photos' });
    cy.contains('label', 'Path').find('input').type('/2026');
    cy.wait('@preview').its('request.body').should('deep.equal', { layout: {}, root: '/photos/2026' });
  });

  it('edits the layout in the editor and the remote and transfer settings in the generated form, each field once', () => {
    cy.intercept('POST', PREVIEW, { body: answer(yearDate) });
    cy.intercept('GET', '/api/rclone/remotes', { body: { remotes: ['b2', 'nas-sftp'] } }).as('remotes');
    cy.mount(<InstanceHarness initial={b2} plugin={rclone} onChange={cy.stub().as('change')} />);
    cy.wait('@remotes');
    for (const label of [...LAYOUT_LABELS, 'Remote', 'Path', 'Transfers', 'Checksum', 'Bwlimit', 'Extra flags']) {
      cy.get(field(label)).should('have.length', 1);
    }
    for (const label of FOLDER_ONLY_LABELS) cy.get(field(label)).should('not.exist');
    cy.contains('label', 'Sidecars').should('not.exist');
    cy.contains('label', 'Remote').find('select').should('have.value', 'b2');
    cy.contains('label', 'Path').find('input').should('have.value', 'photos').and('have.class', 'font-mono');
    cy.contains('label', 'Transfers').find('input').should('have.value', '4').and('have.attr', 'max', '32');
    cy.contains('label', 'Checksum').find('input[type=checkbox]').should('be.checked');
    cy.contains('label', 'Extra flags').find('textarea').should('have.value', '');
    cy.contains('label', 'Bwlimit')
      .parent()
      .should('contain.text', 'Bandwidth limit shared by every rclone instance, e.g. 20M or a timetable 08:00,5M 23:00,off');
    cy.contains('label', 'Bwlimit').find('input').type('20M');
    cy.get('@change').its('lastCall.args.0.config').should('deep.equal', { remote: 'b2', path: 'photos', bwlimit: '20M' });
    cy.contains('label', 'Remote').find('select').select('nas-sftp');
    cy.get('@change').its('lastCall.args.0.config').should('deep.equal', { remote: 'nas-sftp', path: 'photos', bwlimit: '20M' });
  });
});
