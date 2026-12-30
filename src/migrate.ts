import { loadMigrateConfig } from './config.ts';
import { migrate } from './db.ts';

// Runs once before each deploy, with the owner role. Exits with an error if anything fails.
const { AUTH_OWNER_DATABASE_URL: url } = loadMigrateConfig();
console.log('auth:', (await migrate(url)).join(', ') || 'up to date');
