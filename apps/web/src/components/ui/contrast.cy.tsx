// The palette's contrast (WCAG 2.1 1.4.3 and 1.4.11), measured from the colours the browser
// computes for the components, in light and in dark: text at least 4.5:1 (all of it is 12 or
// 14 px), the parts that identify a control or show its state or its focus at least 3:1.
// docs/accessibility.md's ratio table lists these pairs. A sample renders the component itself
// where that is cheap, otherwise the classes its component writes, named beside it; what WCAG
// exempts (a disabled control, decoration) is measured for the record only.
import type { ReactElement } from 'react';
import { PAGE, contrastOf } from '../../../cypress/support/contrast.ts';
import type { Paint } from '../../../cypress/support/contrast.ts';
import { FileTree } from '../job/FileTree.tsx';
import { ExporterChips } from '../jobs/ExporterChips.tsx';
import { Pagination } from '../jobs/Pagination.tsx';
import { Badge } from './Badge.tsx';
import { Button } from './Button.tsx';
import { Details } from './Details.tsx';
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

/** The background each Button variant hovers to, light then dark, as Button.tsx writes it. */
const HOVER_BACKGROUNDS = {
  default: ['bg-zinc-100', 'dark:bg-zinc-800'],
  primary: ['bg-blue-700'],
  danger: ['bg-red-50', 'dark:bg-red-950'],
} as const;

const hovered = (variant: keyof typeof HOVER_BACKGROUNDS, text: string): ReactElement => (
  <span className={`${HOVER_BACKGROUNDS[variant].join(' ')} ${text}`}>Save</span>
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
  { name: 'Button, hovered', min: 4.5, paint: 'text', node: hovered('default', 'text-zinc-900 dark:text-zinc-100') },
  { name: 'Primary button', min: 4.5, paint: 'text', node: <Button variant="primary">Sign in</Button> },
  { name: 'Primary button, hovered', min: 4.5, paint: 'text', node: hovered('primary', 'text-white') },
  { name: 'Danger button', min: 4.5, paint: 'text', node: <Button variant="danger">Forget history</Button> },
  {
    name: 'Danger button, hovered',
    min: 4.5,
    paint: 'text',
    node: hovered('danger', 'text-red-700 dark:text-red-400'),
  },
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
    // ThumbStrip.tsx's tile for a file without a thumbnail.
    name: 'Thumbnail tile without a thumbnail',
    min: 4.5,
    paint: 'text',
    node: <span className="bg-zinc-100 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">raw</span>,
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
    // TopBar.tsx's `·` between the sections, aria-hidden.
    name: 'Top bar separator (exempt: decoration)',
    min: 0,
    paint: 'text',
    node: <span className="text-zinc-400">·</span>,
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
    // Button.tsx, ThumbStrip.tsx and TokenPalette.tsx draw this ring at focus-visible; the other
    // controls keep the browser's own two-tone ring.
    name: 'Focus ring',
    min: 3,
    paint: 'outline',
    node: <span className="outline-2 outline-offset-1 outline-blue-600">Save</span>,
  },
  {
    // ProgressBar.tsx's fill (::-webkit-progress-value) on its track: a pseudo-element's colours
    // cannot be read, so its classes on two boxes.
    name: 'Progress bar fill against its track',
    min: 3,
    paint: 'background',
    pick: 'span > span',
    node: (
      <span className="block h-2 bg-zinc-200 dark:bg-zinc-800">
        <span className="block h-2 w-1/2 bg-blue-600 dark:bg-blue-500" />
      </span>
    ),
  },
  {
    // PipelineList.tsx's drag handle (role="img"): a graphic that identifies a control.
    name: 'Drag handle',
    min: 3,
    paint: 'text',
    node: <span className="text-zinc-500 dark:text-zinc-400">⠿</span>,
  },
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

describe('the palette’s contrast (WCAG 1.4.3, 1.4.11)', () => {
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

  it('measures each Button variant hovered as Button.tsx hovers it', () => {
    for (const variant of ['default', 'primary', 'danger'] as const) {
      cy.mount(<Button variant={variant}>Save</Button>);
      cy.get('button').should(($button) => {
        const hovers = ($button.attr('class') ?? '')
          .split(' ')
          .filter((c) => c.includes('hover:bg-'))
          .map((c) => c.replace('enabled:hover:', ''));
        expect(hovers, variant).to.deep.equal(HOVER_BACKGROUNDS[variant]);
      });
    }
  });
});
