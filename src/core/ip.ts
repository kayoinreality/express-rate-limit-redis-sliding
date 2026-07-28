export interface IpKeyOptions {
  /**
   * Prefix length an IPv6 address is masked down to, in bits. Defaults to 56.
   *
   * Handing out a whole /64 to a single subscriber is routine, so limiting a
   * bare IPv6 address lets one client cycle through billions of them.
   */
  readonly ipv6Subnet?: number;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const IPV4_MAPPED = /^::(?:ffff:)?(?:0:)?(\d{1,3}(?:\.\d{1,3}){3})$/i;

function expandIpv6(address: string): number[] | null {
  const halves = address.split('::');
  if (halves.length > 2) return null;

  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const chunk of part.split(':')) {
      if (IPV4.test(chunk)) {
        // A trailing dotted quad occupies the last two groups.
        const octets = chunk.split('.').map(Number);
        if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
          return null;
        }
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/i.test(chunk)) return null;
      groups.push(Number.parseInt(chunk, 16));
    }
    return groups;
  };

  const head = parse(halves[0] ?? '');
  const tail = halves.length === 2 ? parse(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;

  if (halves.length === 1) return head.length === 8 ? head : null;

  const gap = 8 - head.length - tail.length;
  if (gap < 1) return null;
  return [...head, ...Array<number>(gap).fill(0), ...tail];
}

function maskIpv6(groups: number[], prefixBits: number): number[] {
  return groups.map((group, index) => {
    const consumed = index * 16;
    if (consumed >= prefixBits) return 0;
    const keep = prefixBits - consumed;
    if (keep >= 16) return group;
    return group & (0xffff << (16 - keep)) & 0xffff;
  });
}

/** Renders groups back to text, collapsing the longest run of zeros into `::`. */
function formatIpv6(groups: number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  let start = -1;

  for (let i = 0; i <= groups.length; i += 1) {
    if (i < groups.length && groups[i] === 0) {
      if (start === -1) start = i;
      continue;
    }
    if (start !== -1) {
      const length = i - start;
      if (length > bestLength) {
        bestStart = start;
        bestLength = length;
      }
      start = -1;
    }
  }

  const hex = groups.map((group) => group.toString(16));
  if (bestLength < 2) return hex.join(':');

  const head = hex.slice(0, bestStart).join(':');
  const tail = hex.slice(bestStart + bestLength).join(':');
  return `${head}::${tail}`;
}

/**
 * Turns a remote address into a stable limiter identifier.
 *
 * IPv4 addresses pass through untouched. IPv6 addresses are masked to a subnet
 * so that a client cannot walk its own prefix to reset the counter. Anything
 * unparseable is returned as-is, and an empty address becomes `unknown`.
 */
export function ipKeyGenerator(
  ip: string | undefined | null,
  options: IpKeyOptions = {},
): string {
  const subnet = options.ipv6Subnet ?? 56;
  if (!Number.isInteger(subnet) || subnet < 1 || subnet > 128) {
    throw new RangeError(`ipv6Subnet must be an integer between 1 and 128, received ${subnet}.`);
  }

  if (typeof ip !== 'string') return 'unknown';
  let address = ip.trim();
  if (address === '') return 'unknown';

  // Strip a zone index such as fe80::1%eth0.
  const zone = address.indexOf('%');
  if (zone !== -1) address = address.slice(0, zone);

  if (!address.includes(':')) return address;

  const mapped = IPV4_MAPPED.exec(address);
  if (mapped) return mapped[1]!;

  const groups = expandIpv6(address.toLowerCase());
  if (groups === null) return address;

  return `${formatIpv6(maskIpv6(groups, subnet))}/${subnet}`;
}
