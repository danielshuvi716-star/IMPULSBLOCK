import { createHash } from 'node:crypto';

// Hash-chained, append-only audit log: any edit to a past row breaks the chain.
export function audit(db, { actor, clientId = null, action, detail = '' }) {
  const prev = db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get();
  const prevHash = prev ? prev.hash : 'GENESIS';
  const ts = Date.now();
  const hash = createHash('sha256').update([prevHash, ts, actor, clientId ?? '', action, detail].join('|')).digest('hex');
  db.prepare('INSERT INTO audit (ts, actor, client_id, action, detail, prev_hash, hash) VALUES (?,?,?,?,?,?,?)')
    .run(ts, actor, clientId, action, detail, prevHash, hash);
}

export function verifyAudit(db) {
  let prevHash = 'GENESIS', n = 0;
  for (const r of db.prepare('SELECT * FROM audit ORDER BY id').iterate()) {
    const h = createHash('sha256').update([prevHash, r.ts, r.actor, r.client_id ?? '', r.action, r.detail].join('|')).digest('hex');
    if (r.prev_hash !== prevHash || r.hash !== h) return { ok: false, brokenAt: r.id, checked: n };
    prevHash = r.hash; n++;
  }
  return { ok: true, checked: n };
}
