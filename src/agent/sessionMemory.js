/**
 * Customer-Scoped Short-Term Session Memory
 * Stores multi-turn conversation history and entity context (lastOrderId, lastSku)
 * strictly isolated by (customerId, sessionId).
 * Never shares memory across different customers.
 */

const MAX_TURNS_PER_SESSION = 10;

class SessionMemoryStore {
  constructor() {
    this.sessions = new Map();
  }

  _key(customerId, sessionId = 'default') {
    return `${customerId}::${sessionId || 'default'}`;
  }

  getSession(customerId, sessionId = 'default') {
    const key = this._key(customerId, sessionId);
    if (!this.sessions.has(key)) {
      this.sessions.set(key, {
        customerId,
        sessionId: sessionId || 'default',
        turns: [],
        lastOrderId: null,
        lastSku: null,
        lastIntent: null,
        updatedAt: new Date().toISOString()
      });
    }
    return this.sessions.get(key);
  }

  recordTurn(customerId, sessionId, { userMessage, assistantReply, orderId, sku, intent }) {
    const sess = this.getSession(customerId, sessionId);
    sess.turns.push({
      timestamp: new Date().toISOString(),
      userMessage,
      assistantReply: String(assistantReply || '').slice(0, 350)
    });
    if (sess.turns.length > MAX_TURNS_PER_SESSION) {
      sess.turns.shift();
    }
    if (orderId) sess.lastOrderId = orderId;
    if (sku) sess.lastSku = sku;
    if (intent) sess.lastIntent = intent;
    sess.updatedAt = new Date().toISOString();
    return sess;
  }

  clearCustomerSessions(customerId) {
    for (const key of this.sessions.keys()) {
      if (key.startsWith(`${customerId}::`)) {
        this.sessions.delete(key);
      }
    }
  }

  resetAll() {
    this.sessions.clear();
  }
}

export const sessionMemory = new SessionMemoryStore();
export { SessionMemoryStore };
