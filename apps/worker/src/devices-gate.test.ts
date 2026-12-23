import { BusyError, CAMERA_BUSY_MESSAGE, CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo } from '@aim/core/plugins';
import { isHeld, openFailure, polledHold } from './devices-gate.ts';

const info = (extra: Partial<DeviceInfo>): DeviceInfo => ({ id: 'ptp-1', sourceKind: 'ptp', sourceInstance: 'ptp', ...extra });
const HOLDER = 'AIM cannot open the camera: darktable (pid 4321) is using it. Close that program and try again.';

describe('polledHold: what a polled camera that is held shows', () => {
  it('is the default busy text for a busy camera with no words of its own', () => {
    expect(polledHold(info({ busy: true }))).toBe(CAMERA_BUSY_MESSAGE);
  });

  it('is the camera\'s own words for a busy camera that has them', () => {
    expect(polledHold(info({ busy: true, problem: HOLDER }))).toBe(HOLDER);
  });

  it('is the unreachable text for an unreachable network camera, and nothing for a free one', () => {
    expect(polledHold(info({ unreachable: true }))).toBe(CAMERA_UNREACHABLE_MESSAGE);
    expect(polledHold(info({}))).toBeUndefined();
    expect(polledHold(info({ problem: HOLDER }))).toBeUndefined();
  });
});

describe('openFailure: why a card could not be opened', () => {
  it('is the default busy text for a BusyError with no message, and the message of one that has its own', () => {
    expect(openFailure(new BusyError())).toBe(CAMERA_BUSY_MESSAGE);
    expect(openFailure(new BusyError(HOLDER))).toBe(HOLDER);
  });

  it('is the message of any other failure', () => {
    expect(openFailure(new Error('no such device'))).toBe('no such device');
    expect(openFailure('plain text')).toBe('plain text');
  });
});

describe('isHeld: a failure that leaves the camera to be admitted again once it is free', () => {
  it('is a BusyError, and nothing else', () => {
    expect(isHeld(new BusyError(HOLDER))).toBe(true);
    expect(isHeld(new Error('no such device'))).toBe(false);
  });
});
