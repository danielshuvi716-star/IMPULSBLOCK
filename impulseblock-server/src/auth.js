import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';

const SESSION_MS = 12 * 3600 * 1000;

export function hashPassword(pw) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(pw, salt, 64).toString('hex')}`;
}
export function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored).split('$');
  if (!salt || !hash) return false;
  const a = scryptSync(pw, Buffer.from(salt, 'hex'), 64), b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAuth(db) {
  const attempts = new Map(); // ip -> {n, until}
  return {
    createUser({ email, name, role = 'agent', password }) {
      if (!email || !password || password.length < 10) throw new Error('נדרש אימייל וסיסמה של 10 תווים לפחות');
      const id = randomUUID();
      db.prepare('INSERT INTO users (id,email,name,role,pass_hash,created_at) VALUES (?,?,?,?,?,?)')
        .run(id, email.toLowerCase().trim(), name || email, role, hashPassword(password), Date.now());
      return id;
    },
    login(email, password, ip) {
      const a = attempts.get(ip);
      if (a && a.until > Date.now()) return { error: 'יותר מדי ניסיונות. נסה שוב בעוד כמה דקות.' };
      const u = db.prepare('SELECT * FROM users WHERE email = ? AND active = 1').get(String(email || '').toLowerCase().trim());
      if (!u || !checkPassword(String(password || ''), u.pass_hash)) {
        const n = (a?.n || 0) + 1;
        attempts.set(ip, { n, until: n >= 5 ? Date.now() + 10 * 60000 : 0 });
        return { error: 'פרטי התחברות שגויים' };
      }
      attempts.delete(ip);
      const token = randomBytes(32).toString('base64url');
      db.prepare('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)').run(token, u.id, Date.now() + SESSION_MS);
      return { token, user: { id: u.id, name: u.name, email: u.email, role: u.role } };
    },
    session(token) {
      if (!token) return null;
      const r = db.prepare('SELECT u.id, u.name, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ? AND u.active = 1')
        .get(token, Date.now());
      return r || null;
    },
    logout(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); },
    listUsers() { return db.prepare('SELECT id,email,name,role,active,created_at FROM users ORDER BY created_at').all(); },
    setActive(id, active) { db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, id); if (!active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id); }
  };
}
