import { UploadEngine } from '../../lib/upload/engine.ts';
import { pickedFromFiles } from '../../lib/upload/entries.ts';
import { UploadProvider } from './UploadProvider.tsx';
import { UploadStatusLine } from './UploadStatusLine.tsx';

const KEY = 'aim.upload';

const reply = (status: number, body?: unknown): Promise<Response> =>
  Promise.resolve(new Response(body === undefined ? null : JSON.stringify(body), { status }));

/** AIM behind a stubbed fetch: every file wanted, the job receiving, and no chunk ever answered. */
function fetchStub(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = String(input);
  if (path === '/api/uploads/check') return reply(200, { send: [0, 1], skipped: [], ignored: [], bytes_to_send: 8 });
  if (path === '/api/uploads') return reply(202, { job_id: 7, send: [0, 1] });
  if ((init.method ?? 'GET') === 'GET') return reply(200, { job_id: 7, status: 'running', phase: 'receiving', files: [] });
  return new Promise<Response>(() => undefined);
}

function mountLine(engine: UploadEngine): void {
  cy.mount(
    <UploadProvider engine={engine}>
      <UploadStatusLine />
      <main>A page</main>
    </UploadProvider>,
  );
}

describe('<UploadStatusLine>', () => {
  beforeEach(() => {
    localStorage.removeItem(KEY);
  });

  it('renders nothing while no upload runs', () => {
    mountLine(new UploadEngine({ fetch: fetchStub }));
    cy.contains('main', 'A page').should('be.visible');
    cy.contains('Uploading').should('not.exist');
    cy.get('a').should('not.exist');
  });

  it('shows one mono line linking to the Dashboard while this browser uploads', () => {
    const engine = new UploadEngine({ fetch: fetchStub });
    mountLine(engine);
    cy.then(() => engine.pick(pickedFromFiles([new File(['abcd'], 'a.jpg'), new File(['efgh'], 'b.jpg')])));
    cy.contains('Uploading').should('not.exist');
    cy.then(() => {
      void engine.start();
    });
    cy.contains('a', 'Uploading · 0/2 · 0 B/s').should('have.attr', 'href', '/').parent().should('have.class', 'font-mono');
  });

  it('reads "Uploading · paused" while the upload waits for the page', () => {
    localStorage.setItem(KEY, JSON.stringify({ id: 'a'.repeat(32), job: { jobId: 7, files: [[0, 'd'.repeat(32), 4]] } }));
    mountLine(new UploadEngine({ fetch: fetchStub }));
    cy.contains('a', 'Uploading · paused').should('have.attr', 'href', '/');
  });
});
