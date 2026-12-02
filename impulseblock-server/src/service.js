import { randomBytes, randomUUID } from 'node:crypto';
import { LOCK_MS, tx } from './db.js';
import { audit } from './audit.js';

export class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function createService({ db, categories, controld, mdm = null, notify = async () => {}, log = console }) {
  const CATS = Object.keys(categories).filter(k => !k.startsWith('_'));
  const catName = k => categories[k]?.name || k;
  const now = () => Date.now();

  const getClient = id => {
    const c = db.prepare('SELECT * FROM clients WHERE id = ? AND archived = 0').get(id);
    if (!c) throw new AppError(404, 'לקוח לא נמצא');
    return c;
  };

  function clientView(c, { staff = true } = {}) {
    const cats = {};
    for (const r of db.prepare('SELECT * FROM client_cats WHERE client_id = ?').all(c.id))
      cats[r.cat] = staff ? { blocked: !!r.blocked, sync: r.sync_status, syncError: r.sync_error, syncedAt: r.synced_at } : { blocked: !!r.blocked };
    const base = { id: c.id, name: c.name, platform: c.platform, cleanSince: c.clean_since, cats };
    if (!staff) return base;
    return { ...base, phone: c.phone, contact: c.contact, mdm: c.mdm, mdmDeviceId: c.mdm_device_id,
      mdmProfileId: c.mdm_profile_id, mdmStatus: c.mdm_status, mdmLastSeen: c.mdm_last_seen, mdmCheckedAt: c.mdm_checked_at, mdmError: c.mdm_error,
      dnsProvider: c.dns_provider, dnsProfileId: c.dns_profile_id, dnsResolverId: c.dns_resolver_id,
      notes: c.notes, onboarding: JSON.parse(c.onboarding || '{}'), createdAt: c.created_at, clientToken: c.client_token };
  }

  const reqView = r => ({ id: r.id, clientId: r.client_id, cat: r.cat, reason: r.reason, source: r.source,
    createdAt: r.created_at, unlockAt: r.unlock_at, status: r.status, confirmedAt: r.confirmed_at,
    confirmedBy: r.confirmed_by, closedAt: r.closed_at, closedBy: r.closed_by });

  async function sync(clientId, cat) {
    const c = getClient(clientId);
    const row = db.prepare('SELECT * FROM client_cats WHERE client_id = ? AND cat = ?').get(clientId, cat);
    if (!row) return;
    try {
      const res = await controld.applyCategory(c.dns_profile_id, categories[cat], !!row.blocked);
      db.prepare("UPDATE client_cats SET sync_status = ?, sync_error = ?, synced_at = ? WHERE client_id = ? AND cat = ?")
        .run(res.mdmManual ? 'manual' : 'ok', res.mdmManual || '', now(), clientId, cat);
    } catch (e) {
      db.prepare("UPDATE client_cats SET sync_status = 'failed', sync_error = ? WHERE client_id = ? AND cat = ?")
        .run(String(e.message).slice(0, 300), clientId, cat);
      log.error?.(`[sync] ${clientId}/${cat}: ${e.message}`);
    }
  }

  return {
    CATS, catName, clientView, reqView, sync,

    state() {
      const clients = db.prepare('SELECT * FROM clients WHERE archived = 0 ORDER BY created_at DESC').all().map(c => clientView(c));
      const requests = db.prepare('SELECT * FROM requests ORDER BY created_at DESC LIMIT 500').all().map(reqView);
      return { clients, requests, categories: CATS.map(k => ({ k, n: catName(k), mdm: categories[k].mdm || null })),
        lockMs: LOCK_MS, serverNow: now(), dryRun: controld.dryRun,
        mdm: mdm ? { provider: mdm.provider, dryRun: mdm.dryRun } : null };
    },

    clientLog(clientId) {
      return db.prepare('SELECT ts, actor, action, detail FROM audit WHERE client_id = ? ORDER BY id DESC LIMIT 200').all(clientId);
    },

    async createClient(actor, input) {
      const name = String(input.name || '').trim();
      if (!name) throw new AppError(400, 'חסר שם');
      const platform = input.platform === 'ios' ? 'ios' : 'android';
      const id = randomUUID(), token = randomBytes(24).toString('base64url'), t = now();
      tx(db, () => {
        db.prepare(`INSERT INTO clients (id,name,phone,platform,contact,mdm,dns_provider,dns_profile_id,notes,client_token,created_at,clean_since)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(id, name, s(input.phone), platform, s(input.contact), s(input.mdm),
          s(input.dnsProvider) || 'Control D', s(input.dnsProfileId), s(input.notes), token, t);
        for (const k of CATS)
          db.prepare('INSERT INTO client_cats (client_id,cat,blocked,updated_at,sync_status) VALUES (?,?,?,?,?)').run(id, k, input.cats?.[k] ? 1 : 0, t, input.cats?.[k] ? 'pending' : 'ok');
        audit(db, { actor, clientId: id, action: 'client_created', detail: name });
      });
      for (const k of CATS) if (input.cats?.[k]) await sync(id, k);
      return clientView(getClient(id));
    },

    updateClient(actor, id, input) {
      getClient(id);
      const fields = { name: 'name', phone: 'phone', contact: 'contact', mdm: 'mdm', mdmDeviceId: 'mdm_device_id',
        mdmProfileId: 'mdm_profile_id', dnsProvider: 'dns_provider', dnsProfileId: 'dns_profile_id', dnsResolverId: 'dns_resolver_id', notes: 'notes' };
      const changed = [];
      tx(db, () => {
        for (const [k, col] of Object.entries(fields)) if (k in input) {
          db.prepare(`UPDATE clients SET ${col} = ? WHERE id = ?`).run(s(input[k]), id); changed.push(k);
        }
        if (input.onboarding && typeof input.onboarding === 'object') {
          const c = getClient(id);
          const ob = { ...JSON.parse(c.onboarding || '{}'), ...Object.fromEntries(Object.entries(input.onboarding).map(([k, v]) => [k, !!v])) };
          db.prepare('UPDATE clients SET onboarding = ? WHERE id = ?').run(JSON.stringify(ob), id);
          if (ob.handoff && !c.clean_since) db.prepare('UPDATE clients SET clean_since = ? WHERE id = ?').run(now(), id);
          changed.push('onboarding');
        }
        if (changed.length) audit(db, { actor, clientId: id, action: 'client_updated', detail: changed.join(',') });
      });
      return clientView(getClient(id));
    },

    resetClean(actor, id) {
      getClient(id);
      tx(db, () => {
        db.prepare('UPDATE clients SET clean_since = ? WHERE id = ?').run(now(), id);
        audit(db, { actor, clientId: id, action: 'clean_reset' });
      });
    },

    // Adding protection is always immediate.
    async block(actor, clientId, cat) {
      if (!CATS.includes(cat)) throw new AppError(400, 'קטגוריה לא מוכרת');
      getClient(clientId);
      tx(db, () => {
        db.prepare('INSERT INTO client_cats (client_id,cat,blocked,updated_at) VALUES (?,?,1,?) ON CONFLICT(client_id,cat) DO UPDATE SET blocked=1, updated_at=excluded.updated_at, sync_status=\'pending\'')
          .run(clientId, cat, now());
        // A new block cancels any pending unlock for the same category.
        const p = db.prepare("SELECT id FROM requests WHERE client_id=? AND cat=? AND status='pending'").get(clientId, cat);
        if (p) db.prepare("UPDATE requests SET status='cancelled', closed_at=?, closed_by=? WHERE id=?").run(now(), actor, p.id);
        audit(db, { actor, clientId, action: 'blocked', detail: catName(cat) });
      });
      await sync(clientId, cat);
    },

    async createRequest(actor, source, clientId, cat, reason = '') {
      if (!CATS.includes(cat)) throw new AppError(400, 'קטגוריה לא מוכרת');
      getClient(clientId);
      const row = db.prepare('SELECT blocked FROM client_cats WHERE client_id=? AND cat=?').get(clientId, cat);
      if (!row?.blocked) throw new AppError(409, 'הקטגוריה כבר פתוחה');
      if (db.prepare("SELECT 1 FROM requests WHERE client_id=? AND cat=? AND status='pending'").get(clientId, cat))
        throw new AppError(409, 'כבר קיימת בקשה פתוחה לקטגוריה הזו');
      const id = randomUUID(), t = now();
      tx(db, () => {
        db.prepare("INSERT INTO requests (id,client_id,cat,reason,source,created_by,created_at,unlock_at,status) VALUES (?,?,?,?,?,?,?,?,'pending')")
          .run(id, clientId, cat, String(reason).slice(0, 500), source, actor, t, t + LOCK_MS);
        audit(db, { actor, clientId, action: 'request_created', detail: `${catName(cat)} | ${String(reason).slice(0, 200)}` });
      });
      await notify('request_created', { requestId: id, clientId, cat: catName(cat), unlockAt: t + LOCK_MS });
      return reqView(db.prepare('SELECT * FROM requests WHERE id=?').get(id));
    },

    confirm(actor, id, { clientId } = {}) {
      const r = db.prepare('SELECT * FROM requests WHERE id=?').get(id);
      if (!r || (clientId && r.client_id !== clientId)) throw new AppError(404, 'בקשה לא נמצאה');
      if (r.status !== 'pending') throw new AppError(409, 'הבקשה סגורה');
      if (now() < r.unlock_at) throw new AppError(423, `נעול עד ${new Date(r.unlock_at).toISOString()}`);
      tx(db, () => {
        db.prepare('UPDATE requests SET confirmed_at=?, confirmed_by=? WHERE id=?').run(now(), actor, id);
        audit(db, { actor, clientId: r.client_id, action: 'request_confirmed', detail: catName(r.cat) });
      });
    },

    async execute(actor, id) {
      const r = db.prepare('SELECT * FROM requests WHERE id=?').get(id);
      if (!r) throw new AppError(404, 'בקשה לא נמצאה');
      if (r.status !== 'pending') throw new AppError(409, 'הבקשה סגורה');
      if (now() < r.unlock_at) throw new AppError(423, 'נעול. אי אפשר לבצע לפני תום 48 השעות.');
      if (!r.confirmed_at) throw new AppError(409, 'נדרש אישור חוזר מהלקוח אחרי הצינון');
      const t = now();
      tx(db, () => {
        db.prepare("UPDATE requests SET status='executed', closed_at=?, closed_by=? WHERE id=?").run(t, actor, id);
        db.prepare("UPDATE client_cats SET blocked=0, updated_at=?, sync_status='pending' WHERE client_id=? AND cat=?").run(t, r.client_id, r.cat);
        audit(db, { actor, clientId: r.client_id, action: 'request_executed', detail: catName(r.cat) });
      });
      await sync(r.client_id, r.cat);
      await notify('request_executed', { requestId: id, clientId: r.client_id, cat: catName(r.cat) });
    },

    async cancel(actor, id, { clientId } = {}) {
      const r = db.prepare('SELECT * FROM requests WHERE id=?').get(id);
      if (!r || (clientId && r.client_id !== clientId)) throw new AppError(404, 'בקשה לא נמצאה');
      if (r.status !== 'pending') throw new AppError(409, 'הבקשה סגורה');
      tx(db, () => {
        db.prepare("UPDATE requests SET status='cancelled', closed_at=?, closed_by=? WHERE id=?").run(now(), actor, id);
        audit(db, { actor, clientId: r.client_id, action: 'request_cancelled', detail: catName(r.cat) });
      });
    },

    // Periodic: notify on requests whose cooldown ended.
    async tickReady() {
      const due = db.prepare("SELECT * FROM requests WHERE status='pending' AND notified_ready=0 AND unlock_at <= ?").all(now());
      for (const r of due) {
        db.prepare('UPDATE requests SET notified_ready=1 WHERE id=?').run(r.id);
        await notify('request_ready', { requestId: r.id, clientId: r.client_id, cat: catName(r.cat) });
      }
      return due.length;
    },

    // Apply the device-lockdown profile to a client's device (one-time, at onboarding).
    async applyLockdown(actor, clientId) {
      if (!mdm) throw new AppError(400, 'MDM לא מוגדר בשרת');
      const c = getClient(clientId);
      if (!c.mdm_device_id) throw new AppError(400, 'חסר מזהה מכשיר ב-MDM. מלא אותו בכרטיס הלקוח.');
      if (!c.mdm_profile_id) throw new AppError(400, 'חסר מזהה פרופיל נעילה. מלא אותו בכרטיס הלקוח.');
      try {
        await mdm.applyLockdown(c.mdm_profile_id, c.mdm_device_id);
        db.prepare("UPDATE clients SET mdm_provider=?, mdm_status='managed', mdm_error='', mdm_checked_at=? WHERE id=?").run(mdm.provider, now(), clientId);
        audit(db, { actor, clientId, action: 'mdm_lockdown_applied', detail: mdm.provider });
      } catch (e) {
        db.prepare('UPDATE clients SET mdm_error=? WHERE id=?').run(String(e.message).slice(0, 300), clientId);
        throw new AppError(502, 'MDM: ' + e.message);
      }
      return clientView(getClient(clientId));
    },

    // Poll device compliance. If a device falls out of management every block collapses,
    // so a drop is surfaced loudly and pushed to the webhook once.
    async pollCompliance() {
      if (!mdm) return 0;
      const rows = db.prepare("SELECT id, name, mdm_device_id, mdm_status FROM clients WHERE archived=0 AND mdm_device_id <> ''").all();
      let n = 0;
      for (const c of rows) {
        try {
          const st = await mdm.deviceStatus(c.mdm_device_id);
          const status = st.managed ? 'managed' : 'unmanaged';
          db.prepare('UPDATE clients SET mdm_status=?, mdm_last_seen=?, mdm_checked_at=?, mdm_error=? WHERE id=?')
            .run(status, st.lastSeen || null, now(), '', c.id);
          if (status === 'unmanaged' && c.mdm_status !== 'unmanaged') {
            audit(db, { actor: 'system', clientId: c.id, action: 'mdm_unmanaged', detail: 'המכשיר נשר מהניהול' });
            await notify('device_unmanaged', { clientId: c.id, name: c.name });
          }
          n++;
        } catch (e) {
          db.prepare('UPDATE clients SET mdm_error=?, mdm_checked_at=? WHERE id=?').run(String(e.message).slice(0, 300), now(), c.id);
          log.error?.(`[mdm-poll] ${c.id}: ${e.message}`);
        }
      }
      return n;
    },

    // Periodic: re-push the stored state to Control D, undoing manual drift.
    async reconcile() {
      const rows = db.prepare("SELECT cc.client_id, cc.cat FROM client_cats cc JOIN clients c ON c.id=cc.client_id WHERE c.archived=0 AND c.dns_profile_id <> ''").all();
      for (const r of rows) await sync(r.client_id, r.cat);
      return rows.length;
    },

    clientByToken(token) {
      const c = db.prepare('SELECT * FROM clients WHERE client_token = ? AND archived = 0').get(String(token || ''));
      if (!c) throw new AppError(404, 'קישור לא תקף');
      return c;
    }
  };
}

const s = v => String(v ?? '').trim().slice(0, 2000);
