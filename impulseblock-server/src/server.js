import { createServer } from 'node:http';
import { createApp } from './app.js';

const PORT = +process.env.PORT || 3000;
const RECONCILE_MIN = +process.env.RECONCILE_MINUTES || 60;
const COMPLIANCE_MIN = +process.env.COMPLIANCE_MINUTES || 30;

const app = createApp();
createServer(app.handle).listen(PORT, () => {
  console.log(`ImpulseBlock running on http://localhost:${PORT}`);
  if (app.controld.dryRun) console.log('Control D: DRY-RUN (set CONTROLD_API_TOKEN to apply changes for real)');
  if (app.mdm.dryRun) console.log('MDM: DRY-RUN (set MDM_API_TOKEN to apply changes for real)');
  if (!app.auth.listUsers().length) console.log('No users yet. Run: npm run create-admin -- you@example.com "Your Name" "a-long-password"');
});

setInterval(() => app.svc.tickReady().catch(e => console.error('[tick]', e)), 60_000);
if (RECONCILE_MIN > 0) setInterval(() => app.svc.reconcile().catch(e => console.error('[reconcile]', e)), RECONCILE_MIN * 60_000);
if (COMPLIANCE_MIN > 0 && !app.mdm.dryRun) setInterval(() => app.svc.pollCompliance().catch(e => console.error('[compliance]', e)), COMPLIANCE_MIN * 60_000);
