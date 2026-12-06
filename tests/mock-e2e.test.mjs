import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const SERVER_PATH = fileURLToPath(new URL('../gateway/server.mjs', import.meta.url));

function startMockGateway() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH, '--mock'], {
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Timed out waiting for mock gateway.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 8000);

    const onData = (chunk) => {
      stdout += chunk.toString('utf8');
      const match = stdout.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/i);
      if (match) {
        clearTimeout(timer);
        resolve({ child, baseUrl: match[1] });
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Mock gateway exited prematurely (${code}).\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });
}

async function stopMockGateway(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
  });
  child.kill('SIGTERM');
  const timeout = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }, 3000);
  await exited;
  clearTimeout(timeout);
}

test('mock gateway serves /health, /, and /voice WebSocket handshake & control messages', async (t) => {
  const { child, baseUrl } = await startMockGateway();
  t.after(() => stopMockGateway(child));

  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(typeof healthJson.pid, 'number');
  assert.ok(healthJson.instanceId);

  const rootRes = await fetch(`${baseUrl}/`);
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.headers.get('content-type') || '', /text\/html/i);
  const html = await rootRes.text();
  assert.match(html, /Live Voice Gateway/i);

  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/voice`;
  const messages = await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const received = [];
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`WS interaction timed out. Received: ${JSON.stringify(received)}`));
    }, 5000);

    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(data.toString('utf8'));
      received.push(msg);
      if (msg.type === 'ready') {
        ws.send(JSON.stringify({
          type: 'vad:configure',
          revision: 1,
          vad: { startDb: -42, silenceMs: 440, bargeMs: 250, bandpass: false },
        }));
      } else if (msg.type === 'vad:configured') {
        clearTimeout(timer);
        ws.close(1000, 'test complete');
        resolve(received);
      }
    });
  });

  const ready = messages.find((m) => m.type === 'ready');
  assert.ok(ready);
  assert.deepEqual(ready.modes, { stt: 'mock', llm: 'mock', tts: 'mock' });
  const configured = messages.find((m) => m.type === 'vad:configured');
  assert.deepEqual(configured, { type: 'vad:configured', revision: 1 });
});
