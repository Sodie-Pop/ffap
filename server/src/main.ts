import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { migrate, openDb } from './db/db.ts';
import { createDeps } from './deps.ts';

const config = loadConfig();
const db = openDb(config.dbPath);
const applied = migrate(db);
if (applied.length > 0) console.log(`applied migrations: ${applied.join(', ')}`);

const deps = createDeps(config, db);
const app = createApp(deps);

// Only nginx on the same host talks to this process.
const server = serve({ fetch: app.fetch, port: config.port, hostname: '127.0.0.1' }, (info) => {
  console.log(`ffap listening on 127.0.0.1:${info.port} (${config.env})`);
});

const housekeeping = setInterval(() => {
  try {
    deps.objects.prune();
    deps.sessions.prune();
    deps.cards.prune();
  } catch (error) {
    console.error('housekeeping failed', error);
  }
}, 5 * 60 * 1000);

function shutdown(signal: string): void {
  console.log(`${signal} received, shutting down`);
  clearInterval(housekeeping);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
