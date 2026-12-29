import { z } from 'zod';

export const phoneNumberSchema = z.string().trim()
    .transform((value) => value.replace(/[\s()-]/g, ''))
    .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Enter a valid mobile number with country code, such as +919876543210'));

export const registerBody = z.object({
    email: z.string().trim().email('Enter a valid email address').max(255),
    password: z.string()
        .min(8, 'Password must be at least 8 characters')
        .max(128, 'Password must be 128 characters or fewer'),
    displayName: z.string()
        .transform((s) => s.trim().replace(/<[^>]*>/g, '').trim())
        .pipe(z.string().min(1, 'Enter your full name').max(100, 'Name must be 100 characters or fewer')),
    phoneNumber: phoneNumberSchema,
    tenantSlug: z.never().optional(),
    invitationToken: z.string().trim().min(16).max(200).optional(),
    invitationKind: z.enum(['business', 'enterprise']).optional(),
});
