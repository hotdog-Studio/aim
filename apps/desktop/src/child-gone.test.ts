import { describe, expect, it } from 'vitest';
import { childGoneLine } from './child-gone.ts';

describe('the line the shell writes when one of Chromium\'s helper processes ends', () => {
  it('names the network service\'s crash with its type, its service, its reason and its exit code', () => {
    expect(childGoneLine({ type: 'Utility', serviceName: 'network.mojom.NetworkService', reason: 'crashed', exitCode: -1073741819 })).toBe(
      "aim: Chromium's Utility process (network.mojom.NetworkService) ended: crashed, exit code -1073741819",
    );
  });

  it('says nothing for a process that ended cleanly', () => {
    expect(childGoneLine({ type: 'Utility', serviceName: 'audio.mojom.AudioService', reason: 'clean-exit', exitCode: 0 })).toBeUndefined();
  });

  it('leaves out the parentheses for a process with no name', () => {
    expect(childGoneLine({ type: 'GPU', reason: 'oom', exitCode: 137 })).toBe("aim: Chromium's GPU process ended: oom, exit code 137");
  });

  it('uses the name when there is no service name', () => {
    expect(childGoneLine({ type: 'Utility', name: 'Video Capture', reason: 'killed', exitCode: 1 })).toBe("aim: Chromium's Utility process (Video Capture) ended: killed, exit code 1");
  });
});
