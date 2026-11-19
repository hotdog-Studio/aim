// scripts/lan-door.mjs, the pure decisions (Task 228a, design 6.7): which addresses the door listens on, which requests it refuses and why, which
// headers it passes on and how it frames them. The part that listens is tested against a real loopback stand-in in scripts/lan-door-live.test.mjs
// and scripts/lan-door-hostile.test.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_ADDRESSES, addressRange, selectAddresses } from './lan-door.mjs';

/** What `os.networkInterfaces()` gives for one address. */
const entry = (address, family = 'IPv4', internal = false) => ({ address, family, internal, mac: '00:00:00:00:00:00', netmask: '255.255.255.0', cidr: `${address}/24`, scopeid: 0 });

describe('addressRange: the ranges the door may listen in', () => {
  it('takes the edges of 10/8, 172.16/12, 192.168/16 and 100.64/10, and nothing beside them', () => {
    const inside = ['10.0.0.0', '10.255.255.255', '172.16.0.0', '172.31.255.255', '192.168.0.0', '192.168.255.255', '100.64.0.0', '100.127.255.255'];
    const outside = ['9.255.255.255', '11.0.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0', '100.63.255.255', '100.128.0.0', '8.8.8.8', '0.0.0.0', '127.0.0.1', '255.255.255.255', '169.254.1.1', '224.0.0.1'];
    for (const address of inside) assert.notEqual(addressRange(address, 4), undefined, address);
    for (const address of outside) assert.equal(addressRange(address, 4), undefined, address);
  });

  it('takes fd00::/8 only: not link-local, not fc00::/8, not global, not an IPv4-mapped form, not loopback', () => {
    for (const address of ['fd00::1', 'fd7a:115c:a1e0::1', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'FD12:3456::1']) assert.notEqual(addressRange(address, 6), undefined, address);
    for (const address of ['fe80::1', 'fe80::abcd:1', 'fc00::1', 'fcff::1', '2001:db8::1', '2a00:1450::1', '::1', '::', '::ffff:192.168.0.3', '::ffff:c0a8:3', '64:ff9b::192.168.0.3', 'ff02::1']) {
      assert.equal(addressRange(address, 6), undefined, address);
    }
  });

  it('is not fooled by the wrong family, a zone, a prefix length, spaces, a leading zero or text that is no address', () => {
    const cases = [
      ['192.168.0.3', 6], ['fd00::1', 4], ['192.168.0.3%eth0', 4], ['fd00::1%eth0', 6], ['192.168.0.3/24', 4], [' 192.168.0.3', 4], ['192.168.0.3 ', 4], ['192.168.00.3', 4],
      ['192.168.0', 4], ['192.168.0.3.4', 4], ['192.168.0.256', 4], ['fd00::1::2', 6], ['fd00:::1', 6], ['fdzz::1', 6], ['fd00:0:0:0:0:0:0:0:1', 6], ['', 4], ['', 6], ['10.0.0.1', 5], ['10.0.0.1', undefined],
    ];
    for (const [address, family] of cases) assert.equal(addressRange(address, family), undefined, `${address} as ${family}`);
    assert.equal(addressRange(undefined, 4), undefined);
    assert.equal(addressRange(null, 6), undefined);
    assert.equal(addressRange(1234, 4), undefined);
  });

  it('reads the family as a number or as the text Node gives', () => {
    assert.notEqual(addressRange('192.168.0.3', 'IPv4'), undefined);
    assert.notEqual(addressRange('fd00::1', 'IPv6'), undefined);
    assert.equal(addressRange('192.168.0.3', 'IPv6'), undefined);
  });
});

describe('selectAddresses: the decision over what os.networkInterfaces() returns', () => {
  it("this PC's list: Ethernet, a Tailscale CGNAT address and its ULA, the WSL switch; loopback and every link-local address are left out", () => {
    const interfaces = {
      Tailscale: [entry('fe80::1c2b:3d4e:5f60:7182', 'IPv6'), entry('fd7a:115c:a1e0::1234:5678', 'IPv6'), entry('100.64.1.2')],
      Ethernet: [entry('fe80::aaaa:bbbb:cccc:dddd', 'IPv6'), entry('192.168.0.3'), entry('169.254.12.34')],
      'Loopback Pseudo-Interface 1': [entry('::1', 'IPv6', true), entry('127.0.0.1', 'IPv4', true)],
      'vEthernet (WSL (Hyper-V firewall))': [entry('fe80::1111:2222:3333:4444', 'IPv6'), entry('172.26.240.1')],
    };
    const { chosen, overflow } = selectAddresses(interfaces);
    assert.deepEqual(chosen, [
      { address: '100.64.1.2', family: 4, interface: 'Tailscale' },
      { address: '172.26.240.1', family: 4, interface: 'vEthernet (WSL (Hyper-V firewall))' },
      { address: '192.168.0.3', family: 4, interface: 'Ethernet' },
      { address: 'fd7a:115c:a1e0::1234:5678', family: 6, interface: 'Tailscale' },
    ]);
    assert.deepEqual(overflow, []);
  });

  it('an empty list, a missing one and an interface with nothing in it choose nothing', () => {
    for (const interfaces of [{}, undefined, null, { eth0: [] }, { eth0: undefined }, { eth0: null }, { eth0: [null, 7, 'x', {}] }]) {
      assert.deepEqual(selectAddresses(interfaces), { chosen: [], overflow: [] });
    }
  });

  it('never takes an entry flagged internal, whatever its address says', () => {
    assert.deepEqual(selectAddresses({ lo: [entry('192.168.0.3', 'IPv4', true)] }).chosen, []);
  });

  it('is the same list in the same order whatever order the interfaces come in, and one address on two interfaces is one entry', () => {
    const a = { b: [entry('192.168.0.9'), entry('10.0.0.1')], a: [entry('192.168.0.9'), entry('fd00::2', 'IPv6'), entry('fd00::1', 'IPv6')] };
    const b = { a: [entry('fd00::1', 'IPv6'), entry('fd00::2', 'IPv6'), entry('192.168.0.9')], b: [entry('10.0.0.1'), entry('192.168.0.9')] };
    assert.deepEqual(selectAddresses(a), selectAddresses(b));
    assert.deepEqual(
      selectAddresses(a).chosen.map((c) => [c.address, c.interface]),
      [['10.0.0.1', 'b'], ['192.168.0.9', 'a'], ['fd00::1', 'a'], ['fd00::2', 'a']],
    );
  });

  it('numbers an address, not its text: 10.0.0.9 comes before 10.0.0.10', () => {
    assert.deepEqual(
      selectAddresses({ e: [entry('10.0.0.10'), entry('10.0.0.9'), entry('100.64.0.1')] }).chosen.map((c) => c.address),
      ['10.0.0.9', '10.0.0.10', '100.64.0.1'],
    );
  });

  it(`takes at most ${MAX_ADDRESSES}: the first ones in that order, the rest come back as the overflow`, () => {
    const many = Array.from({ length: 20 }, (_, i) => entry(`10.0.0.${i + 1}`));
    const { chosen, overflow } = selectAddresses({ eth0: many });
    assert.equal(MAX_ADDRESSES, 16);
    assert.deepEqual(
      chosen.map((c) => c.address),
      many.slice(0, 16).map((e) => e.address),
    );
    assert.deepEqual(
      overflow.map((c) => c.address),
      many.slice(16).map((e) => e.address),
    );
    assert.equal(selectAddresses({ eth0: many }, { max: 2 }).chosen.length, 2);
  });
});

describe('addressRange names the range it found (the labels the shell and its tests read)', () => {
  it('gives the five names, each for its own range', () => {
    assert.equal(addressRange('10.1.2.3', 4), '10.0.0.0/8');
    assert.equal(addressRange('172.20.0.1', 4), '172.16.0.0/12');
    assert.equal(addressRange('192.168.0.3', 4), '192.168.0.0/16');
    assert.equal(addressRange('100.64.1.2', 4), '100.64.0.0/10');
    assert.equal(addressRange('fd7a:115c:a1e0::1', 6), 'fd00::/8');
  });
});
