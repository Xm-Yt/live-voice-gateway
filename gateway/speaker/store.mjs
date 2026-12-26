import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const DEFAULT_SPEAKER_STORE_PATH = resolve(ROOT, 'data', 'speakers.json');
export const VALID_SPEAKER_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const VALID_SPEAKER_ROLES = new Set(['owner', 'member', 'guest']);
const MIN_DIM = 8;
const MAX_DIM = 4096;

export function l2Normalize(vector) {
  if (!Array.isArray(vector) && !ArrayBuffer.isView(vector)) {
    throw new TypeError('Embedding must be a numeric array');
  }
  const len = vector.length;
  if (!Number.isInteger(len) || len < MIN_DIM || len > MAX_DIM) {
    throw new RangeError(`Embedding dimension must be between ${MIN_DIM} and ${MAX_DIM}`);
  }
  const values = new Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = Number(vector[i]);
    if (!Number.isFinite(v)) {
      throw new TypeError('Embedding contains non-finite numbers');
    }
    values[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!(norm > 0) || !Number.isFinite(norm)) {
    throw new RangeError('Embedding L2 norm must be positive');
  }
  for (let i = 0; i < len; i += 1) {
    values[i] = values[i] / norm;
  }
  return values;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return -1;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!(denom > 0) || !Number.isFinite(denom)) return -1;
  return Math.max(-1, Math.min(1, dot / denom));
}

export function updateCentroid(currentCentroid, sampleCount, newEmbedding) {
  const next = l2Normalize(newEmbedding);
  if (!Array.isArray(currentCentroid) || sampleCount <= 0) {
    return next;
  }
  if (currentCentroid.length !== next.length) {
    throw new RangeError(`Embedding dimension mismatch: expected ${currentCentroid.length}, got ${next.length}`);
  }
  const blended = new Array(next.length);
  for (let i = 0; i < next.length; i += 1) {
    blended[i] = (currentCentroid[i] * sampleCount + next[i]) / (sampleCount + 1);
  }
  return l2Normalize(blended);
}

function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function toSummary(record, includeCentroid = false) {
  return {
    id: record.id,
    name: record.name,
    role: record.role,
    dim: record.dim,
    samples: record.samples,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(includeCentroid ? { centroid: [...record.centroid] } : {}),
  };
}

export class SpeakerStore {
  #filePath;
  #speakers = new Map();

  constructor(filePath = DEFAULT_SPEAKER_STORE_PATH) {
    this.#filePath = resolve(String(filePath || DEFAULT_SPEAKER_STORE_PATH));
    this.#load();
  }

  get filePath() {
    return this.#filePath;
  }

  #load() {
    this.#speakers.clear();
    if (!existsSync(this.#filePath)) return;
    const text = readFileSync(this.#filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`Speaker store ${this.#filePath} is not valid JSON (${error.message}); fix or remove the file manually`, { cause: error });
    }
    const items = Array.isArray(parsed?.speakers) ? parsed.speakers : [];
    for (const item of items) {
      const id = String(item?.id ?? '').trim();
      const name = String(item?.name ?? '').trim();
      const role = VALID_SPEAKER_ROLES.has(item?.role) ? item.role : 'member';
      if (!VALID_SPEAKER_ID_RE.test(id) || !name) continue;
      let centroid;
      try {
        centroid = l2Normalize(item.centroid);
      } catch {
        continue;
      }
      const samples = Number.isInteger(item?.samples) && item.samples > 0 ? item.samples : 1;
      const now = Date.now();
      this.#speakers.set(id, {
        id,
        name: name.slice(0, 80),
        role,
        dim: centroid.length,
        samples,
        centroid,
        createdAt: Number.isFinite(Number(item?.createdAt)) ? Math.round(Number(item.createdAt)) : now,
        updatedAt: Number.isFinite(Number(item?.updatedAt)) ? Math.round(Number(item.updatedAt)) : now,
      });
    }
  }

  #save() {
    const payload = {
      version: 1,
      updatedAt: Date.now(),
      speakers: [...this.#speakers.values()].map((record) => ({
        id: record.id,
        name: record.name,
        role: record.role,
        dim: record.dim,
        samples: record.samples,
        centroid: record.centroid,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      })),
    };
    atomicWriteJson(this.#filePath, payload);
  }

  list({ includeCentroid = false } = {}) {
    return [...this.#speakers.values()].map((record) => toSummary(record, includeCentroid));
  }

  get(id, { includeCentroid = false } = {}) {
    const key = String(id ?? '').trim();
    const record = this.#speakers.get(key);
    return record ? toSummary(record, includeCentroid) : null;
  }

  enroll({ id, name, role = 'member', embedding }) {
    const cleanId = String(id ?? '').trim();
    if (!VALID_SPEAKER_ID_RE.test(cleanId)) {
      throw new RangeError('Invalid speaker id (allowed: 1-64 chars of A-Za-z0-9._:-)');
    }
    const cleanName = String(name ?? '').trim().slice(0, 80);
    if (!cleanName) {
      throw new RangeError('Speaker name is required');
    }
    const cleanRole = String(role || 'member').trim().toLowerCase();
    if (!VALID_SPEAKER_ROLES.has(cleanRole)) {
      throw new RangeError('Speaker role must be one of: owner, member, guest');
    }
    const normalized = l2Normalize(embedding);
    const now = Date.now();
    const existing = this.#speakers.get(cleanId);
    let record;
    let created = false;
    if (existing) {
      const centroid = updateCentroid(existing.centroid, existing.samples, normalized);
      record = {
        ...existing,
        name: cleanName,
        role: cleanRole,
        dim: centroid.length,
        samples: existing.samples + 1,
        centroid,
        updatedAt: now,
      };
    } else {
      created = true;
      record = {
        id: cleanId,
        name: cleanName,
        role: cleanRole,
        dim: normalized.length,
        samples: 1,
        centroid: normalized,
        createdAt: now,
        updatedAt: now,
      };
    }
    this.#speakers.set(cleanId, record);
    this.#save();
    return { created, speaker: toSummary(record, false) };
  }

  delete(id) {
    const key = String(id ?? '').trim();
    if (!VALID_SPEAKER_ID_RE.test(key)) {
      return { deleted: false, id: key };
    }
    const existed = this.#speakers.delete(key);
    if (existed) this.#save();
    return { deleted: existed, id: key };
  }

  match(embedding, threshold = 0.65) {
    const query = l2Normalize(embedding);
    const cutoff = Number.isFinite(Number(threshold)) ? Number(threshold) : 0.65;
    let best = null;
    let bestScore = -1;
    for (const record of this.#speakers.values()) {
      if (record.dim !== query.length) continue;
      const score = cosineSimilarity(query, record.centroid);
      if (score > bestScore) {
        bestScore = score;
        best = record;
      }
    }
    const roundedScore = best ? Math.round(bestScore * 10000) / 10000 : null;
    if (best && bestScore >= cutoff) {
      return {
        status: 'identified',
        matched: true,
        speakerId: best.id,
        speakerName: best.name,
        role: best.role,
        isOwner: best.role === 'owner',
        score: roundedScore,
        threshold: cutoff,
      };
    }
    return {
      status: 'unknown',
      matched: false,
      speakerId: 'unknown',
      speakerName: 'Unknown',
      role: 'unknown',
      isOwner: false,
      score: roundedScore,
      threshold: cutoff,
    };
  }
}
