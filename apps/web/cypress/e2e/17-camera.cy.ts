// Flow 17 (SC-03, SH-04, D27): a camera over PTP/MTP through the image. The e2e stack carries a fake
// gphoto2 (test/fixtures/bin/gphoto2) with its storage at /camera, switched at run time by the
// camera tasks (plug, unplug, busy), so the image's own wiring is exercised: AIM_PTP, gphoto2 on PATH,
// the work dir, the `downloading` phase in the browser, the busy row, the camera folders rule.
import { BASIC_DATED, exportRoot } from '../support/stack.ts';
import type { ExportRoot } from '../support/stack.ts';

/** The worker polls every 3 s by default, so a plugged camera takes that long (and the probes) to show. */
const APPEARS = { timeout: 30_000 };
/** The fake waits this many seconds before each file it hands over: about five seconds of `downloading` to watch. */
const DOWNLOAD_S = 1;

describe('a camera', () => {
  /** A folder exporter root of each case's own: a reset keeps /import, so the cases would read each other's files. */
  let out: ExportRoot;

  beforeEach(() => {
    out = exportRoot('17-camera');
    // The reset also pulls the camera out of the fake's storage.
    cy.resetAim();
    cy.setupAndLogin();
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.visit('/');
  });

  it('is imported with its download shown, then safe to remove, and its row goes when it is unplugged', () => {
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    // --auto-detect lists the model differently from --summary, so the row's name can only come from the summary.
    cy.plugCamera({ parts: [{ card: 'basic' }], listed: 'Nikon DSC Z 6_2', delay: DOWNLOAD_S });

    cy.contains('li', 'Nikon Z 6_2', APPEARS).as('camera');
    cy.get('@camera').contains('[data-tone]', 'Importing', APPEARS).should('be.visible');
    cy.get('@camera').contains('p', /^downloading · \d\/5 · /).should('be.visible');
    cy.get('@camera').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 60_000 }).should('be.visible');
    cy.waitForJob().should('include', { status: 'success', files_total: 5, files_done: 5, files_failed: 0 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);

    cy.unplugCamera();
    cy.contains('li', 'Nikon Z 6_2', APPEARS).should('not.exist');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
  });

  it('reads "Camera busy or locked" while another program holds it, and imports once that lets go', () => {
    cy.plugCamera({ parts: [{ card: 'basic' }], busy: true });

    cy.contains('li', 'Nikon Z 6_2', APPEARS).as('camera');
    cy.get('@camera').contains('[data-tone="fail"]', 'Camera busy or locked', APPEARS).should('be.visible');
    // Two more probes after the row showed: a whole poll has run while it was busy, and it started nothing.
    cy.cameraSummaries(0).then((asked) => cy.cameraSummaries(asked + 2));
    cy.jobs().should('have.length', 0);

    cy.busyCamera(false);
    cy.get('@camera').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 60_000 }).should('be.visible');
    cy.waitForJob().should('include', { status: 'success', files_done: 5 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);
  });

  it("reads a phone's MTP view by its camera folder: DCIM only, never its Download folder", () => {
    cy.plugCamera({
      maker: 'Google',
      model: 'Pixel 8',
      listed: 'USB PTP Class Camera',
      serial: 'PX8000123',
      parts: [
        { card: 'second-camera' },
        { card: 'nodcim', to: 'Download' },
      ],
    });

    cy.contains('li', 'Google Pixel 8', APPEARS).as('phone');
    cy.get('@phone').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 60_000 }).should('be.visible');
    cy.waitForJob().should('include', { status: 'success', files_total: 3, files_done: 3 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', [
      '2026/2026-10-24/DJI_0001.JPG',
      '2026/2026-10-24/DJI_0002.JPG',
      '2026/2026-10-24/DJI_0003.JPG',
    ]);
  });

  it("reads a Sony's MTP view, date folders and no DCIM, whole", () => {
    cy.plugCamera({
      maker: 'Sony Corporation',
      model: 'ZV-E10',
      listed: 'Sony PTP',
      serial: 'ZV10000456',
      parts: [{ card: 'nodcim', to: '20261023' }],
    });

    cy.contains('li', 'Sony ZV-E10', APPEARS).as('sony');
    cy.get('@sony').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 60_000 }).should('be.visible');
    cy.waitForJob().should('include', { status: 'success', files_total: 1, files_done: 1 });
    // The clip carries no date of its own: the card's mtime (kept by the fake's copy) files it under the 23rd.
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', ['2026/2026-10-23/REC001.MP4']);
  });
});
