// Final-transcript noise filter.
//
// Streaming ASR (SenseVoice, Whisper, ...) occasionally emits punctuation-only
// output, event tags, or short hallucinated characters from background noise.
// Such results are not user turns: they should not reach the LLM or history.
// Real short replies are kept, e.g. Chinese "好" / "嗯" / "要" / "不" and
// English "ok" / "no" / "hi" / "I".

// SenseVoice rich tags (<|zh|>, <|HAPPY|>, <|Speech|>, ...) and Whisper-style
// bracketed / parenthesised event annotations ([BLANK_AUDIO], (music), （音楽）, 【笑声】).
const SENSEVOICE_TAG = /<\|[^|<>]*\|>/gu;
const EVENT_TAG = /\[[^\[\]\n]{0,40}\]|\([^()\n]{0,40}\)|（[^（）\n]{0,40}）|【[^【】\n]{0,40}】/gu;
const MEANINGFUL = /[\p{Script=Han}\p{Script=Latin}\p{N}]/u;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const SHORT_FOREIGN_NOISE_MAX = 3;

/**
 * Normalize a final STT transcript and drop noise-only results.
 * Returns the cleaned text, or '' when the transcript should be treated as empty.
 * With { enabled: false } the input is returned unchanged.
 */
export function filterFinalTranscript(text, { enabled = true } = {}) {
  if (!enabled) return text;
  if (typeof text !== 'string') return '';
  const cleaned = text.replace(SENSEVOICE_TAG, ' ').replace(EVENT_TAG, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return '';

  const chars = [...cleaned];
  const hasMeaningful = chars.some((char) => MEANINGFUL.test(char));
  if (!hasMeaningful) {
    const letters = chars.filter((char) => LETTER_OR_NUMBER.test(char));
    // Pure punctuation, symbols, emoji or whitespace.
    if (letters.length === 0) return '';
    // Short stray output in another script (Kana, Hangul, Cyrillic, ...).
    if (letters.length <= SHORT_FOREIGN_NOISE_MAX) return '';
    return cleaned;
  }

  // A lone Latin letter ("a", "m", ...) is treated as noise, except "I".
  const core = chars.filter((char) => LETTER_OR_NUMBER.test(char)).join('');
  if (/^[A-Za-z]$/u.test(core) && core !== 'I') return '';
  return cleaned;
}
