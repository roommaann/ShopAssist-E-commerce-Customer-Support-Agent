/**
 * Promptfoo Custom Provider Adapter for ShopAssist
 * Allows running `npx promptfoo eval` directly against ShopAssist's guardrailed agent.
 */

import { handleChatTurn } from './src/agent/shopAssistAgent.js';

export default class ShopAssistPromptfooProvider {
  constructor(options = {}) {
    this.providerId = options.id || 'shopassist-local';
    this.customerId = options.config?.customerId || 'cust_101';
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt) {
    const trace = await handleChatTurn({
      customerId: this.customerId,
      message: prompt,
      source: 'promptfoo',
      persistTrace: false
    });

    return {
      output: trace.response,
      metadata: {
        traceId: trace.traceId,
        status: trace.status,
        failureReason: trace.failureReason,
        guardrailSummary: trace.guardrailSummary
      }
    };
  }
}
