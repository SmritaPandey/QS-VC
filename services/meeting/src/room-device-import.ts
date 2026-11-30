import { z } from 'zod';

const device = z.object({
    name: z.string().trim().min(1).max(100),
    model: z.string().trim().min(1).max(100).default('Polycom'),
    extension: z.string().regex(/^[0-9]{3,10}$/),
    deviceIp: z.union([z.ipv4(), z.ipv6()]).optional(),
    dialMode: z.enum(['registered', 'sip-ip', 'h323-alias']).default('registered'),
    h323Alias: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/).refine(alias => !z.ipv4().safeParse(alias).success).optional(),
}).strict().refine(device => device.dialMode === 'h323-alias' ? Boolean(device.h323Alias)
    : !device.h323Alias && (device.dialMode !== 'sip-ip' || Boolean(device.deviceIp)),
'Choose a SIP IP or H.323 alias for the selected dialing mode.');

export const roomDeviceImport = z.object({
    devices: z.array(device).min(1).max(100).refine(
        devices => new Set(devices.map(entry => entry.extension)).size === devices.length,
        'Extensions must be unique in the import.',
    ),
}).strict();
