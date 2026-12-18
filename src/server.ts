import { buildApp } from './app.js';
import { config } from './config.js';
import { closeDb } from './db.js';
import { startOutboxWorker, type OutboxWorkerHandle } from './services/outbox.js';

async function main(): Promise<void> {
  const app = await buildApp();
  const outboxWorker: OutboxWorkerHandle = startOutboxWorker();
  let closing = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    try {
      await outboxWorker.stop();
      await app.close();
      await closeDb();
      process.exit(0);
    } catch (error) {
      app.log.error(error);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  try {
    await app.listen({ port: config.port, host: '0.0.0.0' });
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

void main();
