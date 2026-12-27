export const INTERRUPTION_MARK = '[Interrupted: remaining content was not spoken]';
export const INCOMPLETE_MARK = '[Playback incomplete: remaining content was not confirmed]';
export const TTS_FALLBACK_MARK = '[Audio unavailable: reply shown as text]';

export function heardSpokenParts(turn) {
  const playedSamples = Number(turn?.playedSamples || 0);
  const parts = Array.isArray(turn?.spoken) ? turn.spoken : [];
  const heard = [];
  for (const part of parts) {
    if (part?.complete === false || Number(part?.endSample) > playedSamples) break;
    heard.push(part);
  }
  return heard;
}

function formatSpeakerUserContent(text, speaker) {
  const clean = String(text ?? '');
  const name = speaker?.matched && speaker.speakerName ? String(speaker.speakerName).trim() : '';
  if (!name) return clean;
  const prefix = `[Speaker: ${name}] `;
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
}

export class ConversationHistory {
  entries = [];

  constructor(systemPrompt, limit, { speakerPrefix = true } = {}) {
    this.systemPrompt = systemPrompt;
    this.limit = limit;
    this.speakerPrefix = speakerPrefix !== false;
  }

  record(turn, interrupted = false, reason = '') {
    if (!this.limit || !turn?.user) return false;
    const effectiveReason = reason || (interrupted ? 'interrupted' : 'completed');
    const isUserInterrupted = effectiveReason === 'interrupted';
    const isCompleted = effectiveReason === 'completed';

    let assistant;
    if (isCompleted) {
      assistant = turn.assistant;
    } else if (effectiveReason === 'tts_fallback') {
      const displayed = String(turn.fullAssistant ?? turn.assistant ?? turn.draft ?? '').trim()
        || heardSpokenParts(turn).map(({ text }) => text).join(' ').trim();
      assistant = [displayed, TTS_FALLBACK_MARK].filter(Boolean).join('\n');
    } else {
      const heard = heardSpokenParts(turn)
        .map(({ text }) => text)
        .join(' ')
        .trim();
      const mark = isUserInterrupted ? INTERRUPTION_MARK : INCOMPLETE_MARK;
      assistant = [heard, mark].filter(Boolean).join('\n');
    }

    if (typeof assistant !== 'string') return false;
    const speaker = turn.speaker && typeof turn.speaker === 'object'
      ? {
          matched: Boolean(turn.speaker.matched),
          speakerId: turn.speaker.speakerId || 'unknown',
          speakerName: turn.speaker.speakerName || 'Unknown',
          role: turn.speaker.role || 'unknown',
          isOwner: Boolean(turn.speaker.isOwner),
        }
      : undefined;
    this.entries.push({
      turn: turn.id,
      user: turn.user,
      assistant,
      interrupted: isUserInterrupted,
      reason: effectiveReason,
      ...(speaker ? { speaker } : {}),
    });
    if (this.entries.length > this.limit) this.entries.shift();
    return true;
  }

  messages(user, speaker = null) {
    const formatUser = (text, spk) => (this.speakerPrefix ? formatSpeakerUserContent(text, spk) : String(text ?? ''));
    const messages = [{ role: 'system', content: this.systemPrompt }];
    for (const entry of this.entries) {
      messages.push(
        { role: 'user', content: formatUser(entry.user, entry.speaker) },
        { role: 'assistant', content: entry.assistant },
      );
    }
    messages.push({ role: 'user', content: formatUser(user, speaker) });
    return messages;
  }

  clear() {
    this.entries.length = 0;
  }
}
