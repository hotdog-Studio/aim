// The palette's contrast (WCAG 2.1 1.4.3 and 1.4.11), measured from the colours the browser
// computes for the components, in light and in dark: text at least 4.5:1 (all of it is 10, 12 or
// 14 px; the 10 px is the bell's unread count), the parts that identify a control or show its
// state or its focus at least 3:1.
// docs/accessibility.md's ratio table lists these pairs. A sample renders the component itself;
// where the browser cannot show the pair at rest (a hover, a focus ring, a progress bar's
// pseudo-elements), it paints the classes the component writes, and a test below checks that the
// component writes exactly those, so a changed token fails here too. What WCAG exempts (a disabled
// control, decoration) is measured for the record only.
import type { ReactElement } from 'react';
import { PAGE, contrastOf } from '../../../cypress/support/contrast.ts';
import type { Paint } from '../../../cypress/support/contrast.ts';
import { TOAST } from '../Toasts.tsx';
import { TopBar, UNREAD_PILL } from '../TopBar.tsx';
import { FileTree } from '../job/FileTree.tsx';
import { LogView } from '../job/LogView.tsx';
import { ThumbStrip } from '../job/ThumbStrip.tsx';
import { ExporterChips } from '../jobs/ExporterChips.tsx';
import { Pagination } from '../jobs/Pagination.tsx';
import { SchemaForm } from '../settings/SchemaForm.tsx';
import { TokenPalette } from '../settings/TokenPalette.tsx';
import { TreePreview } from '../settings/TreePreview.tsx';
import { UnknownConfig } from '../settings/UnknownConfig.tsx';
import { Badge } from './Badge.tsx';
import { Button } from './Button.tsx';
import { Details } from './Details.tsx';
import { ProgressBar } from './ProgressBar.tsx';
import { Table } from './Table.tsx';
import { ERROR, HINT, LINK_BUTTON, MUTED, WARNING } from './text.ts';

interface Sample {
  name: string;
  /** 4.5 for text, 3 for a control's boundary, state or focus ring, 0 for what WCAG exempts. */
  min: 4.5 | 3 | 0;
  paint: Paint;
  /** The measured element, when it is not the sample's first: a selector inside the sample. */
  pick?: string;
  node: ReactElement;
}

// The classes the copied samples paint, as their components write them (the tests at the end
// hold the components to them).

/** Each Button variant hovered: the background it hovers to and the text it keeps, light then dark. */
const HOVERED = {
  default: { bg: ['bg-zinc-100', 'dark:bg-zinc-800'], text: ['text-zinc-900', 'dark:text-zinc-100'] },
  primary: { bg: ['bg-blue-700'], text: ['text-white'] },
  danger: { bg: ['bg-red-50', 'dark:bg-red-950'], text: ['text-red-700', 'dark:text-red-400'] },
} as const;
type Variant = keyof typeof HOVERED;

/** The ring Button, ThumbStrip's tiles, TokenPalette's chips and the text-only scroll regions draw at focus-visible, in both schemes. */
const RING = ['outline-2', 'outline-offset-1', 'outline-blue-600'];
/** ProgressBar's track and fill. */
const TRACK = ['bg-zinc-200', 'dark:bg-zinc-800'];
const FILL = ['bg-blue-600', 'dark:bg-blue-500'];
/** PipelineList's drag handle; PipelineList.cy.tsx measures the handle itself. */
const HANDLE = ['text-zinc-500', 'dark:text-zinc-400'];

const hovered = (variant: Variant): ReactElement => (
  <span className={[...HOVERED[variant].bg, ...HOVERED[variant].text].join(' ')}>Save</span>
);

const SAMPLES: readonly Sample[] = [
  { name: 'Body text', min: 4.5, paint: 'text', node: <p>Plug in a camera or card reader.</p> },
  { name: 'Muted text (MUTED)', min: 4.5, paint: 'text', node: <p className={MUTED}>1 import</p> },
  { name: 'Hint (HINT)', min: 4.5, paint: 'text', node: <p className={HINT}>Where the files go</p> },
  { name: 'Error (ERROR)', min: 4.5, paint: 'text', node: <p className={ERROR}>Not saved.</p> },
  { name: 'Warning (WARNING)', min: 4.5, paint: 'text', node: <p className={WARNING}>Imports are paused.</p> },
  { name: 'Link', min: 4.5, paint: 'text', node: <a href="#here">All jobs</a> },
  { name: 'Link button (LINK_BUTTON)', min: 4.5, paint: 'text', node: <button className={LINK_BUTTON}>Edit</button> },
  { name: 'See details… (Details)', min: 4.5, paint: 'text', pick: 'summary', node: <Details>More</Details> },
  { name: 'Badge ok', min: 4.5, paint: 'text', node: <Badge tone="ok">success</Badge> },
  { name: 'Badge warn', min: 4.5, paint: 'text', node: <Badge tone="warn">partial</Badge> },
  { name: 'Badge fail', min: 4.5, paint: 'text', node: <Badge tone="fail">failed</Badge> },
  { name: 'Badge muted', min: 4.5, paint: 'text', node: <Badge tone="muted">cancelled</Badge> },
  { name: 'Badge info', min: 4.5, paint: 'text', node: <Badge tone="info">running</Badge> },
  { name: 'Button', min: 4.5, paint: 'text', node: <Button>Save</Button> },
  { name: 'Button, hovered', min: 4.5, paint: 'text', node: hovered('default') },
  { name: 'Primary button', min: 4.5, paint: 'text', node: <Button variant="primary">Sign in</Button> },
  { name: 'Primary button, hovered', min: 4.5, paint: 'text', node: hovered('primary') },
  { name: 'Danger button', min: 4.5, paint: 'text', node: <Button variant="danger">Forget history</Button> },
  { name: 'Danger button, hovered', min: 4.5, paint: 'text', node: hovered('danger') },
  { name: 'Disabled button (exempt: inactive)', min: 0, paint: 'text', node: <Button disabled>Retry failed</Button> },
  {
    name: 'Table header',
    min: 4.5,
    paint: 'text',
    pick: 'th',
    node: (
      <Table>
        <thead>
          <tr>
            <th>Date</th>
          </tr>
        </thead>
      </Table>
    ),
  },
  {
    name: 'Exporter chip',
    min: 4.5,
    paint: 'text',
    pick: '[title]',
    node: <ExporterChips summary={[{ exporter_id: 'nas', done: 5, skipped: 0, failed: 0 }]} exporters={[{ id: 'nas', name: 'nas' }]} />,
  },
  {
    name: 'Exporter chip, failed',
    min: 4.5,
    paint: 'text',
    pick: '[title]',
    node: <ExporterChips summary={[{ exporter_id: 'nas', done: 3, skipped: 0, failed: 2 }]} exporters={[{ id: 'nas', name: 'nas' }]} />,
  },
  {
    name: 'Thumbnail tile without a thumbnail (ThumbStrip)',
    min: 4.5,
    paint: 'text',
    pick: 'a',
    node: <ThumbStrip jobId={1} files={[{ rowid: 1, relpath: 'DCIM/100MSDCF/DSC00003.ARW', kind: 'photo', thumb: false, skipped: false }]} total={1} />,
  },
  { name: 'Text field', min: 4.5, paint: 'text', node: <input aria-label="Root" defaultValue="/import/nas" /> },
  {
    name: 'Text field placeholder',
    min: 4.5,
    paint: 'placeholder',
    node: <input aria-label="Filename" placeholder="Filename contains…" />,
  },
  {
    name: "A file tree's folder count (FileTree)",
    min: 4.5,
    paint: 'text',
    pick: 'li > span',
    node: <FileTree tree={{ name: '', children: [{ name: 'DCIM', count: 5 }] }} />,
  },
  {
    name: "The pages' gap (Pagination)",
    min: 4.5,
    paint: 'text',
    pick: 'li[aria-hidden]',
    node: <Pagination page={1} per_page={50} total={1000} href={(p) => `/jobs?page=${p}`} />,
  },
  {
    name: "Top bar's current section, against its fill (TopBar)",
    min: 4.5,
    paint: 'text',
    pick: 'nav a[aria-current]',
    node: <TopBar username="tom" active="jobs" />,
  },
  {
    name: "Top bar's other sections, against the bar (TopBar)",
    min: 4.5,
    paint: 'text',
    pick: 'nav a:not([aria-current])',
    node: <TopBar username="tom" active="jobs" />,
  },
  {
    name: 'Unread count pill (TopBar)',
    min: 4.5,
    paint: 'text',
    node: <span className={UNREAD_PILL}>99+</span>,
  },
  {
    name: 'Toast text (Toasts)',
    min: 4.5,
    paint: 'text',
    node: <div className={TOAST}>Card imported</div>,
  },
  {
    name: 'Toast link (Toasts)',
    min: 4.5,
    paint: 'text',
    pick: 'a',
    node: (
      <div className={TOAST}>
        <a href="#here">View job</a>
      </div>
    ),
  },
  {
    name: 'Toast level badges (Toasts)',
    min: 4.5,
    paint: 'text',
    pick: '[data-tone="fail"]',
    node: (
      <div className={TOAST}>
        <Badge tone="fail">error</Badge> <Badge tone="warn">warn</Badge> <Badge tone="info">info</Badge>
      </div>
    ),
  },
  { name: 'Text field border', min: 3, paint: 'border', node: <input aria-label="Root" /> },
  {
    name: 'Select border',
    min: 3,
    paint: 'border',
    node: (
      <select aria-label="Status">
        <option>All</option>
      </select>
    ),
  },
  {
    // The other controls keep the browser's own two-tone ring.
    name: 'Focus ring',
    min: 3,
    paint: 'outline',
    node: <span className={RING.join(' ')}>Save</span>,
  },
  {
    // A pseudo-element's colours (::-webkit-progress-value on ::-webkit-progress-bar) cannot be
    // read, so the bar's classes on two boxes.
    name: 'Progress bar fill against its track',
    min: 3,
    paint: 'background',
    pick: 'span > span',
    node: (
      <span className={`block h-2 ${TRACK.join(' ')}`}>
        <span className={`block h-2 w-1/2 ${FILL.join(' ')}`} />
      </span>
    ),
  },
  { name: 'Drag handle', min: 3, paint: 'text', node: <span className={HANDLE.join(' ')}>⠿</span> },
];

/** A sample's measured pair, as the failure message and the command log show it. */
function measure(sample: HTMLElement, page: Element): { ratio: number; min: number; line: string } {
  const spec = SAMPLES.find((s) => s.name === sample.dataset.sample);
  if (spec === undefined) throw new Error(`No sample ${sample.dataset.sample}`);
  const el = spec.pick === undefined ? sample.firstElementChild : sample.querySelector(spec.pick);
  if (el === null) throw new Error(`Nothing to measure in ${spec.name}`);
  const { fg, bg, ratio } = contrastOf(el, page, spec.paint);
  return { ratio, min: spec.min, line: `${spec.name}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1 (min ${spec.min})` };
}

function Palette(): ReactElement {
  return (
    <div data-page className={PAGE}>
      {SAMPLES.map((s) => (
        <div key={s.name} data-sample={s.name} className="mb-1">
          {s.node}
        </div>
      ))}
    </div>
  );
}

/** A class's variants and its utility, split at the colons outside brackets: `[&::x]:bg-y` is two parts. */
function partsOf(cls: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let part = '';
  for (const ch of cls) {
    if (ch === '[') depth += 1;
    else if (ch === ']') depth -= 1;
    if (ch === ':' && depth === 0) {
      parts.push(part);
      part = '';
    } else {
      part += ch;
    }
  }
  return [...parts, part];
}

/**
 * The element's classes for `utility` (a prefix such as `bg-`) that apply exactly under
 * `variants`, written without them and keeping `dark:`: under ['enabled', 'hover'],
 * `dark:enabled:hover:bg-zinc-800` reads `dark:bg-zinc-800`. With no variants, the classes that
 * always apply, light or dark.
 */
function classesUnder($el: JQuery, variants: readonly string[], utility: string): string[] {
  return ($el.attr('class') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((cls) => {
      const parts = partsOf(cls);
      const name = parts.pop() ?? '';
      const others = parts.filter((p) => p !== 'dark');
      const exact = others.length === variants.length && variants.every((v) => others.includes(v));
      if (!exact || !name.startsWith(utility)) return [];
      return [parts.includes('dark') ? `dark:${name}` : name];
    });
}

describe('the palette’s contrast (WCAG 1.4.3, 1.4.11)', () => {
  beforeEach(() => {
    // The top bar's session touch.
    cy.intercept('GET', '/api/state', { statusCode: 200, body: {} });
  });

  for (const scheme of ['light', 'dark'] as const) {
    it(`gives text 4.5:1, and a control's boundary, state and focus ring 3:1, in ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      cy.mount(<Palette />);
      cy.get('[data-sample]').should('have.length', SAMPLES.length);
      cy.get('[data-page]').then(($page) => {
        const page = $page[0] as HTMLElement;
        const measured = [...page.querySelectorAll<HTMLElement>('[data-sample]')].map((s) => measure(s, page));
        Cypress.log({ name: 'contrast', message: measured.map((m) => m.line).join('\n') });
        const under = measured.filter((m) => m.ratio < m.min).map((m) => m.line);
        expect(under, `pairs under their minimum in ${scheme}`).to.deep.equal([]);
      });
    });
  }
});

describe('the copied samples, as their components write them', () => {
  it('writes each Button variant’s hovered background and text as the sampled classes', () => {
    for (const variant of Object.keys(HOVERED) as Variant[]) {
      cy.mount(<Button variant={variant}>Save</Button>);
      cy.get('button').should(($button) => {
        // have.members: the order a component writes its classes in is no part of what the sample paints.
        expect(classesUnder($button, ['enabled', 'hover'], 'bg-'), `${variant}: hovered background`).to.have.members(
          HOVERED[variant].bg,
        );
        expect(classesUnder($button, [], 'text-'), `${variant}: text`).to.have.members(HOVERED[variant].text);
        expect(classesUnder($button, ['enabled', 'hover'], 'text-'), `${variant}: hovered text`).to.have.members([]);
      });
    }
  });

  it('draws the sampled ring at focus-visible on a button, a thumbnail tile, a token chip and each text-only scroll region, and no other', () => {
    cy.intercept('GET', '/api/jobs/1/log', { body: [] });
    const owners: Array<[string, ReactElement, string]> = [
      ['Button', <Button key="b">Save</Button>, 'button'],
      ['ThumbStrip', <ThumbStrip key="t" jobId={1} files={[{ rowid: 1, relpath: 'a.ARW', kind: 'photo', thumb: false, skipped: false }]} total={1} />, 'a'],
      ['TokenPalette', <TokenPalette key="p" onInsert={() => undefined} />, 'fieldset button'],
      // The scroll regions: a box with nothing focusable in it is a Tab stop (ui/scrollRegion.ts).
      ['LogView', <LogView key="l" jobId={1} live={false} tz="UTC" />, '[data-log]'],
      ['Table (Settings used)', <Table key="t" label="Settings used"><tbody><tr><td>a</td></tr></tbody></Table>, '[role=region]'],
      [
        'SchemaForm (read-only value)',
        <SchemaForm key="s" schema={{ type: 'object', properties: { headers: { type: 'object' } } }} value={{ headers: { a: 'b' } }} errors={[]} pathPrefix="c" onChange={() => undefined} />,
        'pre',
      ],
      ['UnknownConfig', <UnknownConfig key="u" name="Old" config={{ a: 1 }} />, 'pre'],
      ['TreePreview', <TreePreview key="v" tree={{ name: '', children: [{ name: 'a', count: 1 }] }} paths={['/a']} />, '[role=region]'],
    ];
    for (const [owner, node, pick] of owners) {
      cy.mount(node);
      cy.get(pick)
        .first()
        .should(($control) => {
          expect(classesUnder($control, ['focus-visible'], 'outline'), `${owner}: ring`).to.have.members(RING);
          expect(classesUnder($control, [], 'outline'), `${owner}: ring at rest`).to.have.members([]);
        });
    }
  });

  it('paints the progress bar with the sampled track and fill, in Chromium and in Firefox', () => {
    cy.mount(<ProgressBar value={1} max={2} label="Import of basic" />);
    cy.get('progress').should(($bar) => {
      expect(classesUnder($bar, ['[&::-webkit-progress-value]'], 'bg-'), 'fill').to.have.members(FILL);
      expect(classesUnder($bar, ['[&::-moz-progress-bar]'], 'bg-'), 'fill (Firefox)').to.have.members(FILL);
      expect(classesUnder($bar, ['[&::-webkit-progress-bar]'], 'bg-'), 'track').to.have.members(TRACK);
      expect(classesUnder($bar, [], 'bg-'), 'track (Firefox: the element)').to.have.members(TRACK);
    });
  });
});
