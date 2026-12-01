import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { ConfigError, loadLocalEnv, readConfig } from './config.mjs';
import { makeAdapters } from './providers/index.mjs';
import { attachSession } from './session.mjs';

const VALID_VOICE_CONVERSATION_RE = /^[A-Za-z0-9._:-]{1,80}$/;

export function verifyVoiceWsTicket(ticket, secret, { usedNonces = null, nowMs = Date.now() } = {}) {
  const raw = String(ticket ?? '').trim();
  const key = String(secret ?? '').trim();
  if (!raw || !key) return { ok: false, reason: 'missing_ticket_or_secret' };
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot === raw.length - 1 || raw.indexOf('.', dot + 1) !== -1) {
    return { ok: false, reason: 'malformed_ticket' };
  }
  const payloadB64 = raw.slice(0, dot);
  const sigB64 = raw.slice(dot + 1);
  const expectedSig = createHmac('sha256', key).update(payloadB64).digest('base64url');
  const gotBuf = Buffer.from(sigB64, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (gotBuf.length !== expBuf.length || !timingSafeEqual(gotBuf, expBuf)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_payload' };
  }
  if (!payload || typeof payload !== 'object') return { ok: false, reason: 'invalid_payload' };
  const exp = Number(payload.exp);
  if (!Number.isFinite(exp) || exp <= nowMs) {
    return { ok: false, reason: 'expired' };
  }
  const nonce = String(payload.nonce ?? '').trim();
  if (!nonce || nonce.length > 128) return { ok: false, reason: 'missing_nonce' };
  if (usedNonces instanceof Map) {
    for (const [seenNonce, seenExp] of usedNonces.entries()) {
      if (!Number.isFinite(seenExp) || seenExp <= nowMs) usedNonces.delete(seenNonce);
    }
    if (usedNonces.has(nonce)) return { ok: false, reason: 'replayed_nonce' };
    usedNonces.set(nonce, exp);
  }
  const conv = String(payload.conversation ?? '').trim();
  if (conv && !VALID_VOICE_CONVERSATION_RE.test(conv)) {
    return { ok: false, reason: 'invalid_conversation' };
  }
  return {
    ok: true,
    conversation: conv,
    leaseId: String(payload.leaseId ?? '').trim(),
    exp,
    nonce,
  };
}

const ASSETS = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/voice-call.js': ['voice-call.js', 'text/javascript; charset=utf-8'],
  '/voice-call-worklet.js': ['voice-call-worklet.js', 'text/javascript; charset=utf-8'],
};

export async function startServer(config = readConfig()) {
  const files = new Map(Object.entries(ASSETS).map(([path, [name, type]]) => [
    path,
    { type, body: readFileSync(new URL(`../web-client/${name}`, import.meta.url)) },
  ]));
  const instanceId = String(config?.instanceId ?? process.env.VOICE_INSTANCE_ID ?? '').trim() || randomUUID();
  const adapters = makeAdapters(config);
  const listenHost = config.host || '127.0.0.1';
  let hosts;
  let csp;

  const isHostAllowed = (hostHeader) => {
    if (!hostHeader) return false;
    if (listenHost === '0.0.0.0' || listenHost === '::') return true;
    return hosts.has(hostHeader);
  };

  const server = createServer((req, res) => {
    if (!isHostAllowed(req.headers.host)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const pathname = req.url.split('?')[0];
    if (pathname === '/health') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, pid: process.pid, instanceId }));
      return;
    }
    const file = files.get(pathname);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': file.type,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'Permissions-Policy': 'microphone=(self)',
    });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  });

  const allowedOrigins = new Set([
    'http://127.0.0.1:4000',
    'http://localhost:4000',
    'http://127.0.0.1:5173',
    'http://localhost:5173',
  ]);
  const extraOrigins = (process.env.VOICE_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((raw) => {
      try {
        const u = new URL(raw);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    });
  for (const origin of extraOrigins) allowedOrigins.add(origin);

  const ws = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const activeSessions = new Set();
  const wsSecret = String(config?.wsSecret ?? process.env.VOICE_WS_SECRET ?? '').trim();
  const usedTicketNonces = new Map();
  const heartbeatMs = config.heartbeatMs === undefined ? 20_000 : Number(config.heartbeatMs);
  let heartbeatTimer = null;
  if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      for (const client of ws.clients) {
        if (client.isAlive === false) {
          client.terminate();
          continue;
        }
        client.isAlive = false;
        try { client.ping(); } catch { client.terminate(); }
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  server.on('upgrade', (req, socket, head) => {
    const host = req.headers.host;
    const origin = req.headers.origin;
    const originAllowed = !origin || origin === `http://${host}` || origin === `https://${host}` || allowedOrigins.has(origin);
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, `http://${host || '127.0.0.1'}`);
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    if (parsedUrl.pathname !== '/voice' || !isHostAllowed(host) || !originAllowed) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    let boundConversation = '';
    if (wsSecret) {
      const ticket = parsedUrl.searchParams.get('ticket')?.trim() || '';
      if (!ticket) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      const verified = verifyVoiceWsTicket(ticket, wsSecret, { usedNonces: usedTicketNonces });
      if (!verified.ok) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      boundConversation = verified.conversation || '';
    } else {
      const rawConv = parsedUrl.searchParams.get('conversation')?.trim() || '';
      boundConversation = VALID_VOICE_CONVERSATION_RE.test(rawConv) ? rawConv : '';
    }
    ws.handleUpgrade(req, socket, head, (client) => {
      client.isAlive = true;
      activeSessions.add(client);
      client.once('close', () => activeSessions.delete(client));
      client.on('pong', () => { client.isAlive = true; });
      client.on('message', () => { client.isAlive = true; });
      attachSession(client, config, adapters, { conversation: boundConversation });
    });
  });

  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(config.port, listenHost, () => {
      server.removeListener('error', reject);
      accept();
    });
  });

  const port = server.address().port;
  hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `${listenHost}:${port}`]);
  csp = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none';"
    + ` connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port} wss://127.0.0.1:${port} wss://localhost:${port}`;

  if (adapters.warmupStt) void adapters.warmupStt().catch(() => {});
  let closing;
  return {
    url: `http://${listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost}:${port}`,
    getActiveSessionCount: () => activeSessions.size,
    close() {
      if (!closing) {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        for (const client of ws.clients) client.terminate();
        closing = Promise.all([
          new Promise((accept) => ws.close(accept)),
          new Promise((accept) => server.close(accept)),
          adapters.close(),
        ]);
      }
      return closing;
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    loadLocalEnv();
    const config = readConfig(process.env, process.argv.includes('--mock'));
    const server = await startServer(config);
    console.log(`Live Voice Gateway listening on ${server.url}`);
    console.log(
      `STT: ${config.stt.provider ?? config.stt.mode} | `
      + `LLM: ${config.llm.provider ?? config.llm.mode} | `
      + `TTS: ${config.tts.provider ?? config.tts.mode}`,
    );
    const stop = () => void server.close().catch(() => {
      console.error('Failed to cleanly shut down server');
      process.exitCode = 1;
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    const detail = error instanceof ConfigError
      ? error.message
      : error?.code === 'EADDRINUSE'
        ? 'Port is already in use; change PORT in .env.'
        : `Startup failed: ${error?.message || error}`;
    console.error(detail);
    process.exitCode = 1;
  }
}
