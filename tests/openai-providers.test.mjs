import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { ConfigError, readConfig, readProviderConfig } from '../gateway/config.mjs';
import { makeAdapters, ProviderError, wavFromPcm } from '../gateway/providers/index.mjs';

async function startMockServer(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function readBodyBuffer(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('readProviderConfig parses STT_PROVIDER=openai and TTS_PROVIDER=openai with fallbacks and key guard', () => {
  const sttCfg = readProviderConfig('stt', {
    STT_PROVIDER: 'openai',
    OPENAI_API_KEY: 'test-key-stt',
    OPENAI_BASE_URL: 'https://example.test/v1',
    STT_LANGUAGE: 'zh',
  });
  assert.equal(sttCfg.provider, 'openai');
  assert.equal(sttCfg.mode, 'openai');
  assert.equal(sttCfg.key, 'test-key-stt');
  assert.equal(sttCfg.model, 'whisper-1');
  assert.equal(sttCfg.language, 'zh');
  assert.equal(sttCfg.url.href, 'https://example.test/v1/audio/transcriptions');

  const ttsCfg = readProviderConfig('tts', {
    TTS_PROVIDER: 'openai',
    LLM_API_KEY: 'test-key-tts',
  });
  assert.equal(ttsCfg.provider, 'openai');
  assert.equal(ttsCfg.mode, 'http');
  assert.equal(ttsCfg.key, 'test-key-tts');
  assert.equal(ttsCfg.model, 'gpt-4o-mini-tts');
  assert.equal(ttsCfg.voice, 'alloy');
  assert.equal(ttsCfg.url.href, 'https://api.openai.com/v1/audio/speech');

  assert.throws(
    () => readProviderConfig('stt', { STT_PROVIDER: 'openai' }),
    ConfigError,
  );
  assert.throws(
    () => readProviderConfig('tts', { TTS_PROVIDER: 'openai' }),
    ConfigError,
  );
});

test('openai-stt sends valid WAV multipart/form-data, parses text, and maps HTTP/timeout errors', async () => {
  let captured = null;
  let behavior = 'ok';

  const server = await startMockServer(async (req, res) => {
    const body = await readBodyBuffer(req);
    captured = {
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      contentType: req.headers['content-type'] || '',
      body,
    };

    if (behavior === 'http-401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
      return;
    }
    if (behavior === 'timeout') {
      await new Promise((r) => setTimeout(r, 350));
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'late' }));
      }
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: '  你好，语音网关  ' }));
  });

  try {
    const config = readConfig({
      STT_PROVIDER: 'openai',
      STT_BASE_URL: server.baseUrl,
      STT_API_KEY: 'test-stt-secret',
      STT_MODEL: 'whisper-1',
      STT_LANGUAGE: 'zh',
      STT_TIMEOUT_MS: '150',
      LLM_MODE: 'mock',
      TTS_MODE: 'mock',
    });

    const adapters = makeAdapters(config);
    const pcm = Buffer.alloc(320, 1);
    let firstByteCalled = false;
    const text = await adapters.transcribe(pcm, new AbortController().signal, () => {
      firstByteCalled = true;
    });

    assert.equal(text, '你好，语音网关');
    assert.equal(firstByteCalled, true);
    assert.equal(captured.method, 'POST');
    assert.equal(captured.url, '/v1/audio/transcriptions');
    assert.equal(captured.auth, 'Bearer test-stt-secret');
    assert.match(captured.contentType, /^multipart\/form-data;/);
    assert.ok(captured.body.includes(Buffer.from('RIFF')));
    assert.ok(captured.body.includes(Buffer.from('WAVEfmt ')));
    assert.ok(captured.body.includes(Buffer.from('whisper-1')));
    assert.ok(captured.body.includes(Buffer.from('zh')));

    behavior = 'http-401';
    await assert.rejects(
      () => adapters.transcribe(pcm, new AbortController().signal),
      (err) => err instanceof ProviderError && err.kind === 'http' && err.httpStatus === 401,
    );

    behavior = 'timeout';
    await assert.rejects(
      () => adapters.transcribe(pcm, new AbortController().signal),
      (err) => err instanceof ProviderError && err.kind === 'timeout',
    );
  } finally {
    await server.close();
  }
});

test('openai-tts sends JSON speech request, normalizes WAV to 24 kHz mono PCM, and maps errors', async () => {
  let captured = null;
  let behavior = 'ok';
  const inputPcm16k = Buffer.alloc(640);
  for (let i = 0; i < 320; i += 1) {
    inputPcm16k.writeInt16LE(Math.round(4000 * Math.sin((2 * Math.PI * 440 * i) / 16000)), i * 2);
  }
  const wavPayload = wavFromPcm(inputPcm16k, 16000);

  const server = await startMockServer(async (req, res) => {
    const raw = await readBodyBuffer(req);
    captured = {
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      json: JSON.parse(raw.toString('utf8')),
    };

    if (behavior === 'http-500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'server error' }));
      return;
    }
    if (behavior === 'timeout') {
      await new Promise((r) => setTimeout(r, 350));
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        res.end(wavPayload);
      }
      return;
    }

    res.writeHead(200, { 'Content-Type': 'audio/wav' });
    res.end(wavPayload);
  });

  try {
    const config = readConfig({
      STT_MODE: 'mock',
      LLM_MODE: 'mock',
      TTS_PROVIDER: 'openai',
      TTS_BASE_URL: server.baseUrl,
      TTS_API_KEY: 'test-tts-secret',
      TTS_MODEL: 'gpt-4o-mini-tts',
      TTS_VOICE: 'nova',
      TTS_TIMEOUT_MS: '150',
    });

    const adapters = makeAdapters(config);
    let observedFormat = null;
    const chunks = [];
    for await (const chunk of adapters.synthesize('Hello voice!', new AbortController().signal, {
      format: (fmt) => {
        observedFormat = fmt;
      },
    })) {
      chunks.push(chunk);
    }

    const outPcm = Buffer.concat(chunks);
    assert.equal(captured.method, 'POST');
    assert.equal(captured.url, '/v1/audio/speech');
    assert.equal(captured.auth, 'Bearer test-tts-secret');
    assert.deepEqual(captured.json, {
      model: 'gpt-4o-mini-tts',
      input: 'Hello voice!',
      voice: 'nova',
      response_format: 'wav',
    });
    assert.equal(observedFormat?.container, 'WAV');
    assert.equal(observedFormat?.sampleRate, 16000);
    // 320 samples at 16 kHz (20 ms) resampled to 24 kHz = ~480 samples (960 bytes)
    assert.ok(outPcm.length >= 900 && outPcm.length % 2 === 0);

    behavior = 'http-500';
    await assert.rejects(async () => {
      for await (const _ of adapters.synthesize('Fail test', new AbortController().signal)) { /* drain */ }
    }, (err) => err instanceof ProviderError && err.kind === 'http' && err.httpStatus === 500);

    behavior = 'timeout';
    await assert.rejects(async () => {
      for await (const _ of adapters.synthesize('Slow test', new AbortController().signal)) { /* drain */ }
    }, (err) => err instanceof ProviderError && err.kind === 'timeout');
  } finally {
    await server.close();
  }
});
