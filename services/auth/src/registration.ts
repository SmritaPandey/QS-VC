import { z } from 'zod';

export const phoneNumberSchema = z.string().trim()
    .transform((value) => value.replace(/[\s()-]/g, ''))
    .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Enter a valid mobile number with country code, such as +919876543210'));

/**
 * Public self-registration is for the hosted service only. On-prem accounts are provisioned by
 * the organisation (administrator or SSO): an open sign-up page on a private server would let
 * anyone who can reach it join the staff tenant, list colleagues and host meetings.
 * QSVC_ONPREM_SELF_SIGNUP=yes is an explicit opt-in for labs.
 */
export function selfSignupAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
    if (env.QSVC_ENTERPRISE_TERMS_REQUIRED === 'yes') return false;
    if (env.QSVC_DEPLOYMENT === 'onprem') return env.QSVC_ONPREM_SELF_SIGNUP === 'yes';
    return true;
}

export const registerBody = z.object({
    email: z.string().email('Invalid email').max(255),
    password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    displayName: z.string().min(1, 'Display name is required').max(100)
        .transform((s) => s.trim().replace(/<[^>]*>/g, '')),
    phoneNumber: phoneNumberSchema,
    tenantSlug: z.never().optional(),
});
