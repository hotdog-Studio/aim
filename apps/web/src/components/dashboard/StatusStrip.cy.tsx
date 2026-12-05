import type { HealthView } from '@aim/core/events';
import { emptyState } from '../../hooks/applyEvent.ts';
import { StatusStrip } from './StatusStrip.tsx';

const health = (o: Partial<HealthView> = {}): HealthView => ({ ...emptyState.health, ...o });
const checked_at = '2026-10-28T10:00:00Z';

describe('<StatusStrip>', () => {
  it('shows the service as ok', () => {
    cy.mount(<StatusStrip health={health()} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('Service').find('[data-tone]').should('have.text', 'ok').and('have.attr', 'data-tone', 'ok');
  });

  it('shows the service as down', () => {
    cy.mount(<StatusStrip health={health()} serviceOk={false} autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('Service').find('[data-tone]').should('have.text', 'down').and('have.attr', 'data-tone', 'fail');
  });

  it('shows one Immich entry, its message as the title', () => {
    const immich = { photos: { ok: true, message: 'Immich v1.120', checked_at } };
    cy.mount(<StatusStrip health={health({ immich })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('[title]', 'Immich')
      .should('have.attr', 'title', 'Immich v1.120')
      .find('[data-tone]')
      .should('have.text', 'reachable')
      .and('have.attr', 'data-tone', 'ok');
  });

  it('names each Immich instance when there are several', () => {
    const immich = {
      photos: { ok: true, message: 'Immich v1.120', checked_at },
      family: { ok: false, message: 'connect ECONNREFUSED', checked_at },
    };
    cy.mount(<StatusStrip health={health({ immich })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('Immich (photos)').find('[data-tone]').should('have.attr', 'data-tone', 'ok');
    cy.contains('Immich (family)')
      .should('have.attr', 'title', 'connect ECONNREFUSED')
      .find('[data-tone]')
      .should('have.text', 'unreachable')
      .and('have.attr', 'data-tone', 'fail');
  });

  it('shows the free space of each root, amber when it is not mounted', () => {
    const roots = {
      nas: { path: '/mnt/nas', free_bytes: 412e9, mounted: true },
      usb: { path: '/mnt/usb', free_bytes: 1e9, mounted: false },
    };
    cy.mount(<StatusStrip health={health({ roots })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('.font-mono', '/mnt/nas').parent().find('[data-tone]').should('have.text', '412 GB free').and('have.attr', 'data-tone', 'muted');
    cy.contains('.font-mono', '/mnt/usb')
      .parent()
      .find('[data-tone]')
      .should('have.text', '1 GB free · not mounted')
      .and('have.attr', 'data-tone', 'warn');
  });

  it('says "folder not created yet" for a root that does not exist, not "0 B free · not mounted" (SW-A-16)', () => {
    const roots = { nas: { path: '/mnt/nas/AIM', free_bytes: 0, mounted: false, exists: false as const } };
    cy.mount(<StatusStrip health={health({ roots })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('.font-mono', '/mnt/nas/AIM')
      .parent()
      .find('[data-tone]')
      .should('have.text', 'folder not created yet')
      .and('have.attr', 'data-tone', 'warn');
    cy.contains('not mounted').should('not.exist');
  });

  it('warns that settings were repaired, naming each repair in the title and linking to Settings (SW-A-01)', () => {
    const repairs = ['exporters[0]: Invalid input; this one is not in use', 'general.poll_interval_s: Too big; the default is used'];
    cy.mount(<StatusStrip health={health({ settings_repairs: repairs })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('[data-tone="warn"]', 'Settings repaired').parent().should('have.attr', 'title').and('include', repairs[0]).and('include', repairs[1]);
    cy.contains('[data-tone="warn"]', 'Settings repaired').parent().contains('a', 'see Settings').should('have.attr', 'href', '/settings');
  });

  it('reads a frame without settings_repairs (a worker older than the web) as nothing repaired (R888)', () => {
    const older: Partial<HealthView> = health();
    delete older.settings_repairs;
    cy.mount(<StatusStrip health={older as HealthView} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('Service').should('be.visible');
    cy.contains('Settings repaired').should('not.exist');
  });

  it('shows no repair warning while nothing was repaired', () => {
    cy.mount(<StatusStrip health={health()} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.contains('Service').should('be.visible');
    cy.contains('Settings repaired').should('not.exist');
  });

  describe('tools missing (Task 190)', () => {
    const tool = (name: string, enabled: boolean, found = false): HealthView['tools'][number] => ({
      name,
      found,
      ...(found ? { path: `/usr/bin/${name}` } : {}),
      neededBy: [{ kind: 'transform', typeId: 'video', enabled }],
    });
    const mountWith = (tools: HealthView['tools']) =>
      cy.mount(<StatusStrip health={health({ tools })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);

    it('counts the tools an enabled feature needs and cannot find, and links to the Tools section', () => {
      mountWith([tool('ffmpeg', true), tool('ffprobe', true), tool('dnglab', false), tool('cpfind', true, true)]);
      cy.contains('[data-tone="warn"]', '2 tools missing').parent().contains('a', 'see Tools').should('have.attr', 'href', '/settings#tools');
    });

    it('gives each warning its own link, worded for where it goes, when both the repairs and the tools show', () => {
      cy.mount(<StatusStrip health={health({ settings_repairs: ['exporters[0]: Invalid input; this one is not in use'], tools: [tool('ffmpeg', true)] })} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
      cy.contains('a', 'see Settings').should('have.attr', 'href', '/settings');
      cy.contains('a', 'see Tools').should('have.attr', 'href', '/settings#tools');
      cy.get('a')
        .then((links) => [...links].map((a) => a.textContent))
        .should('deep.equal', ['see Settings', 'see Tools']);
    });

    it('says "1 tool missing" for one', () => {
      mountWith([tool('ffmpeg', true)]);
      cy.contains('[data-tone="warn"]', '1 tool missing').should('be.visible');
    });

    it('counts a .cmd shim as missing', () => {
      mountWith([{ name: 'immich', found: false, path: 'C:\\npm\\immich.cmd', problem: 'cmd-shim', neededBy: [{ kind: 'exporter', typeId: 'immich-cli', enabled: true }] }]);
      cy.contains('1 tool missing').should('be.visible');
    });

    it('shows nothing while every tool is found or only a switched-off feature needs it', () => {
      mountWith([tool('ffmpeg', true, true), tool('dnglab', false)]);
      cy.contains('Service').should('be.visible');
      cy.contains('missing').should('not.exist');
    });

    it('does not count a tool that has no build for the worker’s system (unavailable)', () => {
      const lsblk: HealthView['tools'][number] = { name: 'lsblk', found: false, unavailable: true, neededBy: [{ kind: 'source', typeId: 'block', enabled: true }] };
      mountWith([lsblk, tool('ffmpeg', true)]);
      cy.contains('[data-tone="warn"]', '1 tool missing').should('be.visible');
    });

    it('does not count a tool the person left out when AIM was installed: a deliberate choice is no warning', () => {
      const left = (name: string): HealthView['tools'][number] => ({ name, found: false, left_out: true, neededBy: [{ kind: 'transform', typeId: 'video', enabled: true }] });
      mountWith([left('ffmpeg'), left('ffprobe'), tool('dnglab', true)]);
      cy.contains('[data-tone="warn"]', '1 tool missing').should('be.visible');
      mountWith([left('ffmpeg'), left('ffprobe')]);
      cy.contains('Service').should('be.visible');
      cy.contains('missing').should('not.exist');
    });

    it('shows nothing when only unavailable tools are not found', () => {
      mountWith([{ name: 'lsblk', found: false, unavailable: true, neededBy: [{ kind: 'source', typeId: 'block', enabled: true }] }]);
      cy.contains('Service').should('be.visible');
      cy.contains('missing').should('not.exist');
    });

    it('reads a frame without tools (a worker older than the web) as none missing', () => {
      const older: Partial<HealthView> = health();
      delete older.tools;
      cy.mount(<StatusStrip health={older as HealthView} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
      cy.contains('Service').should('be.visible');
      cy.contains('missing').should('not.exist');
    });
  });

  it('shows an Immich badge and a free-space badge from the health the worker reports', () => {
    // As the worker fills it: immich and roots keyed by exporter id, and the notifiers, which the strip does not show.
    const reported: HealthView = {
      worker_version: '1.5.0',
      schema: 7,
      immich: { photos: { ok: false, message: 'Invalid API key', checked_at } },
      roots: { nas: { path: '/mnt/nas', free_bytes: 412e9, mounted: true } },
      notifiers: { phone: { ok: false, error: 'HTTP 502', at: checked_at } },
      settings_repairs: [],
      tools: [],
      tools_checked: true,
    };
    cy.mount(<StatusStrip health={reported} serviceOk autoImport onToggleAutoImport={cy.stub()} />);
    cy.get('[data-tone]')
      .then((badges) => [...badges].map((b) => b.textContent))
      .should('deep.equal', ['ok', 'unreachable', '412 GB free']);
    cy.contains('[title]', 'Immich').should('have.attr', 'title', 'Invalid API key').find('[data-tone]').should('have.attr', 'data-tone', 'fail');
    cy.contains('.font-mono', '/mnt/nas').parent().find('[data-tone]').should('have.attr', 'data-tone', 'muted');
  });

  it('reports the auto-import toggle', () => {
    cy.mount(<StatusStrip health={health()} serviceOk autoImport onToggleAutoImport={cy.stub().as('toggle')} />);
    cy.contains('label', 'Auto-import').find('input').should('be.checked').and('be.enabled').uncheck();
    cy.get('@toggle').should('have.been.calledOnceWithExactly', false);
  });

  it('disables the auto-import toggle while its change is being saved', () => {
    cy.mount(<StatusStrip health={health()} serviceOk autoImport autoImportSaving onToggleAutoImport={cy.stub()} />);
    cy.contains('label', 'Auto-import').find('input').should('be.disabled').and('be.checked');
  });
});
