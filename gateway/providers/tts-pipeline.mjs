import { addAbortSignal, Readable } from 'node:stream';

// Admit at most width jobs, prefetch with bounded stream buffers, and consume
// in admission order. Leaving early aborts both the input queue and live jobs.
export async function* orderedSpeech(sentences, synthesize, width, parentSignal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, parentSignal]);
  const input = addAbortSignal(signal, sentences);
  const ready = addAbortSignal(signal, new Readable({ objectMode: true, read() {} }));
  ready.on('error', () => {});
  const jobs = new Set();
  let releaseSlot;
  const enqueue = (async () => {
    try {
      for await (const text of input) {
        if (jobs.size >= width) await new Promise((resolve) => { releaseSlot = resolve; });
        signal.throwIfAborted();
        const audio = addAbortSignal(signal, Readable.from(synthesize(text, signal), {
          objectMode: false,
          highWaterMark: 48 * 1024,
        }));
        audio.on('error', () => {});
        jobs.add(audio);
        audio.read(0);
        ready.push({ text, audio });
      }
      ready.push(null);
    } catch (error) {
      ready.destroy(error);
    }
  })();

  try {
    for await (const job of ready) {
      yield job;
      jobs.delete(job.audio);
      releaseSlot?.();
      releaseSlot = undefined;
    }
  } finally {
    controller.abort();
    releaseSlot?.();
    await enqueue;
  }
}
