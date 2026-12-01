export const INTERRUPTION_MARK = '[Interrupted: remaining content was not spoken]';

export class ConversationHistory {
  entries = [];

  constructor(systemPrompt, limit) {
    this.systemPrompt = systemPrompt;
    this.limit = limit;
  }

  record(turn, interrupted = false) {
    if (!this.limit || !turn.user) return false;
    const heard = interrupted
      ? turn.spoken
          .filter(({ endSample }) => endSample <= turn.playedSamples)
          .map(({ text }) => text)
          .join(' ')
      : '';
    const assistant = interrupted ? [heard, INTERRUPTION_MARK].filter(Boolean).join('\n') : turn.assistant;
    if (typeof assistant !== 'string') return false;
    this.entries.push({ turn: turn.id, user: turn.user, assistant, interrupted });
    if (this.entries.length > this.limit) this.entries.shift();
    return true;
  }

  messages(user) {
    const messages = [{ role: 'system', content: this.systemPrompt }];
    for (const entry of this.entries) {
      messages.push({ role: 'user', content: entry.user }, { role: 'assistant', content: entry.assistant });
    }
    messages.push({ role: 'user', content: user });
    return messages;
  }

  clear() {
    this.entries.length = 0;
  }
}
