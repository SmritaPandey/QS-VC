import { isIP } from 'node:net';

function ipHost(value: string): string | null {
  const version = isIP(value);
  if (version === 4) return value;
  if (version === 6 && /^[a-f0-9:.]+$/i.test(value)) return new URL(`http://[${value}]`).hostname;
  return null;
}

export function approvedDeviceDestination(protocol: unknown, target: unknown, extension: unknown, env = process.env) {
  if (typeof target !== 'string') return null;
  if (protocol === 'sip') {
    if (typeof extension !== 'string' || !/^\d{3,10}$/.test(extension)) return null;
    const host = ipHost(target);
    const approved = (env.BRIDGE_DIRECT_SIP_IPS ?? '').split(',').map(ip => ipHost(ip.trim()));
    return host && approved.includes(host) ? { address: `sofia/qsvc-poly/${extension}@${host};transport=tls`, secureMedia: 'mandatory' } : null;
  }
  if (protocol === 'h323' && !isIP(target) && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(target)
    && (env.BRIDGE_H323_ALIASES ?? '').split(',').some(alias => alias.trim() === target)) {
    return { address: `h323/${target}`, secureMedia: 'optional' };
  }
  return null;
}
