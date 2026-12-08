import { describe, expect, it } from 'vitest';
import { clientIpOf, limitKey, readClientIpHeader } from './clientIp';

describe('readClientIpHeader', () => {
  it('is off when unset or empty, and lowercases a header name', () => {
    expect(readClientIpHeader({})).toBeNull();
    expect(readClientIpHeader({ CLIENT_IP_HEADER: ' ' })).toBeNull();
    expect(readClientIpHeader({ CLIENT_IP_HEADER: 'Fly-Client-IP' })).toBe('fly-client-ip');
  });

  it('stops the server on something that is not a header name', () => {
    expect(() => readClientIpHeader({ CLIENT_IP_HEADER: 'x: y' })).toThrow();
  });
});

describe('clientIpOf', () => {
  it("uses the socket's address when no header is trusted, even if a client sends one", () => {
    expect(clientIpOf(null, { 'fly-client-ip': '9.9.9.9' }, '10.0.0.1')).toBe('10.0.0.1');
  });

  it('uses the trusted header, its first value, when it is set', () => {
    expect(clientIpOf('fly-client-ip', { 'fly-client-ip': '1.2.3.4' }, '10.0.0.1')).toBe('1.2.3.4');
    expect(clientIpOf('x', { x: ['1.1.1.1', '2.2.2.2'] }, undefined)).toBe('1.1.1.1');
  });

  it('falls back to the socket, then to "unknown", when there is nothing to read', () => {
    expect(clientIpOf('fly-client-ip', {}, '10.0.0.1')).toBe('10.0.0.1');
    expect(clientIpOf(null, {}, undefined)).toBe('unknown');
  });
});

describe('limitKey', () => {
  it('counts an IPv4 address as itself, also in its IPv6-mapped form', () => {
    expect(limitKey('1.2.3.4')).toBe('1.2.3.4');
    expect(limitKey('::ffff:1.2.3.4')).toBe('1.2.3.4');
  });

  it('counts every IPv6 address in one /64 as one client, however it is written', () => {
    expect(limitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(limitKey('2001:0db8:0001:0002::1')).toBe('2001:db8:1:2::/64');
    expect(limitKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(limitKey('::1')).toBe('0:0:0:0::/64');
  });

  it('keeps anything else as it is', () => {
    expect(limitKey('unknown')).toBe('unknown');
  });
});
