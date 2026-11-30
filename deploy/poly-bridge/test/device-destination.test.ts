import { describe, expect, it } from 'vitest';
import { approvedDeviceDestination } from '../src/device-destination';

describe('approved room device destinations', () => {
    const env = { BRIDGE_DIRECT_SIP_IPS: '192.0.2.10, 2001:db8::1', BRIDGE_H323_ALIASES: 'Room-2, 245' };
    it('requires TLS and SRTP for exact approved SIP IPs', () => {
        expect(approvedDeviceDestination('sip', '192.0.2.10', '245', env)).toEqual({
            address: 'sofia/qsvc-poly/245@192.0.2.10;transport=tls', secureMedia: 'mandatory',
        });
        expect(approvedDeviceDestination('sip', '2001:0db8::1', '245', env)?.address).toContain('@[2001:db8::1];transport=tls');
        expect(approvedDeviceDestination('sip', '192.0.2.11', '245', env)).toBeNull();
        expect(approvedDeviceDestination('sip', '192.0.2.10', '245;transport=udp', env)).toBeNull();
    });
    it('allows only configured H.323 aliases and fails closed without site config', () => {
        expect(approvedDeviceDestination('h323', 'Room-2', '245', env)?.address).toBe('h323/Room-2');
        expect(approvedDeviceDestination('h323', 'Room-2', '245', {})).toBeNull();
        expect(approvedDeviceDestination('h323', 'Room-2@bad', '245', { BRIDGE_H323_ALIASES: 'Room-2@bad' })).toBeNull();
        expect(approvedDeviceDestination('h323', '192.0.2.10', '245', { BRIDGE_H323_ALIASES: '192.0.2.10' })).toBeNull();
    });
});
