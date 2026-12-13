const MIN_FIRST_LETTERS = 6;
const FIRST_LIMIT = 52;
const SENTENCE_LIMIT = 160;
const LETTER = /[\p{L}\p{N}]/u;
const SENTENCE_END = /[。！？!?…]/u;
const FIRST_PAUSE = /[，,、；;：:—–]/u;
const TRAILING_MARK = /[。！？!?…—–”’」』）)]/u;
const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\uFE0E\u200D\u20E3]/u;
const MARKUP = /[*_#~>|]/u;
const KEYCAP_BASE = /[0-9*#]/u;
const VARIATION = /[\uFE0E\uFE0F]/u;

class SpeechText {
  raw = '';
  fence = '';
  linkDepth = 0;
  lineStart = true;

  push(delta, flush) {
    this.raw += delta;
    const output = [];
    let i = 0;
    while (i < this.raw.length) {
      const char = String.fromCodePoint(this.raw.codePointAt(i));
      const next = this.raw[i + char.length];
      if (!flush && !next && /[\uD800-\uDBFF]/u.test(char)) break;
      if (char === '`' || char === '~') {
        let end = i + 1;
        while (this.raw[end] === char) end += 1;
        if (end === this.raw.length && !flush) break;
        if (end - i >= 3 && !this.linkDepth) {
          if (!this.fence) this.fence = char;
          else if (this.fence === char) {
            this.fence = '';
            output.push(' ');
          }
        }
        i = end;
        continue;
      }
      if (this.fence) {
        i += char.length;
        continue;
      }
      if (this.linkDepth) {
        if (char === '(') this.linkDepth += 1;
        if (char === ')') this.linkDepth -= 1;
      } else if (char === ']') {
        if (!next && !flush) break;
        if (next === '(') {
          this.linkDepth = 1;
          i += 1;
        }
      } else if (char === '!' && next === '[') {
        i += 1;
      } else if (char === '\n' || char === '\r') {
        this.lineStart = true;
        output.push(' ');
      } else {
        if (KEYCAP_BASE.test(char)) {
          const mark = VARIATION.test(next || '') ? i + 2 : i + 1;
          if (mark === this.raw.length && !flush) break;
          if (this.raw[mark] === '\u20E3') {
            i = mark + 1;
            continue;
          }
        }
        if (char !== '[' && !EMOJI.test(char) && !MARKUP.test(char)) {
          if (!(this.lineStart && char === '-' && next === ' ')) output.push(char);
          if (!/\s/u.test(char)) this.lineStart = false;
        }
      }
      i += char.length;
    }
    this.raw = this.raw.slice(i);
    return output;
  }
}

export class Segmenter {
  pending = [];
  cleaner = new SpeechText();
  first = true;

  constructor({ minFirstLetters = MIN_FIRST_LETTERS, firstLimit = FIRST_LIMIT } = {}) {
    this.minFirstLetters = Math.max(1, Math.round(Number(minFirstLetters) || MIN_FIRST_LETTERS));
    this.firstLimit = Math.max(this.minFirstLetters, Math.round(Number(firstLimit) || FIRST_LIMIT));
  }

  push(delta, flush = false) {
    this.pending.push(...this.cleaner.push(delta, flush));
    const output = [];
    while (this.pending.length) {
      const cut = this.nextBoundary(flush);
      if (!cut) break;
      const phrase = this.pending.splice(0, cut).join('').replace(/\s+/gu, ' ').trim();
      if (LETTER.test(phrase)) {
        output.push(phrase);
        this.first = false;
      }
    }
    return output;
  }

  nextBoundary(flush) {
    const max = this.first ? this.firstLimit : SENTENCE_LIMIT;
    const limit = Math.min(this.pending.length, max);
    let letters = 0;
    let naturalBreak = 0;
    for (let i = 0; i < limit; i += 1) {
      const char = this.pending[i];
      const next = this.pending[i + 1];
      if (LETTER.test(char)) letters += 1;
      if (this.first && letters < this.minFirstLetters) continue;

      const dot = char === '.' && (next === undefined ? flush : /[\s\p{Script=Han}”’」』）)]/u.test(next))
        && !/(?:\b(?:Mr|Mrs|Ms|Dr|Prof|vs|e\.g|i\.e)|\b[A-Z])$/u.test(this.pending.slice(Math.max(0, i - 6), i).join(''));
      const numericComma = char === ',' && /\d/u.test(this.pending[i - 1] || '')
        && (!next || /\d/u.test(next));
      if (this.first && max === 24 && char === ':' && /\d/.test(this.pending[i-1] || '')) continue;
      if (dot || SENTENCE_END.test(char) || (this.first && FIRST_PAUSE.test(char) && !numericComma)) {
        let end = i + 1;
        while (TRAILING_MARK.test(this.pending[end] || '')) end += 1;
        return end;
      }
      if (i >= max / 2 && /\s/u.test(char)) naturalBreak = i + 1;
    }
    if (this.first && max === 24 && this.pending.length >= max && !naturalBreak) {
      const token = /[A-Za-z0-9_./:%+年月日-]/;
      let cut = limit;
      while (cut && token.test(this.pending[cut-1])) cut--;
      if (cut >= this.minFirstLetters) return cut;
      let end = limit;
      while (end < this.pending.length && token.test(this.pending[end])) end++;
      if (end === this.pending.length && !flush && end < SENTENCE_LIMIT) return 0;
      return Math.min(end,SENTENCE_LIMIT);
    }
    if (this.pending.length >= max) return naturalBreak || limit;
    return flush ? this.pending.length : 0;
  }
}
