// Which address a request comes from, for the per-IP limits (sync.ts, generate.ts).
//
// Behind a proxy (Fly.io) every request comes from the proxy's address, and the client's is in a
// header the proxy sets (Fly-Client-IP). Any client can send that header too, so it is only read
// when the server is told it sits behind such a proxy: CLIENT_IP_HEADER=fly-client-ip. Without the
// setting, the socket's own address counts.

export function readClientIpHeader(env: Record<string, string | undefined>): string | null {
  const name = env.CLIENT_IP_HEADER?.trim().toLowerCase();
  if (!name) return null;
  if (!/^[a-z0-9-]{1,64}$/.test(name)) throw new Error('CLIENT_IP_HEADER must be a header name, e.g. fly-client-ip.');
  return name;
}

// The client's address: the trusted header's value when one is configured (and sent), otherwise
// the socket's address. Never empty, so a missing address still counts as one client. The header
// must hold one address set by the proxy (like fly-client-ip), not a client-extendable list like
// x-forwarded-for, whose first entry the client writes.
export function clientIpOf(header: string | null, headers: Record<string, string | string[] | undefined>, socketAddress: string | undefined): string {
  if (header) {
    const value = headers[header];
    const first = (Array.isArray(value) ? value[0] : value)?.trim();
    if (first) return limitKey(first.slice(0, 64));
  }
  return socketAddress ? limitKey(socketAddress) : 'unknown';
}

// What the limits count as one client: an IPv4 address (also when written IPv4-mapped,
// ::ffff:1.2.3.4), or an IPv6 /64 network, since one home or server usually gets a whole /64 and
// could otherwise use a new address for every request.
export function limitKey(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return v4[1]!;
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...new Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
