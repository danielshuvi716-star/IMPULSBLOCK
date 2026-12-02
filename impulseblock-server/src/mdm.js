// MDM adapter. Scalefusion implementation + dry-run mode.
// The MDM is the DEVICE-LOCKDOWN layer: one profile applied once per device that
// blocks app-uninstall, factory reset, DNS/VPN changes and MDM removal. Per-category
// content blocking lives in Control D, not here. This adapter applies that lockdown
// profile and, above all, monitors that the device is still managed — if it falls out
// of management, every block collapses, so compliance polling is the point.
//
// Auth header is not documented publicly and must be confirmed in the Scalefusion API
// Explorer; it is configurable here. Default follows Scalefusion's Token convention.
const REGION_BASE = {
  global: 'https://api.scalefusion.com',
  india: 'https://api-in.scalefusion.com',
  us: 'https://endpointlockdown.com',
  mea: 'https://api-mea.scalefusion.com'
};

export function createMdm({
  token = process.env.MDM_API_TOKEN,
  region = process.env.MDM_REGION || 'global',
  base = process.env.MDM_API_BASE,
  authHeader = process.env.MDM_AUTH_HEADER || 'Authorization',
  authFormat = process.env.MDM_AUTH_FORMAT || 'Token token=%s', // %s is replaced by the key
  fetchImpl = globalThis.fetch,
  log = console
} = {}) {
  const dryRun = !token;
  const BASE = (base || REGION_BASE[region] || REGION_BASE.global).replace(/\/$/, '');
  const calls = [];

  // Simple client-side throttle: Scalefusion allows 30 req/min.
  const stamps = [];
  async function throttle() {
    const t = Date.now();
    while (stamps.length && t - stamps[0] > 60000) stamps.shift();
    if (stamps.length >= 28) {
      const wait = 60000 - (t - stamps[0]) + 50;
      await new Promise(r => setTimeout(r, wait));
      return throttle();
    }
    stamps.push(Date.now());
  }

  async function call(method, path, body) {
    calls.push({ method, path, body });
    if (dryRun) { log.info?.(`[mdm:dry-run] ${method} ${path} ${body ? JSON.stringify(body) : ''}`); return { dryRun: true }; }
    await throttle();
    const res = await fetchImpl(BASE + path, {
      method,
      headers: { [authHeader]: authFormat.replace('%s', token), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
    if (res.status === 429) { const e = new Error('MDM rate limit (429)'); e.status = 429; throw e; }
    let json = {};
    try { json = await res.json(); } catch {}
    if (!res.ok) { const e = new Error(`Scalefusion ${method} ${path}: ${json?.error || json?.message || 'HTTP ' + res.status}`); e.status = res.status; throw e; }
    return json;
  }

  return {
    dryRun, calls, provider: 'Scalefusion',

    listProfiles: () => call('GET', '/api/v1/device_profiles.json'),

    // Apply the lockdown profile to one device.
    applyLockdown(profileId, deviceId) {
      if (!profileId) throw new Error('חסר מזהה פרופיל נעילה (Scalefusion Profile ID)');
      if (!deviceId) throw new Error('חסר מזהה מכשיר ב-Scalefusion');
      return call('POST', `/api/v1/device_profiles/${encodeURIComponent(profileId)}/apply_to_device.json`, { device_id: deviceId });
    },

    lock: deviceId => call('POST', '/api/v1/devices/lock.json', { device_id: deviceId }),
    unlock: deviceId => call('POST', '/api/v1/devices/unlock.json', { device_id: deviceId }),

    // Compliance: is the device still managed and checking in?
    async deviceStatus(deviceId) {
      if (dryRun) return { managed: true, lastSeen: Date.now(), dryRun: true };
      const d = await call('GET', `/api/v1/devices/${encodeURIComponent(deviceId)}.json`);
      const dev = d.device || d.data || d;
      const lastSeenRaw = dev.last_seen || dev.last_connected_at || dev.updated_at || null;
      const lastSeen = lastSeenRaw ? Date.parse(lastSeenRaw) : null;
      // "managed" heuristics vary by payload; treat an explicit inactive/unmanaged flag as the signal.
      const inactive = dev.is_active === false || /unmanaged|inactive|deactivated/i.test(dev.status || dev.state || '');
      return { managed: !inactive, lastSeen, raw: dev };
    }
  };
}
