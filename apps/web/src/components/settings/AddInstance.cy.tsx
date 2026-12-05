import type { ToolView } from '@aim/core/events';
import type { PluginDescription } from '@aim/core/plugins';
import { AddInstance } from './AddInstance.tsx';

const exporter = (typeId: string, displayName: string): PluginDescription => ({
  kind: 'exporter',
  typeId,
  displayName,
  schema: { type: 'object', properties: {} },
  producesLocalCopy: false,
  supportsTest: false,
  builtin: true,
});
const transformer = (typeId: string, displayName: string): PluginDescription => ({ ...exporter(typeId, displayName), kind: 'transformer' });

const folder = exporter('folder', 'Folder');
const rclone = exporter('rclone', 'Rclone');
const restic = exporter('restic', 'Restic');
const video = transformer('video', 'Video proxy');
const dng = transformer('dng', 'DNG');
const plugins = [folder, rclone, restic, video, dng];

const need = (kind: ToolView['neededBy'][number]['kind'], typeId: string, conditional = false): ToolView['neededBy'][number] => ({
  kind,
  typeId,
  enabled: false,
  ...(conditional ? { conditional: true as const } : {}),
});
const leftOut = (name: string, ...neededBy: ToolView['neededBy']): ToolView => ({ name, found: false, left_out: true, neededBy });
const SUFFIX = ' \u2014 left out when AIM was installed';

describe('AddInstance with tools left out at install', () => {
  it('lists a type whose tool was left out disabled, its name followed by " — left out when AIM was installed", and the others as they were', () => {
    const tools = [leftOut('rclone', need('exporter', 'rclone'), need('exporter', 'restic', true))];
    cy.mount(<AddInstance kind="exporter" plugins={plugins} tools={tools} onAdd={cy.stub()} />);
    cy.get('select[aria-label="Exporter type"] option').then(($options) => {
      expect($options.toArray().map((o) => [o.textContent, (o as HTMLOptionElement).disabled])).to.deep.equal([
        ['Folder', false],
        [`Rclone${SUFFIX}`, true],
        ['Restic', false],
      ]);
    });
  });

  it('starts on the first type that can be added, and Add hands that one over', () => {
    const onAdd = cy.stub().as('onAdd');
    cy.mount(<AddInstance kind="exporter" plugins={[rclone, folder]} tools={[leftOut('rclone', need('exporter', 'rclone'))]} onAdd={onAdd} />);
    cy.get('select[aria-label="Exporter type"]').should('have.value', 'folder');
    cy.contains('button', 'Add exporter').click();
    cy.get('@onAdd').should('have.been.calledOnceWith', folder);
  });

  it('disables Add when every type was left out', () => {
    cy.mount(<AddInstance kind="transformer" plugins={[video, dng]} tools={[leftOut('ffmpeg', need('transform', 'video')), leftOut('dnglab', need('transform', 'dng'))]} onAdd={cy.stub()} />);
    cy.contains('button', 'Add transform').should('be.disabled');
    cy.get('select[aria-label="Transform type"] option:disabled').should('have.length', 2);
  });

  it('is the plain list with no tools, with a tool that is merely missing, and for a kind the left-out tool does not serve', () => {
    const missing: ToolView = { name: 'ffmpeg', found: false, neededBy: [need('transform', 'video')] };
    cy.mount(<AddInstance kind="transformer" plugins={plugins} tools={[missing]} onAdd={cy.stub()} />);
    cy.get('select[aria-label="Transform type"] option:disabled').should('not.exist');
    cy.mount(<AddInstance kind="transformer" plugins={plugins} onAdd={cy.stub()} />);
    cy.get('select[aria-label="Transform type"] option').should('have.length', 2);
    cy.mount(<AddInstance kind="exporter" plugins={plugins} tools={[leftOut('ffmpeg', need('transform', 'video'))]} onAdd={cy.stub()} />);
    cy.get('select[aria-label="Exporter type"] option:disabled').should('not.exist');
  });
});
