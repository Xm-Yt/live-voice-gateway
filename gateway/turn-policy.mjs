// Only numeric samples leave the measurement layer. Missing samples count as failures.
export function summarize(samples) {
  const sorted = samples.filter(Number.isFinite).sort((a,b) => a-b);
  const percentile = p => sorted[Math.ceil(sorted.length*p)-1] ?? null;
  return {n:samples.length, p50:percentile(.5), p95:percentile(.95),
    failureRate:samples.length ? 1-sorted.length/samples.length : null};
}

export function endpointFrames(text) {
  const word = String(text).replace(/[。！？,.!?\s]+$/gu,'');
  if (/(我觉得|我想说|怎么说呢|…)$/.test(word)) return 60;
  if (/(因为|然后|但是|所以我)$/.test(word)) return 45;
  return word.length <= 16 && (/(几点了|可以吗|你觉得呢|吗)$/.test(word) || /[?？]$/.test(text)) ? 16 : 22;
}
