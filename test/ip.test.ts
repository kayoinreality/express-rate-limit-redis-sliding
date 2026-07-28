import { describe, expect, it } from 'vitest';

import { ipKeyGenerator } from '../src/index.js';

describe('ipKeyGenerator', () => {
  it('passes IPv4 through untouched', () => {
    expect(ipKeyGenerator('203.0.113.7')).toBe('203.0.113.7');
  });

  it('unwraps IPv4-mapped IPv6, which is what Node reports on dual-stack sockets', () => {
    expect(ipKeyGenerator('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipKeyGenerator('::ffff:0:203.0.113.7')).toBe('203.0.113.7');
  });

  it('masks IPv6 to a /56 so a client cannot walk its own prefix', () => {
    expect(ipKeyGenerator('2001:db8:1234:5678:9abc:def0:1234:5678')).toBe('2001:db8:1234:5600::/56');
    // Every address inside the subnet collapses onto one key.
    expect(ipKeyGenerator('2001:db8:1234:56ff:ffff:ffff:ffff:ffff')).toBe(
      '2001:db8:1234:5600::/56',
    );
    // The neighbouring subnet stays separate.
    expect(ipKeyGenerator('2001:db8:1234:5700::1')).toBe('2001:db8:1234:5700::/56');
  });

  it('honours a custom subnet width', () => {
    expect(ipKeyGenerator('2001:db8:1234:5678::1', { ipv6Subnet: 64 })).toBe(
      '2001:db8:1234:5678::/64',
    );
    expect(ipKeyGenerator('2001:db8:1234:5678::1', { ipv6Subnet: 32 })).toBe('2001:db8::/32');
    expect(ipKeyGenerator('2001:db8:1234:5678::1', { ipv6Subnet: 128 })).toBe(
      '2001:db8:1234:5678::1/128',
    );
  });

  it('expands the compressed and full forms alike', () => {
    expect(ipKeyGenerator('::1')).toBe('::/56');
    expect(ipKeyGenerator('fe80::1%eth0')).toBe('fe80::/56');
    expect(ipKeyGenerator('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::/56');
  });

  it('falls back to a stable string for missing or unparseable input', () => {
    expect(ipKeyGenerator(undefined)).toBe('unknown');
    expect(ipKeyGenerator(null)).toBe('unknown');
    expect(ipKeyGenerator('  ')).toBe('unknown');
    expect(ipKeyGenerator('not:an:address:at:all:!!')).toBe('not:an:address:at:all:!!');
  });

  it('refuses an out-of-range subnet', () => {
    expect(() => ipKeyGenerator('::1', { ipv6Subnet: 0 })).toThrow(RangeError);
    expect(() => ipKeyGenerator('::1', { ipv6Subnet: 129 })).toThrow(RangeError);
  });
});
