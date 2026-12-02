import { createApp } from './app.js';

const [cmd, email, name, password, role = 'admin'] = process.argv.slice(2);
if (cmd !== 'create-admin' && cmd !== 'create-user') {
  console.log('Usage: npm run create-admin -- <email> "<name>" "<password>"');
  process.exit(1);
}
const app = createApp();
try {
  app.auth.createUser({ email, name, password, role: cmd === 'create-admin' ? 'admin' : role });
  console.log(`User created: ${email}`);
} catch (e) { console.error(e.message); process.exit(1); }
