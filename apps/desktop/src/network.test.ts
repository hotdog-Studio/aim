import { afterEach, describe, expect, it, vi } from 'vitest';
import { authDisabled } from '../../web/src/server/env.ts';
import {
  DOOR_WAIT_MS,
  KEEP_OFF_REFUSAL_MS,
  OtherDevicesError,
  askAllowOtherDevices,
  createOtherDevices,
  describeState,
  isHostName,
  loginIsOff,
} from './network.ts';
import type { DoorView, LanCommand, OtherDevicesDeps, StateInput } from './network.ts';
import type { QuestionOptions } from './quit-question.ts';
import type { DoorMember, FailedMember, StatusLine } from './status-lines.ts';
import {
  OTHER_DEVICES_ASKING,
  OTHER_DEVICES_DECLINED,
  OTHER_DEVICES_FAILED,
  OTHER_DEVICES_QUESTION_DETAIL,
  OTHER_DEVICES_QUESTION_MESSAGE,
  PROBLEM_DOOR_DOWN,
  PROBLEM_LOGIN_OFF,
  PROBLEM_NOT_LISTENING,
  PROBLEM_NOT_RUNNING,
  PROBLEM_NO_ADDRESS,
  PROBLEM_REFUSED,
  warningAnotherProgram,
} from './texts.ts';

const PORT = 8000;

describe('loginIsOff: the web\'s own test', () => {
  afterEach(() => vi.unstubAllEnvs());

  const table: Array<[string, Record<string, string | undefined>, boolean]> = [
    ['nothing set (the first-run setup is open, so a login exists)', {}, false],
    ['AIM_AUTH=off', { AIM_AUTH: 'off' }, true],
    ['AIM_AUTH=OFF (the web compares exactly)', { AIM_AUTH: 'OFF' }, false],
    ['AIM_AUTH=on', { AIM_AUTH: 'on' }, false],
    ['AIM_AUTH empty', { AIM_AUTH: '' }, false],
    ['AIM_USERNAME empty', { AIM_USERNAME: '' }, true],
    ['AIM_USERNAME a name', { AIM_USERNAME: 'anna' }, false],
    ['AIM_USERNAME blank (spaces are not empty)', { AIM_USERNAME: ' ' }, false],
    ['a name and AIM_AUTH=off', { AIM_USERNAME: 'anna', AIM_AUTH: 'off' }, true],
    ['an empty name and AIM_AUTH=on', { AIM_USERNAME: '', AIM_AUTH: 'on' }, true],
  ];

  it.each(table)('is the same as the web\'s `authDisabled` for %s', (_name, given, off) => {
    for (const key of ['AIM_AUTH', 'AIM_USERNAME']) vi.stubEnv(key, given[key]);
    expect(authDisabled()).toBe(off);
    expect(loginIsOff({ ...given })).toBe(off);
  });
});

describe('isHostName', () => {
  it.each(['anna-pc', 'ANNA', 'host.local', 'a', 'a1.b2.c3', 'x'.repeat(63)])('accepts %s', (name) => {
    expect(isHostName(name)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['a space', 'my pc'],
    ['a slash', 'a/b'],
    ['an at sign', 'user@host'],
    ['a colon', 'host:80'],
    ['an accent', 'José'],
    ['a leading hyphen', '-pc'],
    ['a trailing hyphen', 'pc-'],
    ['an empty label', 'a..b'],
    ['a leading dot', '.pc'],
    ['an underscore', 'my_pc'],
    ['a label of 64', 'x'.repeat(64)],
    ['a name of 254', `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`],
    ['markup', '<b>pc</b>'],
    ['a bracket', '[::1]'],
  ])('refuses %s', (_name, name) => {
    expect(isHostName(name)).toBe(false);
  });
});

const member = (address: string, name = 'Ethernet', family: 4 | 6 = 4) => ({ address, family, interface: name });
const failedMember = (address: string, code: string, family: 4 | 6 = 4) => ({ ...member(address, 'Tailscale', family), code });

function input(extra: Partial<StateInput> = {}): StateInput {
  return { on: true, running: true, loginOff: false, door: { kind: 'unknown' }, timedOut: false, port: PORT, hostName: 'anna-pc', ...extra };
}
const doorOn = (held: DoorMember[], failed: FailedMember[] = []): DoorView => ({ kind: 'on', held, failed });

describe('describeState: what the page is told (design 6.7)', () => {
  it('says AIM is not running when it is not, whatever the switch and the door', () => {
    expect(describeState(input({ running: false }))).toEqual({ on: true, port: null, addresses: [], nameUrl: null, warnings: [], problem: PROBLEM_NOT_RUNNING });
    expect(describeState(input({ port: undefined }))).toMatchObject({ port: null, problem: PROBLEM_NOT_RUNNING });
    expect(describeState(input({ running: false, door: doorOn([member('10.0.0.2')]) })).addresses).toEqual([]);
  });

  it('is plainly off while the switch is off: no problem, no address, even if the door was heard from', () => {
    expect(describeState(input({ on: false, door: doorOn([member('10.0.0.2')]) }))).toEqual({ on: false, port: null, addresses: [], nameUrl: null, warnings: [], problem: null });
  });

  it('says why the switch does nothing while the login is off, in place of the door\'s addresses', () => {
    expect(describeState(input({ loginOff: true, door: doorOn([member('10.0.0.2')]) }))).toEqual({ on: true, port: null, addresses: [], nameUrl: null, warnings: [], problem: PROBLEM_LOGIN_OFF });
  });

  it('shows nothing, and no problem, while the supervisor has said nothing yet; after the wait it says AIM did not start listening', () => {
    expect(describeState(input())).toEqual({ on: true, port: PORT, addresses: [], nameUrl: null, warnings: [], problem: null });
    expect(describeState(input({ door: { kind: 'off' } })).problem).toBeNull();
    expect(describeState(input({ timedOut: true })).problem).toBe(PROBLEM_NOT_LISTENING);
  });

  it('gives the refusal the login-off sentence for that reason, and the general sentence for every other, known or not', () => {
    expect(describeState(input({ door: { kind: 'refused', reason: 'login-off' } })).problem).toBe(PROBLEM_LOGIN_OFF);
    for (const reason of ['not-loopback', 'bad-port', 'unavailable', 'a reason a later release adds', '<b>x</b>', '']) {
      expect(describeState(input({ door: { kind: 'refused', reason } })).problem, reason).toBe(PROBLEM_REFUSED);
    }
  });

  it('says the door is being started again while it is down, with no address', () => {
    expect(describeState(input({ door: { kind: 'down' } }))).toEqual({ on: true, port: PORT, addresses: [], nameUrl: null, warnings: [], problem: PROBLEM_DOOR_DOWN });
  });

  it('lists what the door holds as http://<address>:<port>, an IPv6 address in square brackets, with the interface beside it', () => {
    const state = describeState(input({ door: doorOn([member('192.168.0.3', 'Ethernet'), member('fd7a:115c:a1e0::1', 'Tailscale', 6)]) }));
    expect(state.addresses).toEqual([
      { url: 'http://192.168.0.3:8000', interface: 'Ethernet' },
      { url: 'http://[fd7a:115c:a1e0::1]:8000', interface: 'Tailscale' },
    ]);
    expect(state.port).toBe(PORT);
    expect(state.problem).toBeNull();
    expect(state.warnings).toEqual([]);
  });

  it('gives the computer\'s name only while the door holds an address and none failed', () => {
    const held = [member('192.168.0.3')];
    expect(describeState(input({ door: doorOn(held) })).nameUrl).toBe('http://anna-pc:8000');
    expect(describeState(input({ door: doorOn(held, [failedMember('10.0.0.9', 'EADDRNOTAVAIL')]) })).nameUrl).toBeNull();
    expect(describeState(input({ door: doorOn(held, [failedMember('10.0.0.9', 'LIMIT')]) })).nameUrl).toBeNull();
    expect(describeState(input({ door: doorOn([]) })).nameUrl).toBeNull();
  });

  it('gives no name that a person could not type after http://', () => {
    const held = [member('192.168.0.3')];
    for (const hostName of ['my pc', 'a/b', 'user@evil', '', '<b>', 'José']) expect(describeState(input({ door: doorOn(held), hostName })).nameUrl, hostName).toBeNull();
  });

  it('warns, with one fixed sentence each, for an address another program answers at, and for no other failure', () => {
    const state = describeState(
      input({
        door: doorOn(
          [member('192.168.0.3')],
          [failedMember('10.0.0.9', 'EADDRINUSE'), failedMember('fd00::9', 'EACCES', 6), failedMember('10.0.0.10', 'EADDRNOTAVAIL'), failedMember('10.0.0.11', 'LIMIT'), failedMember('10.0.0.12', 'ERROR')],
        ),
      }),
    );
    expect(state.warnings).toEqual([warningAnotherProgram('http://10.0.0.9:8000'), warningAnotherProgram('http://[fd00::9]:8000')]);
    expect(state.warnings[0]).toBe('Another program is answering at http://10.0.0.9:8000. Do not sign in there.');
  });

  it('says there is no address to reach when the door holds none', () => {
    expect(describeState(input({ door: doorOn([]) }))).toMatchObject({ addresses: [], problem: PROBLEM_NO_ADDRESS });
  });

  it('leaves out a member whose address is not an address of its family, even if one reached it', () => {
    const state = describeState(input({ door: doorOn([member('evil.example'), member('fe80::1%1', 'x', 6), member('10.0.0.2')], [failedMember('evil', 'EADDRINUSE')]) }));
    expect(state.addresses.map((a) => a.url)).toEqual(['http://10.0.0.2:8000']);
    expect(state.warnings).toEqual([]);
  });
});

describe('askAllowOtherDevices (the native question)', () => {
  function dialog(response: number) {
    const seen: QuestionOptions[] = [];
    return { seen, dialog: { showMessageBox: vi.fn((options: QuestionOptions) => (seen.push(options), Promise.resolve({ response }))) } };
  }

  it('asks in the shell\'s fixed words with Keep off as the default and as the button Escape gives', async () => {
    const { seen, dialog: made } = dialog(1);
    await askAllowOtherDevices(made);
    expect(seen).toEqual([
      {
        type: 'question',
        title: 'AIM',
        message: 'Let other devices open AIM?',
        detail:
          "Anyone on your network can then reach AIM's sign-in page at this computer's address. They need the browser sign-in's name and password. The connection is not encrypted: use it only on a network you trust.",
        buttons: ['Allow', 'Keep off'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      },
    ]);
    expect(OTHER_DEVICES_QUESTION_MESSAGE).toBe('Let other devices open AIM?');
    expect(OTHER_DEVICES_QUESTION_DETAIL).toContain('The connection is not encrypted');
  });

  it('is true only for Allow: Keep off, Escape (which gives Keep off\'s index) and any other answer are false', async () => {
    expect(await askAllowOtherDevices(dialog(0).dialog)).toBe(true);
    for (const response of [1, 2, -1, 99]) expect(await askAllowOtherDevices(dialog(response).dialog), String(response)).toBe(false);
  });

  it('rejects when the dialog cannot be shown', async () => {
    await expect(askAllowOtherDevices({ showMessageBox: () => Promise.reject(new Error('no window')) })).rejects.toThrow('no window');
  });
});

/** The switch over fakes: a run state, a settings file, the supervisor's input, the question and a clock the test moves. */
function harness(options: { remembered?: boolean; env?: NodeJS.ProcessEnv; running?: boolean } = {}) {
  let running = options.running ?? true;
  let file = options.remembered ?? false;
  let clock = 1_000_000;
  let remembering: Error | undefined;
  const sent: LanCommand[] = [];
  const questions: Array<PromiseWithResolvers<boolean>> = [];
  const asked = vi.fn();
  const sleeps: Array<{ ms: number; resolve: () => void; signal: AbortSignal }> = [];
  const log = vi.fn();
  const written: boolean[] = [];
  const deps: OtherDevicesDeps = {
    running: () => running,
    port: () => PORT,
    env: () => options.env ?? { AIM_USERNAME: undefined },
    hostName: () => 'anna-pc',
    remembered: () => file,
    remember: (on) => {
      if (remembering !== undefined) return Promise.reject(remembering);
      written.push(on);
      file = on;
      return Promise.resolve();
    },
    lan: (command) => sent.push(command),
    ask: () => {
      asked();
      const question = Promise.withResolvers<boolean>();
      questions.push(question);
      return question.promise;
    },
    now: () => clock,
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        sleeps.push({ ms, resolve, signal });
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    log,
  };
  const devices = createOtherDevices(deps);
  const door = (line: StatusLine): void => devices.status(line);
  const on = (...held: Array<ReturnType<typeof member>>): StatusLine => ({ type: 'door', state: 'on', port: PORT, held, failed: [] });
  return {
    devices,
    sent,
    written,
    asked,
    log,
    door,
    on,
    sleeps,
    file: () => file,
    answer: (allowed: boolean) => questions.shift()?.resolve(allowed),
    failQuestion: (error: Error) => questions.shift()?.reject(error),
    setRunning: (value: boolean) => (running = value),
    advance: (ms: number) => (clock += ms),
    breakWrites: (error: Error | undefined) => (remembering = error),
  };
}

const flush = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('turning it on', () => {
  it('asks first, stores the switch and sends `lan on` only on Allow, then answers when the door has spoken', async () => {
    const h = harness();
    const call = h.devices.set(true);
    await flush();
    expect(h.asked).toHaveBeenCalledTimes(1);
    expect(h.sent).toEqual([]);
    expect(h.written).toEqual([]);
    h.answer(true);
    await flush();
    expect(h.written).toEqual([true]);
    expect(h.sent).toEqual(['on']);
    h.door(h.on(member('192.168.0.3')));
    const state = await call;
    expect(state).toMatchObject({ on: true, port: PORT, addresses: [{ url: 'http://192.168.0.3:8000', interface: 'Ethernet' }], nameUrl: 'http://anna-pc:8000', problem: null });
  });

  it.each([
    ['a door that is refused', { type: 'door', state: 'refused', reason: 'not-loopback' } as StatusLine, PROBLEM_REFUSED],
    ['a door that is down', { type: 'door', state: 'down' } as StatusLine, PROBLEM_DOOR_DOWN],
  ])('answers at once for %s, with the switch still on', async (_name, line, problem) => {
    const h = harness();
    const call = h.devices.set(true);
    await flush();
    h.answer(true);
    await flush();
    h.door(line);
    await expect(call).resolves.toMatchObject({ on: true, problem });
  });

  it('does not take an `off` line for an answer', async () => {
    const h = harness();
    const call = h.devices.set(true);
    await flush();
    h.answer(true);
    await flush();
    h.door({ type: 'door', state: 'off' });
    h.door(h.on(member('10.0.0.2')));
    await expect(call).resolves.toMatchObject({ addresses: [{ url: 'http://10.0.0.2:8000', interface: 'Ethernet' }] });
  });

  it('answers after ten seconds when the supervisor says nothing: AIM could not start listening, and the switch stays on so a later status still shows addresses', async () => {
    const h = harness();
    const call = h.devices.set(true);
    await flush();
    h.answer(true);
    await flush();
    expect(h.sleeps.at(-1)?.ms).toBe(DOOR_WAIT_MS);
    h.sleeps.at(-1)?.resolve();
    const state = await call;
    expect(state).toMatchObject({ on: true, problem: PROBLEM_NOT_LISTENING });
    expect(h.devices.state().on).toBe(true);
    h.door(h.on(member('10.0.0.2')));
    expect(h.devices.state()).toMatchObject({ problem: null, addresses: [{ url: 'http://10.0.0.2:8000', interface: 'Ethernet' }] });
  });

  it('cuts the ten seconds\' timer when the door spoke first, so none is left behind', async () => {
    const h = harness();
    const call = h.devices.set(true);
    await flush();
    h.answer(true);
    await flush();
    const timer = h.sleeps.at(-1);
    h.door(h.on());
    await call;
    expect(timer?.signal.aborted).toBe(true);
  });

  it('keeps off on Keep off or Escape: nothing is stored or sent, and the state is off', async () => {
    const h = harness();
    const call = h.devices.set(true);
    await flush();
    h.answer(false);
    await expect(call).resolves.toMatchObject({ on: false, problem: null });
    expect(h.written).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it('refuses a second ask while one is open, with a fixed sentence, and asks nothing more', async () => {
    const h = harness();
    const first = h.devices.set(true);
    const second = h.devices.set(true);
    await expect(second).rejects.toThrow(OTHER_DEVICES_ASKING);
    await expect(second).rejects.toBeInstanceOf(OtherDevicesError);
    expect(h.asked).toHaveBeenCalledTimes(1);
    await flush();
    h.answer(false);
    await first;
  });

  it('refuses every ask for 60 seconds after a Keep off, by the shell\'s clock, then asks again', async () => {
    const h = harness();
    const first = h.devices.set(true);
    await flush();
    h.answer(false);
    await first;
    h.advance(KEEP_OFF_REFUSAL_MS - 1);
    await expect(h.devices.set(true)).rejects.toThrow(OTHER_DEVICES_DECLINED);
    expect(h.asked).toHaveBeenCalledTimes(1);
    h.advance(1);
    const again = h.devices.set(true);
    await flush();
    expect(h.asked).toHaveBeenCalledTimes(2);
    h.answer(false);
    await again;
  });

  it('counts a question that cannot be shown as Keep off, logged, with no minute of refusal', async () => {
    const h = harness();
    const call = h.devices.set(true);
    await flush();
    h.failQuestion(new Error('no window to ask on'));
    await expect(call).resolves.toMatchObject({ on: false });
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.written).toEqual([]);
    expect(h.sent).toEqual([]);
    const next = h.devices.set(true);
    await flush();
    expect(h.asked).toHaveBeenCalledTimes(2);
    h.answer(false);
    await next;
  });

  it('refuses at once, and asks nothing, while the login is off by the web\'s own test', async () => {
    for (const env of [{ AIM_AUTH: 'off' }, { AIM_USERNAME: '' }]) {
      const h = harness({ env });
      await expect(h.devices.set(true)).rejects.toThrow(PROBLEM_LOGIN_OFF);
      expect(h.asked).not.toHaveBeenCalled();
      expect(h.sent).toEqual([]);
    }
  });

  it('refuses while AIM is not running, for on and for off', async () => {
    const h = harness({ running: false });
    await expect(h.devices.set(true)).rejects.toThrow(PROBLEM_NOT_RUNNING);
    await expect(h.devices.set(false)).rejects.toThrow(PROBLEM_NOT_RUNNING);
    expect(h.asked).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });

  it('does not open the door when AIM ended while the question was open, and does not store the switch', async () => {
    const h = harness();
    const call = h.devices.set(true);
    await flush();
    h.setRunning(false);
    h.answer(true);
    await expect(call).rejects.toThrow(PROBLEM_NOT_RUNNING);
    expect(h.sent).toEqual([]);
    expect(h.written).toEqual([]);
  });

  it('sends nothing when the switch cannot be stored: the call fails with the general sentence and the switch stays off', async () => {
    const h = harness();
    h.breakWrites(new Error('disk full'));
    const call = h.devices.set(true);
    await flush();
    h.answer(true);
    await expect(call).rejects.toThrow(OTHER_DEVICES_FAILED);
    expect(h.sent).toEqual([]);
    expect(h.devices.state().on).toBe(false);
    expect(h.log).toHaveBeenCalledTimes(1);
  });

  it('answers a second call to turn it on, when it is on already, with the state and no question', async () => {
    const h = harness({ remembered: true });
    await expect(h.devices.set(true)).resolves.toMatchObject({ on: true });
    expect(h.asked).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });
});

describe('turning it off', () => {
  it('asks nothing: sends `lan off`, stores the switch, and the state is off at once', async () => {
    const h = harness({ remembered: true });
    h.door(h.on(member('10.0.0.2')));
    const state = await h.devices.set(false);
    expect(state).toEqual({ on: false, port: null, addresses: [], nameUrl: null, warnings: [], problem: null });
    expect(h.sent).toEqual(['off']);
    expect(h.written).toEqual([false]);
    expect(h.asked).not.toHaveBeenCalled();
  });

  it('closes the door even when the switch cannot be stored, and tells the page it could not', async () => {
    const h = harness({ remembered: true });
    h.breakWrites(new Error('disk full'));
    await expect(h.devices.set(false)).rejects.toThrow(OTHER_DEVICES_FAILED);
    expect(h.sent).toEqual(['off']);
    expect(h.devices.state().on).toBe(false);
  });

  it('ends a wait for the door that a call to turn it on began, and a late `on` line shows nothing while it is off', async () => {
    const h = harness();
    const turningOn = h.devices.set(true);
    await flush();
    h.answer(true);
    await flush();
    await h.devices.set(false);
    await expect(turningOn).resolves.toMatchObject({ on: false });
    h.door(h.on(member('10.0.0.2')));
    expect(h.devices.state().addresses).toEqual([]);
  });
});

describe('at the start of AIM', () => {
  it('sends `lan on`, with no question, for a remembered switch', () => {
    const h = harness({ remembered: true });
    h.devices.started();
    expect(h.sent).toEqual(['on']);
    expect(h.asked).not.toHaveBeenCalled();
  });

  it('sends nothing for a switch that is off', () => {
    const h = harness({ remembered: false });
    h.devices.started();
    expect(h.sent).toEqual([]);
  });

  it('sends nothing, and the state says why, when the login is off now', () => {
    const h = harness({ remembered: true, env: { AIM_AUTH: 'off' } });
    h.devices.started();
    expect(h.sent).toEqual([]);
    expect(h.devices.state()).toMatchObject({ on: true, problem: PROBLEM_LOGIN_OFF });
  });

  it('sends nothing before AIM is running', () => {
    const h = harness({ remembered: true, running: false });
    h.devices.started();
    expect(h.sent).toEqual([]);
  });

  it('shows what the door says, and after ten seconds of silence says AIM could not start listening', async () => {
    const h = harness({ remembered: true });
    h.devices.started();
    expect(h.devices.state().problem).toBeNull();
    h.sleeps.at(-1)?.resolve();
    await flush();
    expect(h.devices.state().problem).toBe(PROBLEM_NOT_LISTENING);
    h.door(h.on(member('10.0.0.2'), member('fd00::2', 'Wi-Fi', 6)));
    expect(h.devices.state()).toMatchObject({ problem: null, addresses: [{ url: 'http://10.0.0.2:8000', interface: 'Ethernet' }, { url: 'http://[fd00::2]:8000', interface: 'Wi-Fi' }] });
  });
});

describe('what the door says, and what is forgotten', () => {
  it('forgets the door when AIM leaves running: nothing is shown and an old timer is cut', async () => {
    const h = harness({ remembered: true });
    h.devices.started();
    const timer = h.sleeps.at(-1);
    h.door(h.on(member('10.0.0.2')));
    expect(h.devices.state().addresses).toHaveLength(1);
    h.setRunning(false);
    h.devices.forget();
    expect(timer?.signal.aborted).toBe(true);
    h.setRunning(true);
    expect(h.devices.state()).toMatchObject({ addresses: [], problem: null });
  });

  it('takes no line about the door while AIM is not running, and no line of another type', () => {
    const h = harness({ remembered: true });
    h.setRunning(false);
    h.door(h.on(member('10.0.0.2')));
    h.setRunning(true);
    expect(h.devices.state().addresses).toEqual([]);
    h.devices.status({ type: 'stopping' });
    h.devices.status({ type: 'web', state: 'ended' });
    expect(h.devices.state().addresses).toEqual([]);
  });

  it('follows each change the door reports: more addresses, a failure, down, and on again', () => {
    const h = harness({ remembered: true });
    h.door(h.on(member('10.0.0.2')));
    expect(h.devices.state().addresses).toHaveLength(1);
    h.door({ type: 'door', state: 'on', port: PORT, held: [member('10.0.0.2'), member('10.0.0.3', 'Wi-Fi')], failed: [failedMember('10.0.0.4', 'EADDRINUSE')] });
    expect(h.devices.state()).toMatchObject({ nameUrl: null, warnings: [warningAnotherProgram('http://10.0.0.4:8000')] });
    expect(h.devices.state().addresses).toHaveLength(2);
    h.door({ type: 'door', state: 'down' });
    expect(h.devices.state()).toMatchObject({ addresses: [], problem: PROBLEM_DOOR_DOWN });
    h.door(h.on(member('10.0.0.2')));
    expect(h.devices.state()).toMatchObject({ addresses: [{ url: 'http://10.0.0.2:8000', interface: 'Ethernet' }], problem: null });
  });
});
