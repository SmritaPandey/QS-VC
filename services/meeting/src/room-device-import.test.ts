import { describe, expect, it } from 'vitest';
import { roomDeviceImport } from './room-device-import.js';

describe('room device import', () => {
    const room = { name: ' Boardroom ', extension: '0100' };

    it('preserves the extension and defaults the equipment model', () => {
        expect(roomDeviceImport.parse({ devices: [room] })).toEqual({
            devices: [{ name: 'Boardroom', extension: '0100', model: 'Polycom', dialMode: 'registered' }],
        });
    });

    it('rejects credentials, a protocol override, and tenant overrides', () => {
        for (const field of ['sip_password', 'protocol', 'tenant_id']) {
            expect(roomDeviceImport.safeParse({ devices: [{ ...room, [field]: 'override' }] }).success).toBe(false);
        }
    });

    it('rejects duplicates and malformed destination extensions', () => {
        expect(roomDeviceImport.safeParse({ devices: [room, { ...room, name: 'Elsewhere' }] }).success).toBe(false);
        expect(roomDeviceImport.safeParse({ devices: [{ ...room, extension: '100@sip.example' }] }).success).toBe(false);
    });

    it('allows only literal host addresses as inventory metadata', () => {
        for (const deviceIp of ['192.0.2.10', '2001:db8::1']) {
            expect(roomDeviceImport.safeParse({ devices: [{ ...room, deviceIp }] }).success).toBe(true);
        }
        for (const deviceIp of ['192.0.2.0/24', 'router.example', 'https://192.0.2.10']) {
            expect(roomDeviceImport.safeParse({ devices: [{ ...room, deviceIp }] }).success).toBe(false);
        }
    });
    it('requires the destination that matches the reviewed dial mode', () => {
        const accepts = (route: object) => roomDeviceImport.safeParse({ devices: [{ ...room, ...route }] }).success;
        expect(accepts({ dialMode: 'sip-ip', deviceIp: '192.0.2.10' })).toBe(true);
        expect(accepts({ dialMode: 'sip-ip' })).toBe(false);
        expect(accepts({ dialMode: 'h323-alias', h323Alias: 'Room-1' })).toBe(true);
        expect(accepts({ dialMode: 'h323-alias', h323Alias: 'room@external' })).toBe(false);
        expect(accepts({ h323Alias: 'Room-1' })).toBe(false);
    });

});
