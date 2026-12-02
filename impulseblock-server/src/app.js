import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createAuth } from './auth.js';
import { createService, AppError } from './service.js';
import { createControlD } from './controld.js';
import { createMdm } from './mdm.js';
import { verifyAudit } from './audit.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function createApp({ dbFile = process.env.DB_FILE || join(ROOT, 'data', 'impulseblock.db'), controld, mdm, notify: notifyOverride, webhookUrl = process.env.WEBHOOK_URL, log = console } = {}) {
  const db = openDb(dbFile);
  const categories = JSON.parse(readFileSync(join(ROOT, 'config', 'categories.json'), 'utf8'));
  const cd = controld || createControlD({ log });
  const md = mdm || createMdm({ log });
  const notify = notifyOverride || (async (event, data) => {
    if (!webhookUrl) return;
    try { await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event, ...data, at: new Date().toISOString() }), signal: AbortSignal.timeout(8000) }); }
    catch (e) { log.error?.(`[webhook] ${event}: ${e.message}`); }
  });
  const svc = createService({ db, categories, controld: cd, mdm: md, notify, log });
  const auth = createAuth(db);
  const pages = {
    '/': readFileSync(join(ROOT, 'public', 'index.html')),
    '/client': readFileSync(join(ROOT, 'public', 'client.html')),
    '/app.css': readFileSync(join(ROOT, 'public', 'app.css'))
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
    try {
      // ---- Pages
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) return send(res, 200, pages['/'], 'text/html; charset=utf-8');
      if (req.method === 'GET' && path.startsWith('/c/')) return send(res, 200, pages['/client'], 'text/html; charset=utf-8');
      if (req.method === 'GET' && path === '/app.css') return send(res, 200, pages['/app.css'], 'text/css; charset=utf-8');
      if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true });

      // ---- Client companion API (token in URL, no staff powers)
      let m;
      if ((m = path.match(/^\/api\/c\/([\w-]{20,})(\/.*)?$/))) {
        const c = svc.clientByToken(m[1]);
        const sub = m[2] || '';
        const actor = `client:${c.id.slice(0, 8)}`;
        if (req.method === 'GET' && sub === '') {
          const requests = db.prepare("SELECT * FROM requests WHERE client_id=? AND (status='pending' OR closed_at > ?) ORDER BY created_at DESC").all(c.id, Date.now() - 7 * 86400000).map(svc.reqView);
          return json(res, 200, { client: svc.clientView(c, { staff: false }), requests, categories: svc.CATS.map(k => ({ k, n: svc.catName(k) })), serverNow: Date.now() });
        }
        const body = req.method === 'POST' ? await readJson(req) : {};
        if (req.method === 'POST' && sub === '/requests') return json(res, 201, await svc.createRequest(actor, 'client', c.id, body.cat, body.reason));
        if ((m = sub.match(/^\/requests\/([\w-]+)\/(cancel|confirm)$/)) && req.method === 'POST') {
          if (m[2] === 'cancel') await svc.cancel(actor, m[1], { clientId: c.id });
          else svc.confirm(actor, m[1], { clientId: c.id });
          return json(res, 200, { ok: true });
        }
        throw new AppError(404, 'לא נמצא');
      }

      // ---- Auth
      if (path === '/api/login' && req.method === 'POST') {
        const b = await readJson(req);
        const r = auth.login(b.email, b.password, ip);
        if (r.error) return json(res, 401, { error: r.error });
        res.setHeader('Set-Cookie', `ib_session=${r.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${process.env.COOKIE_SECURE === '0' ? '' : '; Secure'}`);
        return json(res, 200, { user: r.user });
      }
      const token = cookie(req, 'ib_session');
      const user = auth.session(token);
      if (path.startsWith('/api/') && !user) return json(res, 401, { error: 'נדרשת התחברות' });
      if (path === '/api/logout' && req.method === 'POST') { auth.logout(token); res.setHeader('Set-Cookie', 'ib_session=; Max-Age=0; Path=/'); return json(res, 200, { ok: true }); }
      const actor = `staff:${user?.email}`;
      const body = ['POST', 'PATCH'].includes(req.method) ? await readJson(req) : {};

      // ---- Staff API
      if (path === '/api/me') return json(res, 200, { user });
      if (path === '/api/state' && req.method === 'GET') return json(res, 200, svc.state());
      if (path === '/api/clients' && req.method === 'POST') return json(res, 201, await svc.createClient(actor, body));
      if ((m = path.match(/^\/api\/clients\/([\w-]+)$/)) && req.method === 'PATCH') return json(res, 200, svc.updateClient(actor, m[1], body));
      if ((m = path.match(/^\/api\/clients\/([\w-]+)\/log$/)) && req.method === 'GET') return json(res, 200, svc.clientLog(m[1]));
      if ((m = path.match(/^\/api\/clients\/([\w-]+)\/reset-clean$/)) && req.method === 'POST') { svc.resetClean(actor, m[1]); return json(res, 200, { ok: true }); }
      if ((m = path.match(/^\/api\/clients\/([\w-]+)\/block$/)) && req.method === 'POST') { await svc.block(actor, m[1], body.cat); return json(res, 200, { ok: true }); }
      if ((m = path.match(/^\/api\/clients\/([\w-]+)\/sync$/)) && req.method === 'POST') { for (const k of svc.CATS) await svc.sync(m[1], k); return json(res, 200, { ok: true }); }
      if ((m = path.match(/^\/api\/clients\/([\w-]+)\/apply-lockdown$/)) && req.method === 'POST') return json(res, 200, await svc.applyLockdown(actor, m[1]));
      if (path === '/api/mdm/profiles' && req.method === 'GET') return json(res, 200, await md.listProfiles());
      if (path === '/api/requests' && req.method === 'POST') return json(res, 201, await svc.createRequest(actor, 'team', body.clientId, body.cat, body.reason));
      if ((m = path.match(/^\/api\/requests\/([\w-]+)\/(confirm|execute|cancel)$/)) && req.method === 'POST') {
        if (m[2] === 'confirm') svc.confirm(actor, m[1]);
        if (m[2] === 'execute') await svc.execute(actor, m[1]);
        if (m[2] === 'cancel') await svc.cancel(actor, m[1]);
        return json(res, 200, { ok: true });
      }
      // ---- Admin
      if (path.startsWith('/api/admin/') && user.role !== 'admin') throw new AppError(403, 'הרשאת מנהל נדרשת');
      if (path === '/api/admin/users' && req.method === 'GET') return json(res, 200, auth.listUsers());
      if (path === '/api/admin/users' && req.method === 'POST') { const id = auth.createUser(body); return json(res, 201, { id }); }
      if ((m = path.match(/^\/api\/admin\/users\/([\w-]+)\/(enable|disable)$/)) && req.method === 'POST') { auth.setActive(m[1], m[2] === 'enable'); return json(res, 200, { ok: true }); }
      if (path === '/api/admin/audit/verify' && req.method === 'GET') return json(res, 200, verifyAudit(db));
      if (path === '/api/admin/reconcile' && req.method === 'POST') return json(res, 200, { synced: await svc.reconcile() });
      if (path === '/api/admin/poll-compliance' && req.method === 'POST') return json(res, 200, { checked: await svc.pollCompliance() });

      throw new AppError(404, 'לא נמצא');
    } catch (e) {
      if (e instanceof AppError) return json(res, e.status, { error: e.message });
      if (/TIMELOCK/.test(e.message)) return json(res, 423, { error: 'נחסם על ידי נעילת הזמן' });
      if (/UNIQUE/.test(e.message)) return json(res, 409, { error: 'כבר קיים' });
      if (e.status === 400) return json(res, 400, { error: e.message });
      log.error?.(e);
      return json(res, 500, { error: 'שגיאת שרת' });
    }
  }

  return { handle, db, svc, auth, controld: cd, mdm: md };
}

function send(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'" });
  res.end(body);
}
function json(res, status, obj) { send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8'); }
function cookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e5) { reject(Object.assign(new Error('גוף הבקשה גדול מדי'), { status: 400 })); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(Object.assign(new Error('JSON לא תקין'), { status: 400 })); } });
    req.on('error', reject);
  });
}
