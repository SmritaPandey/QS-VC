export type EmailDelivery = 'sent' | 'failed' | 'disabled';
export function sendInvitation(message: { to: string; kind: 'meeting' | 'Business' | 'Enterprise'; path: string }, env?: NodeJS.ProcessEnv): Promise<EmailDelivery>;
export function sendWorkspaceInvitation(invitation: { email: string; joinUrl: string }, kind: 'Business' | 'Enterprise'): Promise<EmailDelivery>;
