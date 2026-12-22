import { readFile } from 'node:fs/promises';
import { makeStore } from './store.ts';
import { makeRecorder } from './recorder.ts';
import { savedWhatsAppLink, whatsappFactory } from './whatsapp.ts';
import { databaseConfig, runtimeConfig } from './config.ts';
import { gatewayHandler } from './gateway-api.ts';
import type { Logger } from './boundary.ts';
import { configuredRelay } from './relay-runtime.ts';

if (import.meta.main) {
  process.umask(0o077);
  const { port, advertisedPort, host, authDir, serveAdminUi } = runtimeConfig(process.env);
  const db = databaseConfig(process.env);
  const store = makeStore(db);
  const log: Logger = message => console.error(message);
  const dmRelay = configuredRelay(process.env, log);
  await dmRelay?.ready();
  const recorder = makeRecorder({ makeSocket: whatsappFactory(authDir, log, Boolean(dmRelay)), store, hosted: db.hosted, log, recovery: savedWhatsAppLink(authDir), dmRelay });
  const adminPage = serveAdminUi ? {
    advertisedPort, html: await readFile(new URL('../dist/admin.html', import.meta.url)),
  } : undefined;
  const handler = gatewayHandler({ recorder, log, token: process.env.API_ACCESS_TOKEN, adminPage, relay: dmRelay?.registrations });
  const server = Bun.serve({
    hostname: host, port, maxRequestBodySize: 16 * 1024,
    idleTimeout: 30,
    fetch: (req, server) => handler(req, server.port ?? port),
  });
  console.log(serveAdminUi ? `Recorder: http://127.0.0.1:${advertisedPort}` : `Gateway API listening on port ${port}.`);
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    try {
      await server.stop();
      await recorder.close();
      dmRelay?.close();
    } catch {
      log('Could not stop the recorder cleanly.');
      process.exitCode = 1;
    }
  }
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  await recorder.resumeOnStartup();
}
