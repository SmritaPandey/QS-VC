// HTTP edge settings shared by the Express services.

/**
 * Browser origins allowed to call a service with credentials.
 * The hosted service merges its built-in defaults so a stale environment cannot lock out the
 * public site. On-prem uses only the configured site origin: a private server must not trust
 * public preview hosts or developer localhost pages.
 */
function corsOrigins(env, hostedDefaults) {
    const configured = (env.CORS_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
    if (env.QSVC_DEPLOYMENT === 'onprem') {
        if (configured.includes('*')) throw new Error('On-prem requires explicit CORS_ORIGINS; * is not allowed.');
        return [...new Set(configured)];
    }
    if (env.CORS_ORIGINS === '*') return true;
    return [...new Set([...configured, ...hostedDefaults])];
}

/** Number of reverse-proxy hops in front of a service (Caddy on-prem). 0 disables forwarding headers. */
function trustProxyHops(env = process.env) {
    const value = env.TRUST_PROXY_HOPS ?? '1';
    if (!/^\d$/.test(value)) throw new Error('TRUST_PROXY_HOPS must be a single digit.');
    return Number(value);
}

module.exports = { corsOrigins, trustProxyHops };
