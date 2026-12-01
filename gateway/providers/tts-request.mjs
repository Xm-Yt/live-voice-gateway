const token = /\{\{(text|voice|format|sample_rate|stream)\}\}/gu;

function mapStrings(value, map) {
  if (typeof value === 'string') return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)]));
  }
  return value;
}

export function parseTtsTemplate(raw) {
  const object = JSON.parse(raw);
  if (!object || typeof object !== 'object' || Array.isArray(object)) {
    throw new Error('Expected a JSON object');
  }
  let text = false;
  mapStrings(object, (value) => {
    if (value.includes('{{text}}')) text = true;
  });
  if (!text) throw new Error('Missing text placeholder');
  return object;
}

export function ttsRequest(config, text) {
  const values = {
    text,
    voice: config.voice,
    format: config.requestFormat,
    sample_rate: config.pcmRate,
    stream: config.httpMode !== 'sentence',
  };
  if (!config.template) {
    const { stream, ...request } = values;
    return stream ? request : { ...request, stream };
  }
  return mapStrings(config.template, (value) => {
    const exact = /^\{\{(text|voice|format|sample_rate|stream)\}\}$/u.exec(value);
    return exact ? values[exact[1]] ?? null : value.replace(token, (_, name) => String(values[name] ?? ''));
  });
}
