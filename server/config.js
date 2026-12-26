export function loadConfig(env = process.env) {
  return {
    production: env.NODE_ENV === 'production',
    port: Number(env.PORT || 3000),
    host: env.HOST || '127.0.0.1',
    publicOrigin: (env.PUBLIC_ORIGIN || '').replace(/\/$/, ''),
    trustProxy: Number(env.TRUST_PROXY || 0),
    dbPath: env.DB_PATH || 'data/pos.db',
    reportsDir: env.REPORTS_DIR || 'data/reports',
    expiryMinutes: Number(env.EXPIRY_MINUTES || 15),
    // Requests allowed per IP address. The shop's devices usually share one address.
    limits: { loginsPer15Min: 20, apiPerMinute: 1200, streamsPerIp: 100 },
  }
}
