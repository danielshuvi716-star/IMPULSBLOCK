import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { createControlD } from '../src/controld.js';
import { verifyAudit } from '../src/audit.js';
import { LOCK_MS } from '../src/db.js';

const quiet = { info() {}, error() {} };

function setup() {
  const sent = [];
  const fetchImpl = async (url, opts) => {
    sent.push({ url, method: opts.method, body: opts.body ? opts.body.toString() : '' });
    return new Response(JSON.stringify({ success: true, body: {} }), { status: 200 });
  };
  const controld = createControlD({ token: 'test', fetchImpl, log: quiet });
  const app = createApp({ dbFile: ':memory:', controld, log: quiet });
  return { app, sent, db: app.db, svc: app.svc };
}

async function newClient(svc) {
  return svc.createClient('staff:t', { name: 'בדיקה', platform: 'android', dnsProfileId: 'prof1', cats: { gambling: true, trading: true } });
}

// Simulates a request that was opened 49h ago (the only honest way to get past the lock in tests).
function oldRequest(db, clientId, cat) {
  const id = randomUUID(), created = Date.now() - 49 * 3600e3;
  db.prepare("INSERT INTO requests (id,client_id,cat,source,created_at,unlock_at,status) VALUES (?,?,?,'client',?,?,'pending')")
    .run(id, clientId, cat, created, created + LOCK_MS);
  return id;
}

test('blocking pushes filter to Control D immediately', async () => {
  const { svc, sent } = setup();
  await newClient(svc);
  assert.ok(sent.some(s => s.url.endsWith('/profiles/prof1/filters/filter/gambling') && s.body === 'status=1'));
  assert.ok(sent.some(s => s.url.endsWith('/profiles/prof1/rules') && s.body.includes('hostnames%5B%5D=binance.com')));
});

test('cannot execute or confirm before 48h', async () => {
  const { svc } = setup();
  const c = await newClient(svc);
  const r = await svc.createRequest('client:x', 'client', c.id, 'gambling', 'רוצה');
  assert.equal(r.unlockAt - r.createdAt, LOCK_MS);
  assert.throws(() => svc.confirm('staff:t', r.id), /נעול/);
  await assert.rejects(svc.execute('staff:admin', r.id), /נעול|אישור/);
});

test('raw SQL bypass attempts are rejected by the database', async () => {
  const { svc, db } = setup();
  const c = await newClient(svc);
  const r = await svc.createRequest('staff:t', 'team', c.id, 'gambling');
  const tries = [
    () => db.prepare('UPDATE requests SET unlock_at = ? WHERE id = ?').run(Date.now() - 1, r.id),
    () => db.prepare('UPDATE requests SET created_at = ? WHERE id = ?').run(Date.now() - 100 * 3600e3, r.id),
    () => db.prepare("UPDATE requests SET confirmed_at = ?, status = 'executed' WHERE id = ?").run(Date.now() + 49 * 3600e3, r.id),
    () => db.prepare('UPDATE requests SET confirmed_at = ? WHERE id = ?').run(Date.now(), r.id),
    () => db.prepare("UPDATE client_cats SET blocked = 0 WHERE client_id = ? AND cat = 'gambling'").run(c.id),
    () => db.prepare("DELETE FROM client_cats WHERE client_id = ? AND cat = 'gambling'").run(c.id),
    () => db.prepare('DELETE FROM requests WHERE id = ?').run(r.id),
    () => db.prepare("INSERT INTO requests (id,client_id,cat,source,created_at,unlock_at,status) VALUES ('x',?,'trading','team',?,?,'pending')").run(c.id, Date.now(), Date.now() + 1000),
    () => db.prepare("INSERT INTO requests (id,client_id,cat,source,created_at,unlock_at,status) VALUES ('y',?,'trading','team',?,?,'pending')").run(c.id, Date.now() + 86400e3, Date.now() + 86400e3 + LOCK_MS),
    () => db.prepare("UPDATE audit SET detail = 'x'").run(),
    () => db.prepare('DELETE FROM audit').run()
  ];
  for (const t of tries) assert.throws(t, /TIMELOCK|AUDIT/);
  const row = db.prepare("SELECT blocked FROM client_cats WHERE client_id=? AND cat='gambling'").get(c.id);
  assert.equal(row.blocked, 1);
});

test('after 48h: requires fresh confirmation, then unblocks and syncs', async () => {
  const { svc, db, sent } = setup();
  const c = await newClient(svc);
  const id = oldRequest(db, c.id, 'gambling');
  await assert.rejects(svc.execute('staff:t', id), /אישור/);
  svc.confirm('client:x', id, { clientId: c.id });
  sent.length = 0;
  await svc.execute('staff:t', id);
  const row = db.prepare("SELECT blocked, sync_status FROM client_cats WHERE client_id=? AND cat='gambling'").get(c.id);
  assert.equal(row.blocked, 0);
  assert.equal(row.sync_status, 'ok');
  assert.ok(sent.some(s => s.url.endsWith('/filters/filter/gambling') && s.body === 'status=0'));
  // Closed requests stay closed.
  assert.throws(() => db.prepare("UPDATE requests SET status='pending' WHERE id=?").run(id), /TIMELOCK/);
});

test('client token cannot touch another client request', async () => {
  const { svc, db } = setup();
  const a = await newClient(svc), b = await newClient(svc);
  const id = oldRequest(db, b.id, 'gambling');
  assert.throws(() => svc.confirm('client:a', id, { clientId: a.id }), /לא נמצאה/);
  await assert.rejects(svc.cancel('client:a', id, { clientId: a.id }), /לא נמצאה/);
});

test('re-blocking cancels a pending unlock request', async () => {
  const { svc, db } = setup();
  const c = await newClient(svc);
  const id = oldRequest(db, c.id, 'gambling');
  await svc.block('staff:t', c.id, 'gambling');
  assert.equal(db.prepare('SELECT status FROM requests WHERE id=?').get(id).status, 'cancelled');
});

test('Control D failure is recorded, not silently ignored', async () => {
  const controld = createControlD({ token: 't', log: quiet, fetchImpl: async () => new Response('{"success":false,"error":{"message":"bad"}}', { status: 400 }) });
  const app = createApp({ dbFile: ':memory:', controld, log: quiet });
  const c = await app.svc.createClient('staff:t', { name: 'x', platform: 'ios', dnsProfileId: 'p', cats: { gambling: true } });
  const row = app.db.prepare("SELECT blocked, sync_status, sync_error FROM client_cats WHERE client_id=? AND cat='gambling'").get(c.id);
  assert.equal(row.blocked, 1);
  assert.equal(row.sync_status, 'failed');
  assert.match(row.sync_error, /bad/);
});

test('audit chain verifies and detects nothing wrong', async () => {
  const { svc, db } = setup();
  const c = await newClient(svc);
  await svc.createRequest('client:x', 'client', c.id, 'trading');
  const v = verifyAudit(db);
  assert.equal(v.ok, true);
  assert.ok(v.checked >= 2);
});

test('HTTP: staff API requires login; client link works without it', async () => {
  const { app } = setup();
  app.auth.createUser({ email: 'a@b.co', name: 'A', role: 'admin', password: 'longpassword1' });
  const { createServer } = await import('node:http');
  const srv = createServer(app.handle).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(base + '/api/state')).status, 401);
    const bad = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ email: 'a@b.co', password: 'nope' }) });
    assert.equal(bad.status, 401);
    const ok = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ email: 'a@b.co', password: 'longpassword1' }) });
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    const c = await (await fetch(base + '/api/clients', { method: 'POST', headers: { cookie }, body: JSON.stringify({ name: 'לקוח', platform: 'android', dnsProfileId: 'p', cats: { gambling: true } }) })).json();
    const r = await fetch(base + `/api/c/${c.clientToken}/requests`, { method: 'POST', body: JSON.stringify({ cat: 'gambling', reason: 'x' }) });
    assert.equal(r.status, 201);
    const req = await r.json();
    const ex = await fetch(base + `/api/requests/${req.id}/execute`, { method: 'POST', headers: { cookie } });
    assert.equal(ex.status, 423);
    const view = await (await fetch(base + `/api/c/${c.clientToken}`)).json();
    assert.equal(view.client.phone, undefined, 'client view must not expose staff fields');
    assert.equal((await fetch(base + '/api/c/not-a-real-token-123456789/')).status, 404);
  } finally { srv.close(); }
});
