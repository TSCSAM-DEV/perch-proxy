import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

export const VERSION = '1.0.1';

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8789,
  upstream: 'https://chat.perchai.app',
  dataDir: path.join(os.homedir(), '.perch-proxy'),
  requestTimeoutMs: 900000,
  streamIdleTimeoutMs: 180000,
  heartbeatMs: 15000,
  bodyLimitMb: 64,
  loopbackAuth: false,
  reasoningFormat: 'field',
  bufferMs: 25,
  accountStrategy: 'failover',
  accountRefreshMs: 300000,
  cooldownMs: 60000,
  logLevel: 'info'
};

export async function loadConfig() {
  const dataDir = path.resolve(process.env.PERCH_DATA_DIR || DEFAULTS.dataDir);
  await fs.mkdir(dataDir, { recursive: true });
  const configPath = path.join(dataDir, 'config.json');
  let file = {};
  try {
    file = JSON.parse(await fs.readFile(configPath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const envBool = (v, fallback) => (v === '1' ? true : v === '0' ? false : fallback);
  const merged = {
    ...DEFAULTS,
    ...file,
    dataDir,
    host: process.env.PERCH_HOST || file.host || DEFAULTS.host,
    port: Number(process.env.PERCH_PORT || file.port || DEFAULTS.port),
    upstream: String(process.env.PERCH_UPSTREAM || file.upstream || DEFAULTS.upstream).replace(/\/+$/, ''),
    loopbackAuth: envBool(process.env.PERCH_LOOPBACK_AUTH, !!file.loopbackAuth),
    reasoningFormat: process.env.REASONING_FORMAT || file.reasoningFormat || DEFAULTS.reasoningFormat,
    accountRefreshMs: Number(process.env.PERCH_ACCOUNT_REFRESH_MS || file.accountRefreshMs || DEFAULTS.accountRefreshMs),
    requestTimeoutMs: Number(process.env.PERCH_REQUEST_TIMEOUT_MS || file.requestTimeoutMs || DEFAULTS.requestTimeoutMs),
    heartbeatMs: Number(process.env.PERCH_HEARTBEAT_MS || file.heartbeatMs || DEFAULTS.heartbeatMs),
    bodyLimitMb: Number(process.env.PERCH_BODY_LIMIT_MB || file.bodyLimitMb || DEFAULTS.bodyLimitMb),
    bufferMs: Number(process.env.PERCH_BUFFER_MS ?? file.bufferMs ?? DEFAULTS.bufferMs),
    logLevel: process.env.PERCH_LOG_LEVEL || file.logLevel || DEFAULTS.logLevel
  };
  merged.configPath = configPath;
  merged.accountsPath = path.join(dataDir, 'accounts.json');
  merged.tokensPath = path.join(dataDir, 'tokens.json');
  merged.statsPath = path.join(dataDir, 'stats.json');
  return merged;
}

export async function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}
