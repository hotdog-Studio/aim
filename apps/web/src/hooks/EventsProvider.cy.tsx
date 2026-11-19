import { useState } from 'react';
import type { ReactElement } from 'react';
import type { AimEvent, JobView, StateSnapshot } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import {
  FakeEventSource,
  holdStateFetches,
  installFakeEventSource,
  streamsOpened,
} from '../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../cypress/support/router.tsx';
import { emptyState } from './applyEvent.ts';
import { navigation } from './event-hub.ts';
import { EventsProvider, useEventFrames, useStreamReconnect, useUnreadCount } from './EventsProvider.tsx';
import { useEvents } from './useEvents.ts';

const job = (id: number, files_done = 0): JobView => ({
  id,
  volume_id: 'SONY-1',
  status: 'running',
  phase: 'copying',
  files_done,
  files_total: 340,
  bytes_done: 0,
  bytes_total: 0,
  rate_bps: 0,
  eta_s: null,
  exporters: [],
});

const entry = (id: number): NotificationView => ({
  id,
  ts: '2026-11-06T10:00:00.000Z',
  event: 'job.finished',
  level: 'info',
  title: `Card ${id} imported`,
  body: '',
  read: false,
  deliveries: [],
});

const notification = (id: number, unread: number): AimEvent => ({
  type: 'notification',
  notification: entry(id),
  unread,
  update: false,
});

/** A consumer: its connection flag and job count, under a name so two can sit side by side. */
function Consumer({
  name,
  initial = emptyState,
  jobId,
}: Readonly<{ name: string; initial?: StateSnapshot; jobId?: number }>): ReactElement {
  const live = useEvents(initial, { jobId });
  return (
    <p>
      <output data-cy={`${name}-connected`}>{live.connected ? 'connected' : 'disconnected'}</output>
      <output data-cy={`${name}-jobs`}>{live.jobs.map((j) => j.files_done).join(',')}</output>
    </p>
  );
}

function Count(): ReactElement {
  return <output data-cy="unread">{useUnreadCount()}</output>;
}

/** What `useEventFrames` hears, as the frame types in order. */
function Frames(): ReactElement {
  const [heard, setHeard] = useState<string[]>([]);
  useEventFrames((e) => setHeard((h) => [...h, e.type]));
  return <output data-cy="frames">{heard.join(',')}</output>;
}

/** How many times the stream came back after a drop: what `useStreamReconnect` hears. */
function Reconnects(): ReactElement {
  const [count, setCount] = useState(0);
  useStreamReconnect(() => setCount((n) => n + 1));
  return <output data-cy="reconnects">{count}</output>;
}

/** Mounts a second consumer on demand: a page the user moved to under the same provider. */
function LateConsumer({
  initial,
  jobId,
}: Readonly<{ initial?: StateSnapshot; jobId?: number }>): ReactElement {
  const [shown, setShown] = useState(false);
  return (
    <>
      <button onClick={() => setShown(true)}>Move to the dashboard</button>
      {shown && <Consumer name="late" initial={initial} jobId={jobId} />}
    </>
  );
}

const mountWith = (initialUnread: number, ...children: ReactElement[]) =>
  cy.mount(
    <WithRouter router={stubRouter()}>
      <EventsProvider initialUnread={initialUnread}>{children}</EventsProvider>
    </WithRouter>,
  );

const open = () => streamsOpened(1).then(() => FakeEventSource.latest().open());
const emit = (frame: AimEvent | string) => cy.then(() => FakeEventSource.latest().emit(frame));
/**
 * The first frame of the worker's stream (api.ts sends the state before anything else). The hub
 * then ignores the open-time /api/state answer whichever order they land in, so a later frame
 * cannot be overwritten by the fallback snapshot on a slow machine.
 */
const seedState = (...jobs: JobView[]) => emit({ type: 'state', state: { ...emptyState, jobs } });

/**
 * The hub's 1 s reconnect backoff is the page's own setTimeout: faked, so a retry comes when the spec ticks it, not
 * when the box lets it. Returns the delays of the timers the page has started since, for `backoffsArmed`.
 */
function fakeBackoff(): number[] {
  const delays: number[] = [];
  cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
  cy.window({ log: false }).then((win) => {
    const set = win.setTimeout;
    win.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      delays.push(delay ?? 0);
      return Reflect.apply(set, win, [handler, delay, ...args]);
    }) as typeof win.setTimeout;
  });
  return delays;
}

/** Retries until the page has armed exactly `n` backoff timers in all: the error probe's answer has come and been acted on. */
const backoffsArmed = (delays: number[], n: number) =>
  cy.wrap(delays, { log: false }).should((started) => {
    expect(started.filter((ms) => ms === 1_000)).to.have.length(n);
  });

describe('EventsProvider', () => {
  installFakeEventSource();
  holdStateFetches();

  it('holds one stream for the tab, however many hooks read it (R322)', () => {
    cy.intercept('GET', '/api/state', { body: emptyState }).as('state');
    mountWith(0, <Consumer key="a" name="a" />, <Consumer key="b" name="b" />, <Count key="c" />);
    open();
    cy.get('[data-cy=a-connected]').should('have.text', 'connected');
    cy.get('[data-cy=b-connected]').should('have.text', 'connected');
    cy.wait('@state');
    // One stream, and one /api/state fetch for the open, not one for each consumer.
    cy.get('@state.all').should('have.length', 1);
    streamsOpened(1).then((streams) => {
      expect(streams[0]?.url).to.equal('/api/events');
    });
  });

  it('prints the server count on the first render, then follows the frames', () => {
    cy.intercept('GET', '/api/state', { body: { ...emptyState, unread_notifications: 4 } }).as(
      'state',
    );
    mountWith(4, <Count />);
    cy.get('[data-cy=unread]').should('have.text', '4');
    open();
    cy.wait('@state');
    emit(notification(9, 5));
    cy.get('[data-cy=unread]').should('have.text', '5');
    emit({ type: 'notifications_read', unread: 1 });
    cy.get('[data-cy=unread]').should('have.text', '1');
    emit({ type: 'state', state: { ...emptyState, unread_notifications: 0 } });
    cy.get('[data-cy=unread]').should('have.text', '0');
  });

  it('takes the count of the open-time /api/state snapshot when no state frame came first', () => {
    cy.intercept('GET', '/api/state', { body: { ...emptyState, unread_notifications: 7 } }).as(
      'state',
    );
    mountWith(2, <Count />);
    open();
    cy.wait('@state');
    cy.get('[data-cy=unread]').should('have.text', '7');
  });

  it('keeps a newer count frame over a late /api/state answer', () => {
    const held = Promise.withResolvers<void>();
    cy.intercept('GET', '/api/state', (req) =>
      held.promise.then(() => req.reply({ body: { ...emptyState, unread_notifications: 4 } })),
    ).as('state');
    mountWith(4, <Count />);
    open();
    emit(notification(9, 5));
    cy.get('[data-cy=unread]').should('have.text', '5');
    cy.then(() => held.resolve());
    cy.wait('@state');
    cy.get('[data-cy=unread]').should('have.text', '5');
  });

  it('counts the frames of a tab where no page reads the stream', () => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    mountWith(0, <Count />);
    open();
    emit(notification(1, 1));
    emit(notification(2, 2));
    cy.get('[data-cy=unread]').should('have.text', '2');
  });

  it('keeps each hook its own state: its own seed, then the same frames', () => {
    cy.intercept('GET', '/api/state', { statusCode: 500 }); // no snapshot to even the seeds out
    const seeded: StateSnapshot = { ...emptyState, jobs: [job(7, 10)] };
    mountWith(0, <Consumer key="a" name="a" initial={seeded} />, <Consumer key="b" name="b" />);
    open();
    emit({ type: 'job', job: job(8, 99) });
    cy.get('[data-cy=a-jobs]').should('have.text', '10,99');
    cy.get('[data-cy=b-jobs]').should('have.text', '99');
  });

  it("refreshes the page for a job that leaves one hook's set, not another's (R132)", () => {
    cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [job(7)] } }).as('state');
    mountWith(0, <Consumer key="a" name="a" jobId={7} />, <Consumer key="b" name="b" jobId={8} />);
    open();
    cy.wait('@state');
    // Job 8 is in nobody's snapshot: its hook takes that as its end, once. Job 7 is still running.
    cy.get('@refresh').should('have.been.calledOnce');
    emit({ type: 'job', job: { ...job(7), status: 'success' } });
    cy.get('@refresh').should('have.been.calledTwice');
  });

  it("starts a hook that mounts later from the stream's live state, connected", () => {
    cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [job(7, 10)] } }).as('state');
    mountWith(0, <LateConsumer key="l" />);
    open();
    seedState(job(7, 10));
    cy.wait('@state');
    emit({ type: 'job', job: job(7, 55) });
    cy.contains('button', 'Move to the dashboard').click();
    cy.get('[data-cy=late-connected]').should('have.text', 'connected');
    cy.get('[data-cy=late-jobs]').should('have.text', '55');
    // Still the one stream.
    streamsOpened(1);
  });

  describe('a hook that mounts later (R423, R478c)', () => {
    const move = () => cy.contains('button', 'Move to the dashboard').click();

    it('refreshes once for a job page whose job ended before it mounted', () => {
      cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [job(7, 10)] } }).as('state');
      mountWith(0, <LateConsumer key="l" jobId={7} />);
      open();
      seedState(job(7, 10));
      cy.wait('@state');
      emit({ type: 'job', job: { ...job(7, 10), status: 'success' } });
      move();
      cy.get('[data-cy=late-jobs]').should('have.text', '');
      cy.get('@refresh').should('have.been.calledOnce');
    });

    it('does not refresh a job page whose job is still live', () => {
      cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [job(7, 10)] } }).as('state');
      mountWith(0, <LateConsumer key="l" jobId={7} />);
      open();
      seedState(job(7, 10));
      cy.wait('@state');
      emit({ type: 'job', job: job(7, 55) });
      move();
      cy.get('[data-cy=late-jobs]').should('have.text', '55');
      cy.get('@refresh').should('not.have.been.called');
    });

    it('starts from its defaults while the stream is down, and follows the snapshot when it comes', () => {
      cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [job(7, 10)] } }).as('state');
      mountWith(0, <LateConsumer key="l" initial={{ ...emptyState, jobs: [job(7, 1)] }} />);
      move(); // the stream has not opened: the hub holds no state and is not connected
      cy.get('[data-cy=late-connected]').should('have.text', 'disconnected');
      cy.get('[data-cy=late-jobs]').should('have.text', '1');
      open();
      cy.wait('@state');
      cy.get('[data-cy=late-connected]').should('have.text', 'connected');
      cy.get('[data-cy=late-jobs]').should('have.text', '10');
    });

    it('starts from its defaults while the stream is open but the snapshot has not come, then follows it', () => {
      const held = Promise.withResolvers<void>();
      cy.intercept('GET', '/api/state', (req) =>
        held.promise.then(() => req.reply({ body: { ...emptyState, jobs: [job(7, 10)] } })),
      ).as('state');
      mountWith(0, <LateConsumer key="l" initial={{ ...emptyState, jobs: [job(7, 1)] }} />);
      open();
      move(); // connected, but neither a state frame nor the /api/state answer has arrived
      cy.get('[data-cy=late-connected]').should('have.text', 'connected');
      cy.get('[data-cy=late-jobs]').should('have.text', '1');
      cy.then(() => held.resolve());
      cy.wait('@state');
      cy.get('[data-cy=late-jobs]').should('have.text', '10');
    });
  });

  it('keeps the stream open while a hook comes and goes', () => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    function Toggle(): ReactElement {
      const [shown, setShown] = useState(true);
      return (
        <>
          <button onClick={() => setShown((s) => !s)}>Toggle</button>
          {shown && <Consumer name="t" />}
        </>
      );
    }
    mountWith(0, <Toggle key="t" />);
    open();
    cy.contains('button', 'Toggle').click();
    cy.get('[data-cy=t-connected]').should('not.exist');
    cy.then(() => {
      expect(FakeEventSource.instances).to.have.length(1);
      expect(FakeEventSource.latest().closed).to.equal(false);
    });
  });

  it("hands every frame, in order, to a subscriber (the toasts' hook)", () => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    mountWith(0, <Frames />);
    open();
    emit(notification(1, 1));
    emit('not json');
    emit({ type: 'notifications_read', unread: 0 });
    cy.get('[data-cy=frames]').should('have.text', 'notification,notifications_read');
  });

  it('reconnects after an error and fetches /api/state again, for every hook at once', () => {
    cy.intercept('GET', '/api/state', { body: emptyState }).as('state');
    const delays = fakeBackoff();
    mountWith(0, <Consumer key="a" name="a" />, <Consumer key="b" name="b" />);
    open();
    // Neither the open's fetch nor the error's session probe has a person behind it: both are marked automatic (D60).
    cy.wait('@state').its('request.headers').should('have.property', 'x-aim-automatic', '1');
    cy.get('@state.all').should('have.length', 1);
    cy.then(() => FakeEventSource.latest().fail());
    cy.get('[data-cy=a-connected]').should('have.text', 'disconnected');
    cy.get('[data-cy=b-connected]').should('have.text', 'disconnected');
    // The session probe waits a second after the error (the desktop shell's time to stop trusting the port, design 6.7): its timer is the first.
    backoffsArmed(delays, 1);
    cy.tick(1_000);
    // The probe is the second request; its answer is what arms the one backoff timer, and a tick before that would move a clock with nothing on it.
    cy.wait('@state').its('request.headers').should('have.property', 'x-aim-automatic', '1');
    backoffsArmed(delays, 2);
    cy.tick(1_000);
    streamsOpened(2).then(() => FakeEventSource.latest().open());
    cy.get('[data-cy=a-connected]').should('have.text', 'connected');
    cy.get('[data-cy=b-connected]').should('have.text', 'connected');
    // The error's session probe, the first open's fetch and the second's: three, not one per hook.
    cy.get('@state.all').should('have.length', 3);
  });

  it('hands a failed session to the hook that asked for it, and reconnects no more', () => {
    cy.intercept('GET', '/api/state', { statusCode: 401, body: { error: 'Not signed in' } }).as(
      'state',
    );
    cy.clock();
    function Asking(): ReactElement {
      useEvents(emptyState, { onUnauthorized: cy.stub().as('unauthorized') });
      return <span>asking</span>;
    }
    mountWith(0, <Asking />);
    open();
    cy.wait('@state');
    cy.then(() => FakeEventSource.latest().fail());
    cy.tick(1_000); // the session probe waits a second after the error (design 6.7)
    cy.wait('@state');
    cy.get('@unauthorized').should('have.been.calledOnce');
    cy.tick(30_000);
    streamsOpened(1);
  });

  it('tells a reconnect subscriber when the stream comes back after a drop, not on the first open (Task 127b)', () => {
    cy.intercept('GET', '/api/state', { body: emptyState }).as('state');
    const delays = fakeBackoff();
    mountWith(0, <Reconnects />);
    open();
    cy.wait('@state');
    cy.get('[data-cy=reconnects]').should('have.text', '0');
    cy.then(() => FakeEventSource.latest().fail());
    // The probe waits a second after the error (design 6.7), and its answer arms the backoff; a tick before either would move a clock with nothing on it.
    backoffsArmed(delays, 1);
    cy.tick(1_000);
    backoffsArmed(delays, 2);
    cy.tick(1_000);
    streamsOpened(2).then(() => FakeEventSource.latest().open());
    cy.get('[data-cy=reconnects]').should('have.text', '1');
    cy.then(() => FakeEventSource.latest().fail());
    backoffsArmed(delays, 3); // the open reset the backoff to 1 s: the next probe's wait is the same length
    cy.tick(1_000);
    backoffsArmed(delays, 4);
    cy.tick(1_000);
    streamsOpened(3).then(() => FakeEventSource.latest().open());
    cy.get('[data-cy=reconnects]').should('have.text', '2');
  });

  it('goes to /login when the session is gone and no hook handles it (item 21)', () => {
    cy.intercept('GET', '/api/state', { statusCode: 401, body: { error: 'Not signed in' } }).as('state');
    cy.stub(navigation, 'toLogin').as('toLogin');
    mountWith(0, <Count />, <Consumer key="a" name="a" />);
    open();
    cy.wait('@state');
    cy.then(() => FakeEventSource.latest().fail());
    cy.wait('@state');
    cy.get('@toLogin').should('have.been.calledOnce');
  });

  it('is zero and silent outside a provider; a hook there opens its own stream (R336, R337)', () => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    cy.mount(
      <WithRouter router={stubRouter()}>
        <Count />
        <Frames />
        <Consumer name="bare" />
      </WithRouter>,
    );
    cy.get('[data-cy=unread]').should('have.text', '0');
    open();
    cy.get('[data-cy=bare-connected]').should('have.text', 'connected');
    emit(notification(1, 3));
    cy.get('[data-cy=unread]').should('have.text', '0');
    cy.get('[data-cy=frames]').should('have.text', '');
  });

  it('closes its stream when the provider unmounts', () => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    function Shell(): ReactElement {
      const [shown, setShown] = useState(true);
      return (
        <WithRouter router={stubRouter()}>
          <button onClick={() => setShown(false)}>Sign out</button>
          {shown && (
            <EventsProvider initialUnread={0}>
              <Count />
            </EventsProvider>
          )}
        </WithRouter>
      );
    }
    cy.mount(<Shell />);
    open();
    cy.contains('button', 'Sign out').click();
    cy.then(() => expect(FakeEventSource.latest().closed).to.equal(true));
  });
  describe('the silence watchdog: three missed pings are a lost stream', () => {
    const SILENCE = 45_000;

    it('marks the stream lost after 45 s with no event, not before, and reconnects with the backoff', () => {
      cy.intercept('GET', '/api/state', { body: emptyState }).as('state');
      const delays = fakeBackoff();
      mountWith(0, <Consumer name="a" />);
      open();
      cy.wait('@state');
      cy.get('[data-cy=a-connected]').should('have.text', 'connected');
      cy.tick(SILENCE - 1);
      cy.get('[data-cy=a-connected]').should('have.text', 'connected');
      cy.tick(1);
      cy.get('[data-cy=a-connected]').should('have.text', 'disconnected');
      cy.then(() => expect(FakeEventSource.latest().closed, 'the silent stream is closed').to.equal(true));
      backoffsArmed(delays, 1); // the session probe's wait, as after an error (design 6.7)
      cy.tick(1_000);
      cy.wait('@state'); // the session probe
      backoffsArmed(delays, 2);
      cy.tick(1_000);
      streamsOpened(2).then(() => FakeEventSource.latest().open());
      cy.get('[data-cy=a-connected]').should('have.text', 'connected');
    });

    it('is reset by any event, a ping included, and counts from the last one', () => {
      cy.intercept('GET', '/api/state', { body: emptyState }).as('state');
      fakeBackoff();
      mountWith(0, <Consumer name="a" />);
      open();
      cy.wait('@state');
      cy.tick(40_000);
      emit({ type: 'ping' });
      cy.tick(40_000); // 80 s since the open, 40 s since the ping
      cy.get('[data-cy=a-connected]').should('have.text', 'connected');
      emit(notification(1, 1));
      cy.tick(40_000);
      emit('not json'); // a frame the hub skips still proves the stream is alive
      cy.tick(40_000);
      cy.get('[data-cy=a-connected]').should('have.text', 'connected');
      cy.tick(SILENCE - 40_000);
      cy.get('[data-cy=a-connected]').should('have.text', 'disconnected');
    });

    it('counts a stream that never opens as lost after 45 s', () => {
      cy.intercept('GET', '/api/state', { body: emptyState }).as('state');
      fakeBackoff();
      mountWith(0, <Consumer name="a" />);
      streamsOpened(1);
      cy.tick(SILENCE - 1);
      cy.then(() => expect(FakeEventSource.latest().closed).to.equal(false));
      cy.tick(1);
      cy.then(() => expect(FakeEventSource.latest().closed, 'the connection that never opened is dropped').to.equal(true));
      cy.tick(1_000); // the session probe waits a second (design 6.7)
      cy.wait('@state');
    });

    it('leaves no timer behind when the provider unmounts: nothing reconnects or changes after 45 s', () => {
      cy.intercept('GET', '/api/state', { body: emptyState }).as('state');
      fakeBackoff();
      function Toggle(): ReactElement {
        const [shown, setShown] = useState(true);
        return (
          <>
            <button onClick={() => setShown(false)}>Unmount</button>
            {shown && (
              <EventsProvider initialUnread={0}>
                <Consumer name="a" />
              </EventsProvider>
            )}
          </>
        );
      }
      cy.mount(
        <WithRouter router={stubRouter()}>
          <Toggle />
        </WithRouter>,
      );
      open();
      cy.wait('@state');
      cy.get('[data-cy=a-connected]').should('have.text', 'connected');
      cy.contains('button', 'Unmount').click();
      cy.get('[data-cy=a-connected]').should('not.exist');
      cy.then(() => expect(FakeEventSource.latest().closed, 'the unmount closes the stream').to.equal(true));
      // A watchdog still armed would run the error path when the clock passes it, and that starts with a session probe
      // (a fetch of /api/state, made synchronously), then, after the backoff, a second stream.
      cy.window({ log: false }).then((win) => {
        cy.spy(win, 'fetch').as('fetch');
      });
      cy.tick(SILENCE * 2);
      cy.get('@fetch').should('not.have.been.called');
      cy.tick(1_000);
      cy.then(() => expect(FakeEventSource.instances, 'no reconnect').to.have.length(1));
    });

    it('wakes nothing else: a ping is no frame for the listeners, no refetch, no unread change', () => {
      cy.intercept('GET', '/api/state', { body: { ...emptyState, unread_notifications: 2 } }).as('state');
      mountWith(2, <Frames />, <Count />, <Consumer name="a" />, <Reconnects />);
      open();
      cy.wait('@state');
      emit({ type: 'ping' });
      emit({ type: 'ping' });
      emit(notification(5, 3));
      cy.get('[data-cy=unread]').should('have.text', '3');
      cy.get('[data-cy=frames]').should('have.text', 'notification'); // the pings are not among them
      cy.get('[data-cy=reconnects]').should('have.text', '0');
      cy.get('@state.all').should('have.length', 1);
    });
  });
});
