#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--port' && args[i + 1]) opts.port = Number(args[++i]);
    else if (a === '--host' && args[i + 1]) opts.host = args[++i];
    else if (a === '--data-dir' && args[i + 1]) opts.dataDir = path.resolve(args[++i]);
    else if (a === '--upstream' && args[i + 1]) opts.upstream = args[++i];
    else if (a === '--loopback-auth') opts.loopbackAuth = true;
    else if (a === '--help' || a === '-h') {
      console.log(`Perch Proxy\n\n  perch-proxy [options]\n\nOptions:\n  --port <n>          Listen port (default: 8789)\n  --host <addr>       Listen address (default: 127.0.0.1)\n  --data-dir <path>   Data directory (default: ~/.perch-proxy)\n  --upstream <url>    Perch site URL (default: https://chat.perchai.app)\n  --loopback-auth     Require an API key even on localhost\n  -h, --help          Show this help\n`);
      return;
    }
  }
  const { server, config, log } = await startServer(opts);
  log.info(`panel: http://${config.host}:${config.port}/`);
  const shutdown = () => {
    log.info('shutting down');
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => { console.error('fatal:', err); process.exit(1); });
