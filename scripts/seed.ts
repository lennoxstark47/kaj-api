import { config, loadEnvFile } from '../src/config.js';
import { connect, disconnect } from '../src/db/client.js';
import { newToken } from '../src/services/secrets.js';
import { seed } from './seed-data.js';

loadEnvFile();
// These people are invented. Never email them. Before the settings are read for the first time.
delete process.env.SMTP_URL;
delete process.env.SMTP_BACKUP_URL;
if (config().NODE_ENV === 'production') throw new Error('Sample data is not for production.');
const ownerUrl = process.env.DATABASE_ADMIN_URL;
if (!ownerUrl) throw new Error('Set DATABASE_ADMIN_URL first.');
const password = process.env.KAJ_SEED_PASSWORD ?? newToken().slice(0, 16);
connect(config().DATABASE_URL);
try {
  await seed(ownerUrl, password);
  console.log(`Sample data is ready. Everyone's password, shown once: ${password}

  priya@example.com   admin of Shebok Health, member of Karigor Studio
  nadia@example.com   project manager
  arif@example.com    developer in Medicine delivery
  farah@example.com   viewer in Medicine delivery
  rafi@example.com    admin of Karigor Studio`);
} catch (error) {
  if ((error as { constraint?: string }).constraint === 'workspaces_slug_unique') {
    console.log('The sample data is already there.');
  } else throw error;
} finally {
  await disconnect();
}
