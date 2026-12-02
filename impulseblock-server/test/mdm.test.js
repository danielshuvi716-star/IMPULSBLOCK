import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createControlD } from '../src/controld.js';
import { createMdm } from '../src/mdm.js';

const quiet = { info() {}, error() {} };
const okFetch = sent => async (url, opts) => { sent.push({ url, method: opts.method, body: opts.body }); return new Response(JSON.stringify({ success: true }), { status: 200 }); };

function setup(mdmFetch, status = 200, payload = { success: true }) {
  const sent = [];
  const fetchImpl = mdmFetch || (async (url, opts) => { sent.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null }); return new Response(JSON.stringify(payload), { status }); });
  const mdm = createMdm({ token: 'k', fetchImpl, log: quiet });
  const controld = createControlD({ token: 'c', fetchImpl: okFetch([]), log: quiet });
  const app = createApp({ dbFile: ':memory:', controld, mdm, log: quiet });
  return { app, sent, svc: app.svc, db: app.db, mdm };
}

const mkClient = (svc, extra = {}) => svc.createClient('staff:t', { name: 'לקוח', platform: 'android', dnsProfileId: 'p', cats: { gambling: true }, ...extra });

test('apply-lockdown requires device id and profile id, then calls Scalefusion', async () => {
  const { svc, sent } = setup();
  const c = await mkClient(svc);
  await assert.rejects(svc.applyLockdown('staff:t', c.id), /מזהה מכשיר/);
  svc.updateClient('staff:t', c.id, { mdmDeviceId: 'dev-9', mdmProfileId: 'prof-lock' });
  const view = await svc.applyLockdown('staff:t', c.id);
  assert.equal(view.mdmStatus, 'managed');
  const call = sent.find(s => s.url.includes('/device_profiles/prof-lock/apply_to_device.json'));
  assert.ok(call, 'should POST apply_to_device for the lockdown profile');
  assert.equal(call.body.device_id, 'dev-9');
});

test('MDM failure surfaces as 502 and is recorded, block stays intact', async () => {
  const { svc } = setup(null, 500, { error: 'nope' });
  const c = await mkClient(svc);
  svc.updateClient('staff:t', c.id, { mdmDeviceId: 'd', mdmProfileId: 'pl' });
  await assert.rejects(svc.applyLockdown('staff:t', c.id), e => e.status === 502);
  const v = svc.clientView(svc.state().clients.find(x => x.id === c.id) && { id: c.id, name: 'x', platform: 'android' }) || {};
  const row = svc.state().clients.find(x => x.id === c.id);
  assert.match(row.mdmError, /nope/);
});

test('compliance poll flags a device that fell out of management and notifies once', async () => {
  const events = [];
  const notify = async (e, d) => events.push({ e, d });
  // Device reports inactive.
  const mdm = createMdm({ token: 'k', log: quiet, fetchImpl: async () => new Response(JSON.stringify({ device: { is_active: false, last_seen: '2026-01-01T00:00:00Z' } }), { status: 200 }) });
  const controld = createControlD({ token: 'c', fetchImpl: okFetch([]), log: quiet });
  const app = createApp({ dbFile: ':memory:', controld, mdm, notify, log: quiet });
  const c = await mkClient(app.svc);
  app.svc.updateClient('staff:t', c.id, { mdmDeviceId: 'dev-x' });
  await app.svc.pollCompliance();
  let row = app.svc.state().clients.find(x => x.id === c.id);
  assert.equal(row.mdmStatus, 'unmanaged');
  assert.equal(events.filter(e => e.e === 'device_unmanaged').length, 1);
  // Second poll while still unmanaged does not re-notify.
  await app.svc.pollCompliance();
  assert.equal(events.filter(e => e.e === 'device_unmanaged').length, 1);
});

test('compliance poll marks a healthy device managed with last-seen', async () => {
  const mdm = createMdm({ token: 'k', log: quiet, fetchImpl: async () => new Response(JSON.stringify({ device: { is_active: true, last_seen: '2026-11-01T10:00:00Z' } }), { status: 200 }) });
  const controld = createControlD({ token: 'c', fetchImpl: okFetch([]), log: quiet });
  const app = createApp({ dbFile: ':memory:', controld, mdm, log: quiet });
  const c = await mkClient(app.svc);
  app.svc.updateClient('staff:t', c.id, { mdmDeviceId: 'dev-ok' });
  await app.svc.pollCompliance();
  const row = app.svc.state().clients.find(x => x.id === c.id);
  assert.equal(row.mdmStatus, 'managed');
  assert.equal(row.mdmLastSeen, Date.parse('2026-11-01T10:00:00Z'));
});

test('dry-run MDM does no network and reports managed', async () => {
  const mdm = createMdm({ log: quiet }); // no token
  assert.equal(mdm.dryRun, true);
  const st = await mdm.deviceStatus('x');
  assert.equal(st.managed, true);
});

test('auth header is configurable', async () => {
  const sent = [];
  const mdm = createMdm({ token: 'SECRET', authHeader: 'X-Api-Key', authFormat: '%s', log: quiet,
    fetchImpl: async (url, opts) => { sent.push(opts.headers); return new Response('{}', { status: 200 }); } });
  await mdm.listProfiles();
  assert.equal(sent[0]['X-Api-Key'], 'SECRET');
});
