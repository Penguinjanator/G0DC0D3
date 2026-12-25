import net from 'node:net';

// Shared address classification for web requests and sandboxed execution.
function parseIpv6Groups(raw) {
  let s = String(raw || '').toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (!net.isIPv6(s)) return null;
  // Convert trailing IPv4 dotted quad into two 16-bit hex groups
  const lastColon = s.lastIndexOf(':');
  if (lastColon >= 0 && s.slice(lastColon + 1).includes('.')) {
    const v4 = s.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const [a, b, c, d] = v4.split('.').map(Number);
    s = `${s.slice(0, lastColon)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups = full.map(g => parseInt(g, 16));
  return groups.some(n => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : groups;
}

function groupsToIpv4(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function decodeMappedIpv4(ip) {
  const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const groups = parseIpv6Groups(s);
  if (!groups) return null;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  // ::ffff:0:0/96 (IPv4-mapped) or ::/96 (IPv4-compatible, excluding :: and ::1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || (g5 === 0 && (g6 !== 0 || g7 > 1)))) {
    return groupsToIpv4(g6, g7);
  }
  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return groupsToIpv4(g6, g7);
  }
  // 64:ff9b::/96 (NAT64 well-known) is blocked unconditionally in isPrivateIp below.
  return null;
}

export function isPrivateIp(ip) {
  const raw = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const groupsPre = parseIpv6Groups(raw);
  if (groupsPre && groupsPre[0] === 0x0064 && groupsPre[1] === 0xff9b) return true; // NAT64 well-known & local-use
  const mapped = decodeMappedIpv4(raw);
  const cleaned = mapped || raw;
  if (net.isIPv4(cleaned)) {
    const parts = cleaned.split('.').map(Number);
    if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true; // RFC 2544 benchmarking / VPN proxies
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  const groups = groupsPre;
  if (groups) {
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    if (groups.every(g => g === 0)) return true; // ::
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true; // ::1
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // RFC 6666 discard-only 100::/64
    if (g0 === 0x2002) return true; // RFC 3056 6to4 (embeds arbitrary IPv4)
    if (g0 === 0x2001 && (g1 === 0x0db8 || g1 === 0x0000 || g1 === 0x0002 || (g1 >= 0x0010 && g1 <= 0x002f))) return true; // Documentation / Teredo / Benchmarking / ORCHID
    if ((g0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((g0 & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if ((g0 & 0xffc0) === 0xfec0) return true; // Deprecated site-local fec0::/10
    if ((g0 & 0xff00) === 0xff00) return true; // Multicast ff00::/8
    return false;
  }
  return true;
}

