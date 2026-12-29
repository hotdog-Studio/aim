// The session as the top bar keeps it: every page view touches /api/state,
// which slides a session last slid more than 5 minutes ago (server components look it up without
// sliding), and sends the page to /login once the session is gone.
import type { StackSqlResult } from '../tasks.ts';

const HOUR_MS = 3_600_000;
/** A short session's lifetime (apps/web/src/server/auth.ts SESSION_SHORT_MS). */
const SESSION_MS = 12 * HOUR_MS;

describe('session', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it("slides the session on the top bar's touch: the browser's cookie and the stored session move on", () => {
    // A session with an hour left, so last slid 11 h ago: the next authenticated request slides it.
    const inAnHour = Date.now() + HOUR_MS;
    cy.task<StackSqlResult>('stackSql', {
      sql: 'update sessions set expires_at = ?',
      params: [new Date(inAnHour).toISOString()],
    })
      .its('changes')
      .should('be.greaterThan', 0);
    // The browser's copy ends then too.
    cy.getCookie('aim_session').should('exist').then((cookie) => {
      cy.setCookie('aim_session', cookie?.value ?? '', {
        domain: cookie?.domain,
        httpOnly: true,
        sameSite: 'lax',
        expiry: inAnHour / 1000,
      });
    });
    cy.getCookie('aim_session').its('expiry').should('be.closeTo', inAnHour / 1000, 1);

    cy.intercept('GET', '/api/state').as('touch');
    cy.visit('/jobs');
    cy.wait('@touch').then(({ response }) => {
      expect(response?.statusCode).to.eq(200);
      const cookie = String(response?.headers['set-cookie']);
      expect(cookie, 'the slid cookie').to.match(/^aim_session=[^;]+; Path=\/; HttpOnly/);
    });
    // The bound is worked out each time the cookie is checked, so a slow step before it cannot move it out of reach.
    cy.getCookie('aim_session')
      .its('expiry')
      .should((expiry) => {
        expect(expiry, 'the slid cookie ends a session length from now').to.be.closeTo((Date.now() + SESSION_MS) / 1000, 120);
      });
    // The presented session moved too; the setup's own session (never presented) did not.
    cy.task<StackSqlResult>('stackSql', { sql: 'select expires_at from sessions order by expires_at' })
      .its('rows')
      .should((rows) => {
        const ends = (rows as Array<{ expires_at: string }>).map((r) => Date.parse(r.expires_at));
        expect(ends).to.have.length(2);
        expect(ends[0], 'the setup session').to.eq(inAnHour);
        expect(ends[1], 'the presented session').to.be.closeTo(Date.now() + SESSION_MS, 120_000);
      });
  });

  it('keeps the CSRF token on an apiRequest that brings headers of its own', () => {
    cy.readSettings().then((settings) => {
      // Without the token a mutating request is refused: the proof that the next one is sent with it.
      cy.request({ method: 'PUT', url: '/api/settings', body: settings, failOnStatusCode: false })
        .its('status')
        .should('eq', 403);
      cy.apiRequest('PUT', '/api/settings', settings, { headers: { accept: 'application/json' } })
        .its('body')
        .should('deep.include', { ok: true });
    });
  });

  it('answers 404 to /_next/image signed out: with no parameters the optimiser would answer 400, so 404 shows it is off', () => {
    cy.clearCookies();
    cy.request({ url: '/_next/image', failOnStatusCode: false }).its('status').should('eq', 404);
  });

  it("sends the open page to /login when its touch finds the session gone", () => {
    // Hold the page's touch until the session has ended elsewhere ("log out everywhere"), so the
    // page itself rendered signed in and only the touch's 401 can send it away.
    let release: (() => void) | undefined;
    cy.intercept({ method: 'GET', url: '/api/state', times: 1 }, () => new Promise<void>((resolve) => {
      release = resolve;
    })).as('touch');
    cy.visit('/jobs');
    cy.contains('h1', 'Jobs').should('be.visible');
    cy.contains('header span', 'tom').should('be.visible');
    cy.wrap(null).should(() => expect(release, 'the held touch').to.be.a('function'));
    cy.apiRequest('POST', '/api/auth/logout?all=1').its('status').should('eq', 204);
    cy.then(() => release?.());

    cy.wait('@touch').its('response.statusCode').should('eq', 401);
    cy.location('pathname').should('eq', '/login');
    cy.contains('h1', 'Sign in').should('be.visible');
  });
});
