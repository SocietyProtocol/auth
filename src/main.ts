import { createServer } from 'node:http';
import { loadConfig } from './config.ts';
import { pino } from 'pino';
import { createAuthServer } from './server.ts';

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });

const auth = await createAuthServer(config, { log, trustedProxies: config.TRUSTED_PROXIES ?? 0 });
const server = createServer({ requestTimeout: 30_000 }, auth.handler);
server.listen(config.PORT, () => log.info({ port: config.PORT }, 'login service is ready'));

const stop = () => server.close(() => void auth.close());
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
