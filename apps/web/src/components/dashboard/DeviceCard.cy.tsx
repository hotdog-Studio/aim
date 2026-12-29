import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { DeviceState, DeviceView, JobView } from '@aim/core/events';
import { ApiError } from '../../lib/api.ts';
import type { ExporterRef } from '../../lib/types.ts';
import type { Tone } from '../ui/Badge.tsx';
import { DeviceCard } from './DeviceCard.tsx';
import type { DeviceCardProps } from './DeviceCard.tsx';

const device = (o: Partial<DeviceView> = {}): DeviceView => ({
  id: 'SONY-1',
  state: 'waiting',
  sourceKind: 'fake',
  sourceName: 'Fake cards',
  capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true },
  label: 'SONY_A7',
  vendor: 'Sony',
  model: 'ILCE-7M3',
  size: 128e9,
  hasRules: false,
  ...o,
});

const exporters: ExporterRef[] = [
  { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0 },
  { id: 'photos', type: 'immich', name: 'Immich', enabled: true, order: 1 },
  { id: 'cold', type: 'folder', name: 'Cold storage', enabled: false, order: 2 },
];

const importing: JobView = {
  id: 12,
  volume_id: 'SONY-1',
  status: 'running',
  phase: 'copying',
  files_done: 118,
  files_total: 340,
  bytes_done: 2e9,
  bytes_total: 6e9,
  rate_bps: 84e6,
  eta_s: 51,
  current_file: 'DCIM/100MSDCF/DSC04512.ARW',
  exporters: [
    { id: 'nas', name: 'NAS', status: 'running', files_done: 118, files_total: 340, bytes_done: 2e9 },
    { id: 'photos', name: 'Immich', status: 'pending', files_done: 0, files_total: 340, bytes_done: 0 },
  ],
};

/** Mounts one row; every action is a stub that resolves, aliased by its name. */
function mountCard(props: Partial<DeviceCardProps> = {}): void {
  cy.mount(
    <ul>
      <DeviceCard
        device={device()}
        exporters={exporters}
        onImport={cy.stub().as('import').resolves()}
        onUnmount={cy.stub().as('unmount').resolves()}
        onIgnore={cy.stub().as('ignore').resolves()}
        onCancel={cy.stub().as('cancel').resolves()}
        {...props}
      />
    </ul>,
  );
}

const buttonsShouldBe = (labels: string[]): void => {
  cy.get('button').should(($b) => {
    expect([...$b].map((b) => b.textContent)).to.deep.equal(labels);
  });
};

const badgeShouldBe = (text: string, tone: Tone): void => {
  cy.contains('[data-tone]', text).should('have.attr', 'data-tone', tone);
};

describe('<DeviceCard> states', () => {
  const full = ['Import ▾', 'Unmount', 'Ignore'];
  const cases: Array<{ state: DeviceState; text: string; tone: Tone; buttons: string[]; extra?: Partial<DeviceView> }> = [
    { state: 'detected', text: 'Detected', tone: 'muted', buttons: full },
    { state: 'not_camera', text: 'No camera folders (DCIM, PRIVATE/M4ROOT, …)', tone: 'muted', buttons: full },
    { state: 'ignored', text: 'Ignored', tone: 'muted', buttons: ['Unmount', 'Ignore'] },
    { state: 'waiting', text: 'Waiting', tone: 'info', buttons: full },
    { state: 'importing', text: 'Importing', tone: 'info', buttons: ['Cancel'], extra: { jobId: 12 } },
    { state: 'done', text: 'Safe to remove', tone: 'ok', buttons: full },
    { state: 'error', text: 'Mount failed: EIO', tone: 'fail', buttons: full, extra: { message: 'Mount failed: EIO' } },
  ];

  for (const c of cases) {
    it(`${c.state}: '${c.text}' (${c.tone}) with ${c.buttons.join(', ')}`, () => {
      mountCard({ device: device({ state: c.state, ...c.extra }), job: c.state === 'importing' ? importing : undefined });
      badgeShouldBe(c.text, c.tone);
      buttonsShouldBe(c.buttons);
      // A card held for the user offers its rules next to Import ▾.
      if (c.state === 'waiting') cy.contains('a', 'Set rules first').should('have.attr', 'href', '/cards');
      else cy.contains('a', 'Set rules first').should('not.exist');
    });
  }

  it('error without a message reads Error', () => {
    mountCard({ device: device({ state: 'error' }) });
    badgeShouldBe('Error', 'fail');
    cy.contains('[data-tone]', 'Error').should('be.visible');
  });
});

describe('<DeviceCard> a card without camera folders', () => {
  const notCamera = (o: Partial<DeviceView> = {}): DeviceView => device({ state: 'not_camera', ...o });

  it('offers Import ▾, named by its text and described by the explanation under it', () => {
    mountCard({ device: notCamera() });
    cy.contains('p', 'A manual Import imports everything on this card, whatever its folders.')
      .should('be.visible')
      .invoke('attr', 'id')
      .then((id) => {
        cy.contains('button', 'Import ▾').should('have.attr', 'aria-describedby', id);
      });
    cy.get('button[aria-describedby]').should('have.length', 1);
  });

  it('says that auto-import still skips it', () => {
    mountCard({ device: notCamera() });
    cy.contains('Auto-import still skips it.').should('be.visible');
  });

  it('sends the same import as a camera card: no override from the plain panel, the narrowed ids when one is unchecked', () => {
    mountCard({ device: notCamera() });
    cy.contains('button', 'Import ▾').click();
    cy.contains('button', /^Import$/).click();
    cy.get('@import').should('have.been.calledOnceWithExactly');
    cy.contains('button', 'Import ▾').click();
    cy.contains('label', 'Immich').find('input').uncheck();
    cy.contains('button', /^Import$/).click();
    cy.get('@import').should('have.been.calledTwice').and('have.been.calledWithExactly', ['nas']);
  });

  it('shows the explanation, and the button description, on no other state', () => {
    mountCard({ device: device({ state: 'waiting' }) });
    cy.contains('A manual Import imports everything').should('not.exist');
    cy.contains('button', 'Import ▾').should('not.have.attr', 'aria-describedby');
  });

  it('keeps Unmount and Ignore beside it, and shows an error from the worker below', () => {
    mountCard({ device: notCamera(), onImport: cy.stub().as('import').rejects(new ApiError(409, 'Card is still being detected')) });
    cy.contains('button', 'Import ▾').click();
    cy.contains('button', /^Import$/).click();
    cy.contains('[role=alert]', 'Card is still being detected');
    buttonsShouldBe(['Import ▾', 'Unmount', 'Ignore']);
  });
});

describe('<DeviceCard> row', () => {
  it('shows the nickname over the label, then the model and the size', () => {
    mountCard({ device: device({ nickname: 'Holiday card' }) });
    cy.contains('Holiday card');
    cy.contains('SONY_A7').should('not.exist');
    cy.contains('Sony ILCE-7M3');
    cy.contains('128 GB').should('have.class', 'font-mono');
  });

  it('falls back to the label, then the id', () => {
    mountCard({ device: device({ label: undefined, vendor: undefined, model: undefined, size: undefined }) });
    cy.contains('SONY-1').should('be.visible');
  });

  it('tags a card that has rules', () => {
    mountCard({ device: device({ hasRules: true }) });
    badgeShouldBe('rules', 'muted');
    cy.contains('[data-tone]', 'rules').should('be.visible');
  });

  it('has no rules tag without rules', () => {
    mountCard({ device: device({ hasRules: false }) });
    cy.contains('[data-tone]', 'Waiting');
    cy.contains('[data-tone]', 'rules').should('not.exist');
  });

  it('renders a warning in amber under the row', () => {
    mountCard({ device: device({ warning: 'Another connected card has the same ID' }) });
    cy.contains('Another connected card has the same ID').should('have.attr', 'class').and('match', /text-amber/);
  });

  it('shows the worker message for a waiting card', () => {
    mountCard({ device: device({ message: 'Auto-import is off' }) });
    cy.contains('Auto-import is off').should('be.visible');
  });

  it('says a card was checked and had nothing new, safe to pull, with no job to open (a check that finds nothing leaves none)', () => {
    mountCard({ device: device({ state: 'done', newFiles: 0, message: 'Checked: nothing new to import' }) });
    cy.contains('Safe to remove').should('be.visible');
    cy.contains('0 new files').should('be.visible');
    cy.contains('Checked: nothing new to import').should('be.visible');
    cy.get('a[href^="/jobs/"]').should('not.exist');
  });

  it('counts new files while idle', () => {
    mountCard({ device: device({ newFiles: 42 }) });
    cy.contains('42 new files').should('be.visible');
  });
});

describe('<DeviceCard> importing', () => {
  beforeEach(() => {
    mountCard({ device: device({ state: 'importing', jobId: 12, newFiles: 340 }), job: importing });
  });

  it('shows the progress bar and the status line', () => {
    cy.contains('copying · 118/340 · 84 MB/s · ETA 51 s');
    cy.get('progress').should('have.attr', 'aria-label', 'Import of SONY_A7');
    cy.contains('new files').should('not.exist');
  });

  it('shows the current file in mono and one line per exporter', () => {
    cy.contains('DCIM/100MSDCF/DSC04512.ARW').should('have.class', 'font-mono');
    cy.contains('NAS: running · 118/340 · 2 GB');
    cy.contains('Immich: pending · 0/340 · 0 B');
  });

  it('cancels only after a plain confirm step', () => {
    cy.contains('button', 'Cancel').click();
    cy.get('@cancel').should('not.have.been.called');
    cy.contains('button', 'No').click();
    cy.contains('button', 'Cancel').click();
    cy.contains('button', 'Yes, cancel').click();
    cy.get('@cancel').should('have.been.calledOnce');
  });

  it('gives the prompt the focus on No, its question describing both buttons, and Cancel the focus back after No', () => {
    cy.contains('button', 'Cancel').click();
    cy.focused().should('have.text', 'No');
    cy.contains('Cancel this import?')
      .invoke('attr', 'id')
      .then((id) => {
        cy.contains('button', 'No').should('have.attr', 'aria-describedby', id);
        cy.contains('button', 'Yes, cancel').should('have.attr', 'aria-describedby', id);
      });
    cy.focused().click();
    cy.focused().should('have.text', 'Cancel');
  });
});

describe('<DeviceCard> making thumbnails', () => {
  const thumbnailing: JobView = { ...importing, phase: 'making_thumbnails', files_done: 0, rate_bps: 0, eta_s: null, thumbs: { done: 12, total: 284 } };

  it('counts the thumbnails done of the total in place of the files, rate and ETA, while thumbs is set', () => {
    mountCard({ device: device({ state: 'importing', jobId: 12, newFiles: 340 }), job: thumbnailing });
    cy.contains('making_thumbnails · 12/284 thumbnails').should('be.visible');
    cy.contains('MB/s').should('not.exist');
    cy.contains('ETA').should('not.exist');
  });

  it('is the files, rate and ETA again once thumbs is gone', () => {
    mountCard({ device: device({ state: 'importing', jobId: 12, newFiles: 340 }), job: importing });
    cy.contains('copying · 118/340 · 84 MB/s · ETA 51 s').should('be.visible');
    cy.contains('thumbnails').should('not.exist');
  });
});

describe('<DeviceCard> cancel prompt', () => {
  const done = (): Promise<void> => Promise.resolve();
  const row = (d: DeviceView, job?: JobView): ReactElement => (
    <ul>
      <DeviceCard device={d} job={job} exporters={exporters} onImport={done} onUnmount={done} onIgnore={done} onCancel={done} />
    </ul>
  );

  it('closes when its import ends, so the next import on the same card shows Cancel', () => {
    cy.mount(row(device({ state: 'importing', jobId: 12 }), importing)).then(({ rerender }) => {
      cy.contains('button', 'Cancel').click();
      cy.contains('Cancel this import?').should('be.visible');
      // The import finishes without an answer to the prompt; the next one starts on the same row.
      cy.then(() => rerender(row(device({ state: 'done' }))));
      cy.contains('[data-tone]', 'Safe to remove').should('exist');
      cy.then(() => rerender(row(device({ state: 'importing', jobId: 13 }), { ...importing, id: 13 })));
      cy.contains('button', 'Cancel').should('be.enabled');
      cy.contains('Cancel this import?').should('not.exist');
    });
  });
});

describe('<DeviceCard> actions', () => {
  it('imports the enabled exporters by default, sending no override', () => {
    mountCard();
    cy.contains('button', 'Import ▾').click();
    cy.contains('label', 'NAS').find('input').should('be.checked');
    cy.contains('label', 'Immich').find('input').should('be.checked');
    // The worker never runs a disabled exporter, so it is not offered.
    cy.contains('Cold storage').should('not.exist');
    cy.contains('button', /^Import$/).click();
    cy.get('@import').should('have.been.calledOnceWithExactly');
    cy.contains('label', 'NAS').should('not.exist');
  });

  it('imports a narrower set of the enabled exporters as an override', () => {
    mountCard();
    cy.contains('button', 'Import ▾').click();
    cy.contains('label', 'Immich').find('input').uncheck();
    cy.contains('button', /^Import$/).click();
    cy.get('@import').should('have.been.calledOnceWithExactly', ['nas']);
  });

  it('offers no import but the way to Settings when no exporter is enabled', () => {
    mountCard({ exporters: exporters.map((e) => ({ ...e, enabled: false })) });
    cy.contains('button', 'Import ▾').click();
    cy.contains('No exporter is enabled.').find('a').should('have.attr', 'href', '/settings');
    cy.get('input[type=checkbox]').should('not.exist');
    cy.contains('button', /^Import$/).should('not.exist');
  });

  it('cannot import with nothing checked', () => {
    mountCard();
    cy.contains('button', 'Import ▾').click();
    cy.contains('label', 'NAS').find('input').uncheck();
    cy.contains('label', 'Immich').find('input').uncheck();
    cy.contains('button', /^Import$/).should('be.disabled');
  });

  it('unmounts and ignores', () => {
    mountCard();
    cy.contains('button', 'Unmount').click();
    cy.get('@unmount').should('have.been.calledOnce');
    cy.contains('button', 'Ignore').click();
    cy.get('@ignore').should('have.been.calledOnce');
  });

  it('shows a failed action inline and lets it be tried again', () => {
    mountCard({ onUnmount: cy.stub().as('unmount').rejects(new ApiError(409, 'Import in progress')) });
    cy.contains('button', 'Unmount').click();
    cy.get('[role=alert]').should('have.text', 'Import in progress');
    cy.contains('button', 'Unmount').should('be.enabled');
  });
});

/** A source with nothing to unplug: what a drop folder, an upload or a network source declares. */
const NOTHING_TO_REMOVE = { mounts: false, camera: false, cameraFolders: false, removable: false };
const REMOVABLE_CARD = { mounts: true, camera: false, cameraFolders: true, removable: true };

describe('<DeviceCard> by source', () => {
  it('keeps Unmount and "Safe to remove" for a card reader and a camera', () => {
    for (const sourceKind of ['block', 'ptp'] as const) {
      mountCard({ device: device({ sourceKind, state: 'done', capabilities: REMOVABLE_CARD }) });
      badgeShouldBe('Safe to remove', 'ok');
      buttonsShouldBe(['Import ▾', 'Unmount', 'Ignore']);
      cy.contains('[data-tone]', 'Imported').should('not.exist');
    }
  });

  it('reads Safe to remove and offers Unmount from the capabilities, whatever the source is called', () => {
    mountCard({ device: device({ sourceKind: 'usb-recorder', sourceName: 'Recorder', state: 'done', capabilities: REMOVABLE_CARD }) });
    badgeShouldBe('Safe to remove', 'ok');
    buttonsShouldBe(['Import ▾', 'Unmount', 'Ignore']);
    cy.contains('button', 'Unmount').should('be.visible');
  });

  it('reads Imported with no Unmount for a card reader whose source declares nothing to remove', () => {
    mountCard({ device: device({ sourceKind: 'block', state: 'done', capabilities: NOTHING_TO_REMOVE }) });
    badgeShouldBe('Imported', 'ok');
    buttonsShouldBe(['Import ▾', 'Ignore']);
    cy.contains('button', 'Unmount').should('not.exist');
  });

  it('reads Imported for a drop folder when done, with Import ▾ and Ignore but no Unmount', () => {
    mountCard({
      device: device({ sourceKind: 'drop', sourceName: 'Studio NAS', capabilities: NOTHING_TO_REMOVE, state: 'done', label: 'phone', vendor: undefined, model: 'Drop folder' }),
    });
    badgeShouldBe('Imported', 'ok');
    cy.contains('[data-tone]', 'Safe to remove').should('not.exist');
    buttonsShouldBe(['Import ▾', 'Ignore']);
  });

  it("shows the instance's name where the drop folder's kind used to be", () => {
    mountCard({
      device: device({ sourceKind: 'drop', sourceName: 'Studio NAS', capabilities: NOTHING_TO_REMOVE, label: 'phone', vendor: undefined, model: 'Drop folder' }),
    });
    cy.contains('span', /^Studio NAS$/).should('be.visible');
    cy.get('li').should('not.contain.text', 'Drop folder');
  });

  it("shows a drop-in source's instance name, not its kind", () => {
    mountCard({
      device: device({ sourceKind: 'dir-source', sourceName: 'Cards on the NAS', capabilities: NOTHING_TO_REMOVE, vendor: undefined, model: undefined }),
    });
    cy.get('li').should('contain.text', 'Cards on the NAS').and('not.contain.text', 'dir-source');
  });

  it('keeps the camera model of a card reader or a camera, which is the hardware', () => {
    mountCard({ device: device({ sourceKind: 'ptp', sourceName: 'Camera', capabilities: { ...REMOVABLE_CARD, mounts: false, camera: true } }) });
    cy.contains('span', /^Sony ILCE-7M3$/).should('be.visible');
    cy.get('li').should('not.contain.text', 'Camera');
  });

  it("falls back to the instance's name when a reader reports no model", () => {
    mountCard({ device: device({ sourceKind: 'block', sourceName: 'Studio reader', capabilities: REMOVABLE_CARD, vendor: undefined, model: undefined }) });
    cy.contains('span', /^Studio reader$/).should('be.visible');
  });

  it('offers a settling drop folder Import ▾ and Ignore but no Unmount', () => {
    mountCard({
      device: device({ sourceKind: 'drop', capabilities: NOTHING_TO_REMOVE, state: 'detected', message: 'Settling…', vendor: undefined, model: 'Drop folder' }),
    });
    cy.contains('Settling…').should('be.visible');
    buttonsShouldBe(['Import ▾', 'Ignore']);
  });

  it('reads Imported for an upload when done, with Ignore but no Import ▾ and no Unmount', () => {
    mountCard({ device: device({ sourceKind: 'upload', sourceName: 'Upload', capabilities: NOTHING_TO_REMOVE, state: 'done' }) });
    badgeShouldBe('Imported', 'ok');
    buttonsShouldBe(['Ignore']);
    cy.contains('button', 'Unmount').should('not.exist');
  });

  it('offers an upload waiting for its job neither Import ▾ nor "Set rules first": the upload queues its own', () => {
    mountCard({
      device: device({ sourceKind: 'upload', sourceName: 'Upload', capabilities: NOTHING_TO_REMOVE, state: 'waiting', vendor: undefined, model: undefined, size: undefined }),
    });
    badgeShouldBe('Waiting', 'info');
    buttonsShouldBe(['Ignore']);
    cy.contains('a', 'Set rules first').should('not.exist');
  });
});

describe('<DeviceCard> an upload', () => {
  const NOW = Date.UTC(2026, 10, 5, 12, 0, 0);
  const upload = device({
    id: 'upload-0f1e2d3c4b5a69788796a5b4c3d2e1f0',
    sourceKind: 'upload',
    sourceName: 'Upload',
    capabilities: NOTHING_TO_REMOVE,
    state: 'importing',
    jobId: 21,
    label: 'iPhone · Safari',
    vendor: undefined,
    model: undefined,
    size: undefined,
    fstype: 'upload',
  });
  const receiving: JobView = {
    id: 21,
    volume_id: upload.id,
    status: 'running',
    phase: 'receiving',
    files_done: 118,
    files_total: 203,
    bytes_done: 1.2e9,
    bytes_total: 1.7e9,
    rate_bps: 4.2e6,
    eta_s: 360,
    current_file: 'IMG_0412.HEIC',
    exporters: [],
  };
  // The browser went quiet; the worker gives up 27.5 minutes from NOW.
  const waiting: JobView = {
    ...receiving,
    rate_bps: 0,
    eta_s: null,
    waiting: { reason: 'browser', gives_up_at: new Date(NOW + 27.5 * 60_000).toISOString() },
  };

  it('is an ordinary row: the name, Upload as its model, the receiving line and Cancel, no Unmount', () => {
    mountCard({ device: upload, job: receiving, onFinishUpload: cy.stub().as('finish').resolves() });
    cy.contains('iPhone · Safari').should('have.class', 'font-semibold');
    cy.contains('span', /^Upload$/).should('be.visible');
    badgeShouldBe('Importing', 'info');
    cy.contains('receiving · 118/203 · 4.2 MB/s · ETA 6 min 00 s');
    cy.contains('IMG_0412.HEIC').should('have.class', 'font-mono');
    buttonsShouldBe(['Cancel']);
  });

  it('turns amber while the browser is quiet, says when it gives up, and goes on without the rest', () => {
    cy.clock(NOW, ['Date']);
    mountCard({ device: upload, job: waiting, onFinishUpload: cy.stub().as('finish').resolves() });
    badgeShouldBe('Waiting for the browser', 'warn');
    cy.contains('receiving · paused · 118/203 · resumes when the page reopens · gives up in 28 min');
    buttonsShouldBe(['Go on without the rest', 'Cancel']);
    cy.contains('button', 'Go on without the rest').click();
    cy.get('@finish').should('have.been.calledOnceWithExactly');
    cy.get('@cancel').should('not.have.been.called');
  });

  it('counts the minutes down while it waits, never below 0', () => {
    cy.clock(NOW, ['Date', 'setInterval', 'clearInterval']);
    mountCard({ device: upload, job: waiting, onFinishUpload: cy.stub().as('finish').resolves() });
    cy.contains('gives up in 28 min').should('be.visible');
    cy.tick(60_000);
    cy.contains('gives up in 27 min').should('be.visible');
    cy.tick(30 * 60_000);
    cy.contains('gives up in 0 min').should('be.visible');
  });

  it('shows a refused finish inline and lets it be tried again', () => {
    mountCard({ device: upload, job: waiting, onFinishUpload: cy.stub().as('finish').rejects(new ApiError(409, 'Upload is not receiving')) });
    cy.contains('button', 'Go on without the rest').click();
    cy.get('[role=alert]').should('have.text', 'Upload is not receiving');
    cy.contains('button', 'Go on without the rest').should('be.enabled');
  });

  it('gives the focus to Cancel when "Go on without the rest" goes, instead of dropping it to the page', () => {
    // The worker answers the press: the job goes on, the quiet state clears and the button is removed.
    function Goes(): ReactElement {
      const [job, setJob] = useState(waiting);
      return (
        <ul>
          <DeviceCard
            device={upload}
            job={job}
            exporters={exporters}
            onImport={cy.stub().resolves()}
            onUnmount={cy.stub().resolves()}
            onIgnore={cy.stub().resolves()}
            onCancel={cy.stub().resolves()}
            onFinishUpload={() => {
              setJob(receiving);
              return Promise.resolve();
            }}
          />
        </ul>
      );
    }
    cy.mount(<Goes />);

    cy.contains('button', 'Go on without the rest').click();

    buttonsShouldBe(['Cancel']);
    cy.focused().should('have.text', 'Cancel');
  });

  it('leaves the focus alone when the browser comes back by itself and the button was not pressed', () => {
    function Returns(): ReactElement {
      const [job, setJob] = useState(waiting);
      return (
        <>
          <button type="button" onClick={() => setJob(receiving)}>
            Browser is back
          </button>
          <ul>
            <DeviceCard
              device={upload}
              job={job}
              exporters={exporters}
              onImport={cy.stub().resolves()}
              onUnmount={cy.stub().resolves()}
              onIgnore={cy.stub().resolves()}
              onCancel={cy.stub().resolves()}
              onFinishUpload={cy.stub().resolves()}
            />
          </ul>
        </>
      );
    }
    cy.mount(<Returns />);

    cy.contains('button', 'Browser is back').click();

    buttonsShouldBe(['Browser is back', 'Cancel']);
    cy.focused().should('have.text', 'Browser is back');
  });

  it('hides the way on while the cancel prompt is open, and without a finish command', () => {
    mountCard({ device: upload, job: waiting, onFinishUpload: cy.stub().as('finish').resolves() });
    cy.contains('button', 'Cancel').click();
    buttonsShouldBe(['Yes, cancel', 'No']);
    cy.contains('button', 'No').click();
    buttonsShouldBe(['Go on without the rest', 'Cancel']);
    mountCard({ device: upload, job: waiting });
    badgeShouldBe('Waiting for the browser', 'warn');
    buttonsShouldBe(['Cancel']);
    cy.contains('button', 'Go on without the rest').should('not.exist');
  });
});

/** A card reader the OS mounts and AIM only reads: its cards are ejected by a request, not unmounted by AIM. */
const EJECTING_READER = { mounts: false, camera: false, cameraFolders: true, removable: true };
const IN_USE = 'Windows could not eject this card: another program is using it';

describe('<DeviceCard> of a source that ejects', () => {
  const reader = (o: Partial<DeviceView> = {}): DeviceView =>
    device({ sourceKind: 'usb-reader', sourceName: 'Card reader', capabilities: EJECTING_READER, ejects: true, ...o });

  it('reads "Ejected — safe to remove" in the ok tone, with no button: it starts no job, offers no Unmount and no Ignore', () => {
    mountCard({ device: reader({ state: 'ejected' }) });
    badgeShouldBe('Ejected — safe to remove', 'ok');
    buttonsShouldBe([]);
  });

  it('words an ejected card from its state, whatever the source is called and whatever it can do', () => {
    for (const sourceKind of ['volumes', 'block', 'something-else']) {
      mountCard({ device: reader({ state: 'ejected', sourceKind }) });
      badgeShouldBe('Ejected — safe to remove', 'ok');
      buttonsShouldBe([]);
    }
  });

  it('reads Imported, not Safe to remove, for a finished card that has not been ejected, and still offers Import ▾, Unmount and Ignore', () => {
    mountCard({ device: reader({ state: 'done' }) });
    badgeShouldBe('Imported', 'ok');
    cy.contains('[data-tone]', 'Safe to remove').should('not.exist');
    buttonsShouldBe(['Import ▾', 'Unmount', 'Ignore']);
  });

  it('sends Unmount to the command and shows nothing else itself: the row changes by the live state', () => {
    mountCard({ device: reader({ state: 'done' }) });
    cy.contains('button', 'Unmount').click();
    cy.get('@unmount').should('have.been.calledOnce');
    badgeShouldBe('Imported', 'ok');
  });

  it('shows the refusal as the card\'s note, under the state it kept, and not marked safe', () => {
    mountCard({ device: reader({ state: 'done', message: IN_USE }) });
    badgeShouldBe('Imported', 'ok');
    cy.contains('p', IN_USE).should('be.visible');
    cy.contains('[data-tone]', 'Safe to remove').should('not.exist');
    buttonsShouldBe(['Import ▾', 'Unmount', 'Ignore']);
  });

  // The buttons that go when the card is ejected held the focus; nothing said the card was ejected.
  /** A card that ejects: its Unmount is answered by the worker's `ejected` state, as the live state delivers it. */
  function Ejects({ answers }: Readonly<{ answers: boolean }>): ReactElement {
    const [state, setState] = useState<DeviceState>('done');
    return (
      <>
        <button type="button" onClick={() => setState('ejected')}>
          The card is ejected
        </button>
        <ul>
          <DeviceCard
            device={reader({ state })}
            exporters={exporters}
            onImport={cy.stub().resolves()}
            onUnmount={() => {
              if (answers) setState('ejected');
              return Promise.resolve();
            }}
            onIgnore={cy.stub().resolves()}
            onCancel={cy.stub().resolves()}
          />
        </ul>
      </>
    );
  }

  it('gives the row the focus when the ejection that Unmount asked for removes the buttons, and says so', () => {
    cy.mount(<Ejects answers />);
    cy.contains('button', 'Unmount').click();
    buttonsShouldBe(['The card is ejected']);
    cy.focused().should('have.prop', 'tagName', 'LI').and('contain.text', 'Ejected — safe to remove');
    cy.get('output.sr-only').should('have.text', 'SONY_A7 was ejected: safe to remove');
  });

  it('leaves the focus alone when the card is ejected by something else, and still says so', () => {
    cy.mount(<Ejects answers={false} />);
    cy.get('output.sr-only').should('have.text', '');
    cy.contains('button', 'The card is ejected').click();
    buttonsShouldBe(['The card is ejected']);
    cy.focused().should('have.text', 'The card is ejected');
    cy.get('output.sr-only').should('have.text', 'SONY_A7 was ejected: safe to remove');
  });

  it('moves nothing when the card is ejected with the focus on the page and no Unmount pressed for it', () => {
    function EjectsLater(): ReactElement {
      const [state, setState] = useState<DeviceState>('done');
      useEffect(() => {
        const timer = setTimeout(() => setState('ejected'), 300);
        return () => clearTimeout(timer);
      }, []);
      return (
        <ul>
          <DeviceCard
            device={reader({ state })}
            exporters={exporters}
            onImport={cy.stub().resolves()}
            onUnmount={cy.stub().resolves()}
            onIgnore={cy.stub().resolves()}
            onCancel={cy.stub().resolves()}
          />
        </ul>
      );
    }
    cy.mount(<EjectsLater />);
    cy.get('output.sr-only').should('have.text', 'SONY_A7 was ejected: safe to remove');
    buttonsShouldBe([]);
    cy.focused().should('not.exist'); // the focus was on the page and stays there: only a press of Unmount moves it to the row
  });

  for (const scheme of ['light', 'dark'] as const) {
    it(`passes axe with an ejected card, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      mountCard({ device: reader({ state: 'ejected' }) });
      badgeShouldBe('Ejected — safe to remove', 'ok');
      cy.checkA11y();
    });
  }

  it('keeps "Safe to remove" for a finished card of a source that cannot eject (ejects absent)', () => {
    mountCard({ device: device({ sourceKind: 'block', state: 'done', capabilities: REMOVABLE_CARD }) });
    badgeShouldBe('Safe to remove', 'ok');
    buttonsShouldBe(['Import ▾', 'Unmount', 'Ignore']);
  });
});
