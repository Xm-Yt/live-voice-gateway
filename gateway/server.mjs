import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { ConfigError, isLoopbackHost, loadLocalEnv, readConfig } from './config.mjs';
import { loadVoicePlugins, makeAdapters } from './providers/index.mjs';
import { attachSession } from './session.mjs';

const VALID_VOICE_CONVERSATION_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const VALID_HOST_HEADER_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i;
const MAX_SPEAKER_JSON_BYTES = 5 * 1024 * 1024;
export const TICKET_SUBPROTOCOL_PREFIX = 'lvgticket.';

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function isSpeakerApiAuthorized(req, expectedToken) {
  if (!expectedToken) return false;
  const auth = String(req?.headers?.authorization ?? '').trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() || '';
  const headerToken = String(req?.headers?.['x-speaker-token'] ?? '').trim();
  const presented = bearer || headerToken;
  return constantTimeEquals(presented, expectedToken);
}

async function readJsonBody(req, maxBytes = MAX_SPEAKER_JSON_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw Object.assign(new Error('Empty JSON body'), { statusCode: 400 });
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    return parsed;
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

function pcmFromBase64Payload(audioBase64) {
  const buf = Buffer.from(String(audioBase64 ?? '').trim(), 'base64');
  if (!buf.length) throw Object.assign(new Error('Invalid audioBase64 payload'), { statusCode: 400 });
  // If RIFF header is present, strictly parse WAVE fmt + data chunks (require 16 kHz mono 16-bit PCM)
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'RIFF') {
    if (buf.length < 44 || buf.toString('ascii', 8, 12) !== 'WAVE') {
      throw Object.assign(new Error('Invalid RIFF/WAVE audio header'), { statusCode: 400 });
    }
    let fmt = null;
    let pcm = null;
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const tag = buf.toString('ascii', offset, offset + 4);
      const len = buf.readUInt32LE(offset + 4);
      const start = offset + 8;
      const end = start + len;
      if (end > buf.length) {
        throw Object.assign(new Error(`Truncated WAV ${tag.trim()} chunk`), { statusCode: 400 });
      }
      if (tag === 'fmt ') {
        if (len < 16) {
          throw Object.assign(new Error('Invalid WAV fmt chunk'), { statusCode: 400 });
        }
        const audioFormat = buf.readUInt16LE(start);
        const channels = buf.readUInt16LE(start + 2);
        const sampleRate = buf.readUInt32LE(start + 4);
        const blockAlign = buf.readUInt16LE(start + 12);
        const bitsPerSample = buf.readUInt16LE(start + 14);
        fmt = { audioFormat, channels, sampleRate, blockAlign, bitsPerSample };
      } else if (tag === 'data') {
        pcm = buf.subarray(start, end);
      }
      offset = end + (len % 2);
    }
    if (!fmt) {
      throw Object.assign(new Error('WAV audio missing fmt chunk'), { statusCode: 400 });
    }
    if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16 || fmt.sampleRate !== 16000 || fmt.channels !== 1) {
      throw Object.assign(
        new Error(
          `WAV audio must be 16000 Hz mono 16-bit PCM (got format=${fmt.audioFormat}, rate=${fmt.sampleRate}, channels=${fmt.channels}, bits=${fmt.bitsPerSample})`,
        ),
        { statusCode: 400 },
      );
    }
    if (fmt.blockAlign !== 2) {
      throw Object.assign(new Error('Invalid WAV block alignment for 16-bit mono PCM'), { statusCode: 400 });
    }
    if (!pcm || !pcm.length || pcm.length % 2 !== 0) {
      throw Object.assign(new Error('WAV data chunk must contain non-empty 16-bit PCM'), { statusCode: 400 });
    }
    return pcm;
  }
  if (buf.length % 2 !== 0) {
    throw Object.assign(new Error('PCM audio byte length must be even'), { statusCode: 400 });
  }
  return buf;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

export function extractVoiceWsTicket(req, parsedUrl) {
  const rawProto = req?.headers?.['sec-websocket-protocol'];
  const header = Array.isArray(rawProto) ? rawProto.join(',') : String(rawProto ?? '');
  if (header) {
    for (const part of header.split(',')) {
      const token = part.trim();
      if (token.startsWith(TICKET_SUBPROTOCOL_PREFIX)) {
        const ticket = token.slice(TICKET_SUBPROTOCOL_PREFIX.length).trim();
        if (ticket) return { ticket, subprotocol: token, source: 'subprotocol' };
      }
    }
  }
  const queryTicket = parsedUrl?.searchParams?.get('ticket')?.trim() || '';
  if (queryTicket) return { ticket: queryTicket, subprotocol: '', source: 'query' };
  return { ticket: '', subprotocol: '', source: 'none' };
}

export function verifyVoiceWsTicket(
  ticket,
  secret,
  { usedNonces = null, nowMs = Date.now(), conversationPattern = null } = {},
) {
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
  const conv = String(payload.conversation ?? '').trim();
  let customConvRe = null;
  if (conversationPattern instanceof RegExp) {
    customConvRe = conversationPattern;
  } else if (typeof conversationPattern === 'string' && conversationPattern.trim()) {
    customConvRe = new RegExp(conversationPattern.trim());
  }
  if (conv && (!VALID_VOICE_CONVERSATION_RE.test(conv) || (customConvRe && !customConvRe.test(conv)))) {
    return { ok: false, reason: 'invalid_conversation' };
  }
  if (usedNonces instanceof Map) {
    for (const [seenNonce, seenExp] of usedNonces.entries()) {
      if (!Number.isFinite(seenExp) || seenExp <= nowMs) usedNonces.delete(seenNonce);
    }
    if (usedNonces.has(nonce)) return { ok: false, reason: 'replayed_nonce' };
    usedNonces.set(nonce, exp);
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
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/voice-call.js': ['voice-call.js', 'text/javascript; charset=utf-8'],
  '/voice-call-worklet.js': ['voice-call-worklet.js', 'text/javascript; charset=utf-8'],
};

export async function startServer(config = readConfig()) {
  const files = new Map(Object.entries(ASSETS).map(([path, [name, type]]) => [
    path,
    { type, body: readFileSync(new URL(`../web-client/${name}`, import.meta.url)) },
  ]));
  const instanceId = String(config?.instanceId ?? process.env.VOICE_INSTANCE_ID ?? '').trim() || randomUUID();
  const listenHost = config.host || '127.0.0.1';
  const wsSecret = String(config?.wsSecret ?? process.env.VOICE_WS_SECRET ?? '').trim();
  const allowInsecureRemote = config?.allowInsecureRemote === true
    || /^(1|true)$/i.test(process.env.VOICE_ALLOW_INSECURE_REMOTE?.trim() || '');
  if (!isLoopbackHost(listenHost) && !wsSecret && !allowInsecureRemote) {
    throw new ConfigError(
      'Refusing to bind non-loopback HOST without VOICE_WS_SECRET (set VOICE_WS_SECRET or VOICE_ALLOW_INSECURE_REMOTE=1)',
    );
  }

  const configuredAllowedHosts = Array.isArray(config?.allowedHosts)
    ? config.allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    : String(process.env.VOICE_ALLOWED_HOSTS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
  const rawPublicOrigin = String(config?.publicOrigin ?? process.env.VOICE_PUBLIC_ORIGIN ?? '').trim();
  let publicOriginUrl = null;
  if (rawPublicOrigin) {
    try {
      const parsed = new URL(rawPublicOrigin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        publicOriginUrl = parsed;
      }
    } catch { /* validated in readConfig */ }
  }
  const strictProxyHostCheck = configuredAllowedHosts.length > 0 || Boolean(publicOriginUrl);
  const maxSessions = Number.isInteger(Number(config?.maxSessions)) && Number(config.maxSessions) > 0
    ? Number(config.maxSessions)
    : (Number.isInteger(Number(process.env.VOICE_MAX_SESSIONS)) && Number(process.env.VOICE_MAX_SESSIONS) > 0
      ? Number(process.env.VOICE_MAX_SESSIONS)
      : 8);

  const pluginList = [];
  for (const spec of [
    ...(Array.isArray(config?.plugins) ? config.plugins : []),
    ...(config?.llm?.plugin ? [config.llm.plugin] : []),
  ]) {
    const key = String(spec ?? '').trim();
    if (key && !pluginList.includes(key)) pluginList.push(key);
  }
  if (pluginList.length > 0) {
    await loadVoicePlugins(pluginList, { expectedLlmProvider: config?.llm?.provider || '' });
  }
  const rawConvPattern = String(config?.conversationPattern ?? '').trim();
  let customConvRe = null;
  if (rawConvPattern) {
    try {
      customConvRe = new RegExp(rawConvPattern);
    } catch {
      throw new ConfigError('VOICE_CONVERSATION_PATTERN must be a valid regular expression');
    }
  }
  const adapters = makeAdapters(config);
  let hosts;
  let csp;

  const isHostAllowed = (hostHeader) => {
    const normalized = String(hostHeader ?? '').trim().toLowerCase();
    if (!normalized || !VALID_HOST_HEADER_RE.test(normalized)) return false;
    if (!strictProxyHostCheck && (listenHost === '0.0.0.0' || listenHost === '::')) return true;
    return hosts.has(normalized);
  };

  const speakerApiToken = String(config?.speaker?.apiToken ?? '').trim()
    || (!config?.speaker ? String(process.env.SPEAKER_API_TOKEN ?? '').trim() : '')
    || wsSecret;

  async function handleSpeakersRequest(req, res, pathname) {
    if (!isSpeakerApiAuthorized(req, speakerApiToken)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    const store = adapters.speakerStore;
    if (pathname === '/speakers' || pathname === '/speakers/enroll') {
      if (req.method === 'GET' && pathname === '/speakers') {
        sendJson(res, 200, {
          ok: true,
          mode: config?.speaker?.mode ?? 'off',
          policy: config?.speaker?.policy ?? 'label',
          speakers: store.list(),
        });
        return;
      }
      if (req.method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
          return;
        }
        let embedding = body.embedding;
        if (!embedding && typeof body.audioBase64 === 'string' && body.audioBase64.trim()) {
          if (typeof adapters.extractSpeakerEmbedding !== 'function') {
            sendJson(res, 503, { ok: false, error: 'Speaker embedding extractor is disabled (SPEAKER_MODE=off)' });
            return;
          }
          try {
            const pcm = pcmFromBase64Payload(body.audioBase64);
            embedding = await adapters.extractSpeakerEmbedding(pcm, AbortSignal.timeout(15_000));
          } catch (error) {
            sendJson(res, error.statusCode || 400, { ok: false, error: error.message || 'Failed to extract speaker embedding' });
            return;
          }
        }
        try {
          const result = store.enroll({
            id: body.id,
            name: body.name,
            role: body.role || 'member',
            embedding,
          });
          sendJson(res, result.created ? 201 : 200, { ok: true, created: result.created, speaker: result.speaker });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error.message || 'Invalid speaker enrollment payload' });
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { Allow: pathname === '/speakers' ? 'GET, POST' : 'POST' });
      return;
    }

    if (pathname.startsWith('/speakers/')) {
      if (req.method !== 'DELETE') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { Allow: 'DELETE' });
        return;
      }
      let speakerId = '';
      try {
        speakerId = decodeURIComponent(pathname.slice('/speakers/'.length)).trim();
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid speaker id encoding' });
        return;
      }
      if (!speakerId || speakerId.includes('/')) {
        sendJson(res, 400, { ok: false, error: 'Invalid speaker id' });
        return;
      }
      const deleted = store.delete(speakerId);
      if (!deleted.deleted) {
        sendJson(res, 404, { ok: false, error: 'Speaker not found' });
        return;
      }
      sendJson(res, 200, { ok: true, deleted: true, id: deleted.id });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not Found' });
  }

  const server = createServer((req, res) => {
    if (!isHostAllowed(req.headers.host)) {
      res.writeHead(403).end();
      return;
    }
    const pathname = req.url.split('?')[0];
    if (pathname === '/speakers' || pathname.startsWith('/speakers/')) {
      void handleSpeakersRequest(req, res, pathname).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal Server Error' });
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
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
  const extraOrigins = Array.isArray(config?.allowedOrigins)
    ? config.allowedOrigins
    : (process.env.VOICE_ALLOWED_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter((raw) => {
          try {
            const u = new URL(raw);
            return u.protocol === 'http:' || u.protocol === 'https:';
          } catch {
            return false;
          }
        })
        .map((raw) => new URL(raw).origin);
  for (const origin of extraOrigins) {
    const clean = String(origin ?? '').trim().toLowerCase();
    if (clean) allowedOrigins.add(clean);
  }
  if (publicOriginUrl) allowedOrigins.add(publicOriginUrl.origin.toLowerCase());

  const ws = new WebSocketServer({
    noServer: true,
    maxPayload: 4096,
    perMessageDeflate: false,
    handleProtocols(protocols) {
      for (const proto of protocols) {
        if (typeof proto === 'string' && proto.startsWith(TICKET_SUBPROTOCOL_PREFIX)) {
          return proto;
        }
      }
      return false;
    },
  });
  const activeSessions = new Set();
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
    const normalizedHost = String(host ?? '').trim().toLowerCase();
    const origin = req.headers.origin;
    const normalizedOrigin = String(origin ?? '').trim().toLowerCase();
    const originAllowed = !normalizedOrigin
      || normalizedOrigin === `http://${normalizedHost}`
      || normalizedOrigin === `https://${normalizedHost}`
      || allowedOrigins.has(normalizedOrigin);
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, `http://${normalizedHost || '127.0.0.1'}`);
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    if (parsedUrl.pathname !== '/voice' || !isHostAllowed(host) || !originAllowed) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (activeSessions.size >= maxSessions) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    let boundConversation = '';
    let verifiedLeaseId = '';
    let ticketSource = 'none';
    if (wsSecret) {
      const { ticket, source } = extractVoiceWsTicket(req, parsedUrl);
      if (!ticket) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      const verified = verifyVoiceWsTicket(ticket, wsSecret, {
        usedNonces: usedTicketNonces,
        conversationPattern: customConvRe,
      });
      if (!verified.ok) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      boundConversation = verified.conversation || '';
      verifiedLeaseId = verified.leaseId || '';
      ticketSource = source;
    } else {
      const rawConv = parsedUrl.searchParams.get('conversation')?.trim() || '';
      if (rawConv) {
        if (!VALID_VOICE_CONVERSATION_RE.test(rawConv) || (customConvRe && !customConvRe.test(rawConv))) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        boundConversation = rawConv;
      }
    }
    ws.handleUpgrade(req, socket, head, (client) => {
      client.isAlive = true;
      activeSessions.add(client);
      client.once('close', () => activeSessions.delete(client));
      client.on('pong', () => { client.isAlive = true; });
      client.on('message', () => { client.isAlive = true; });
      attachSession(client, config, adapters, {
        conversation: boundConversation,
        ticketVerified: Boolean(wsSecret),
        leaseId: verifiedLeaseId,
        ticketSource,
      });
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
  const listenHostLower = listenHost.toLowerCase();
  const hostEntries = [
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    `${listenHostLower}:${port}`,
    ...configuredAllowedHosts,
  ];
  if (publicOriginUrl) {
    const pubHost = publicOriginUrl.host.toLowerCase();
    hostEntries.push(pubHost);
    if (!publicOriginUrl.port) {
      hostEntries.push(`${pubHost}:${publicOriginUrl.protocol === 'https:' ? 443 : 80}`);
    }
  }
  hosts = new Set(hostEntries);
  const connectSources = new Set([
    "'self'",
    `ws://127.0.0.1:${port}`,
    `ws://localhost:${port}`,
    `wss://127.0.0.1:${port}`,
    `wss://localhost:${port}`,
  ]);
  if (publicOriginUrl) {
    const wsProto = publicOriginUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    connectSources.add(`${wsProto}//${publicOriginUrl.host}`);
  }
  for (const allowedHost of configuredAllowedHosts) {
    connectSources.add(`ws://${allowedHost}`);
    connectSources.add(`wss://${allowedHost}`);
  }
  csp = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none';"
    + ` connect-src ${[...connectSources].join(' ')}`;

  if (adapters.warmupStt) void adapters.warmupStt().catch(() => {});
  if (adapters.warmupSpeaker) void adapters.warmupSpeaker().catch(() => {});
  if (adapters.warmupVad) void adapters.warmupVad().catch(() => {});
  let closing;
  return {
    url: `http://${listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost}:${port}`,
    speakerStore: adapters.speakerStore,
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
