import type { NotificationsQuery } from '@aim/core/events';
import { NotificationFilters } from './NotificationFilters.tsx';

const query = (patch: Partial<NotificationsQuery> = {}): NotificationsQuery => ({
  show: 'unread',
  page: 1,
  per_page: 50,
  ...patch,
});

describe('<NotificationFilters>', () => {
  it('offers Unread then All as links, the list shown marked current', () => {
    cy.mount(<NotificationFilters query={query()} />);
    cy.get('nav[aria-label=Show] a').then(($links) => {
      expect([...$links].map((a) => a.textContent)).to.deep.equal(['Unread', 'All']);
    });
    cy.contains('a', 'Unread')
      .should('have.attr', 'aria-current', 'page')
      .and('have.attr', 'href', '/notifications?show=unread');
    cy.contains('a', 'All').should('not.have.attr', 'aria-current');
    cy.contains('a', 'All').should('have.attr', 'href', '/notifications?show=all');
  });

  it('marks All current on the All list, and keeps the event filter in both links, going back to page 1', () => {
    cy.mount(<NotificationFilters query={query({ show: 'all', event: 'job.problem', page: 3 })} />);
    cy.contains('a', 'All').should('have.attr', 'aria-current', 'page');
    cy.contains('a', 'Unread').should('not.have.attr', 'aria-current');
    cy.contains('a', 'Unread').should('have.attr', 'href', '/notifications?show=unread&event=job.problem');
  });

  it('has an event select starting at Any, with the five events, in a GET form that keeps the list shown', () => {
    cy.mount(<NotificationFilters query={query({ show: 'all' })} />);
    cy.get('form')
      .should('have.attr', 'method', 'get')
      .and('have.attr', 'action', '/notifications');
    cy.get('form input[name=show]').should('have.value', 'all');
    cy.get('select[name=event]').should('have.value', '');
    cy.get('select[name=event] option').then(($options) => {
      expect([...$options].map((o) => o.textContent)).to.deep.equal([
        'Any',
        'Job finished',
        'Job problem',
        'Card removable',
        'Card detected',
        'System error',
      ]);
    });
    cy.contains('button[type=submit]', 'Apply').should('be.visible');
  });

  it('shows the event filter in force', () => {
    cy.mount(<NotificationFilters query={query({ event: 'system.error' })} />);
    cy.get('select[name=event]').should('have.value', 'system.error');
  });
});
