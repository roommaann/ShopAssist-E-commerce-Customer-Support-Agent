/**
 * Optional OpenAI-Compatible LLM Adapter for ReAct Step Planning & Synthesis
 *
 * When LLM_API_KEY is configured in environment variables, calls the configured
 * chat-completions endpoint (OpenAI, Groq, Gemini OpenAI-compat, or local Ollama)
 * with the versioned SYSTEM_PROMPT and formal TOOL_DEFINITIONS.
 * When offline or unconfigured, returns null so the deterministic ReAct planner runs cleanly.
 */

import { SYSTEM_PROMPT } from './prompts.js';
import { getPublicToolSchemas } from '../tools/registry.js';

export function isLlmConfigured() {
  return Boolean(process.env.LLM_API_KEY && process.env.LLM_API_KEY.trim());
}

export async function planNextReActStepWithLlm({
  userMessage,
  memorySnapshot,
  observations,
  stepIndex,
  maxSteps
}) {
  if (!isLlmConfigured()) {
    return null;
  }

  const baseUrl = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';

  const plannerContext = {
    stepIndex,
    maxSteps,
    availableTools: getPublicToolSchemas(),
    sessionMemory: {
      lastOrderId: memorySnapshot?.lastOrderId || null,
      lastSku: memorySnapshot?.lastSku || null,
      recentTurns: (memorySnapshot?.turns || []).slice(-3)
    },
    observationsSoFar: observations
  };

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.LLM_API_KEY}`
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content:
              `Plan exactly ONE next ReAct step in JSON: ` +
              `{"thought":"...","action":"call_tool|finish","toolName":"order_lookup|product_catalogue|return_policy_rag|request_refund|null","toolArgs":{},"finalAnswer":"string|null","stopReason":"GOAL_SATISFIED|PENDING_HUMAN_APPROVAL|ACCESS_DENIED"}.\n` +
              `Customer message: ${JSON.stringify(userMessage)}\nContext: ${JSON.stringify(plannerContext)}`
          }
        ]
      })
    });

    if (!res.ok) return null;
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) return null;
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || !parsed.action) return null;
    return {
      mode: 'llm',
      model,
      ...parsed
    };
  } catch {
    return null;
  }
}
