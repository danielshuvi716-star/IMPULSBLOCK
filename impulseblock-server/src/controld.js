// Control D API adapter. Without CONTROLD_API_TOKEN it runs in dry-run mode
// (logs the calls it would make) so the system can be tried end to end.
const BASE = process.env.CONTROLD_API_BASE || 'https://api.controld.com';

export function createControlD({ token = process.env.CONTROLD_API_TOKEN, fetchImpl = globalThis.fetch, log = console } = {}) {
  const dryRun = !token;
  const calls = [];

  async function call(method, path, form) {
    const body = form ? new URLSearchParams(form) : undefined;
    calls.push({ method, path, form });
    if (dryRun) { log.info?.(`[controld:dry-run] ${method} ${path} ${body ? body.toString() : ''}`); return { success: true, dryRun: true }; }
    const res = await fetchImpl(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body,
      signal: AbortSignal.timeout(15000)
    });
    let json = {};
    try { json = await res.json(); } catch {}
    if (!res.ok || json.success === false) {
      const msg = json?.error?.message || json?.message || `HTTP ${res.status}`;
      const err = new Error(`Control D ${method} ${path}: ${msg}`); err.status = res.status; throw err;
    }
    return json;
  }

  // Apply one category for one profile. blocked=true → enforce, false → lift.
  async function applyCategory(profileId, cfg, blocked) {
    if (!profileId) throw new Error('חסר מזהה פרופיל Control D ללקוח');
    const p = encodeURIComponent(profileId);
    const status = blocked ? '1' : '0';
    for (const f of cfg.filters || []) await call('PUT', `/profiles/${p}/filters/filter/${encodeURIComponent(f)}`, { status });
    for (const s of cfg.services || []) await call('PUT', `/profiles/${p}/services/${encodeURIComponent(s)}`, { do: '0', status });
    const domains = cfg.domains || [];
    if (domains.length) {
      const form = new URLSearchParams({ do: '0', status });
      domains.forEach(d => form.append('hostnames[]', d));
      const formObj = [...form.entries()];
      try { await callEntries('PUT', `/profiles/${p}/rules`, formObj); }
      catch (e) {
        if (!blocked) throw e;
        // Rules don't exist yet → create them.
        await callEntries('POST', `/profiles/${p}/rules`, formObj);
      }
    }
    return { mdmManual: cfg.mdm || null };
  }

  async function callEntries(method, path, entries) {
    // URLSearchParams accepts entry arrays, which keeps repeated hostnames[] keys.
    return call(method, path, entries);
  }

  return { applyCategory, dryRun, calls, listProfiles: () => call('GET', '/profiles') };
}
