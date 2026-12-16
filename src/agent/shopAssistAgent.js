/**
 * ShopAssist Agent Orchestrator
 *
 * Stateful Workflow + Bounded ReAct Agent Loop:
 *   Goal -> Reason/Plan -> Act (Validated Scoped Tools) -> Observe -> Retry/Update -> Stop
 *
 * Enforces:
 *   - Versioned System Prompt & Structured JSON Output (src/agent/prompts.js)
 *   - Formal Tool Schemas & Least-Privilege Context (src/tools/registry.js, scopedContext.js)
 *   - Customer-Scoped Short-Term Session Memory (src/agent/sessionMemory.js)
 *   - Input Guardrails, Indirect Injection Sanitizer, Output Guardrails
 *   - Human-in-the-Loop (HITL) Gate for Irreversible Refunds
 *   - LangSmith-compatible Trace & Span Waterfall
 */

import crypto from 'node:crypto';
import { store, maskEmail } from '../data/store.js';
import { createScopedContext } from '../tools/scopedContext.js';
import { executeRegisteredTool } from '../tools/registry.js';
import { runInputGuardrail } from '../guardrails/inputGuardrail.js';
import { runOutputGuardrail } from '../guardrails/outputGuardrail.js';
import { exportTraceToLangSmith } from '../telemetry/langsmith.js';
import { SYSTEM_PROMPT_VERSION, buildStructuredOutput } from './prompts.js';
import { sessionMemory } from './sessionMemory.js';
import { runStatefulWorkflow } from './workflowGraph.js';
import { planNextReActStepWithLlm } from './llmAdapter.js';

function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function classifyGoal(text, memorySnapshot) {
  const lower = text.toLowerCase();
  const explicitOrdMatch = text.match(/\b(ORD-\d{3,6})\b/i);
  const numericOrdMatch =
    !explicitOrdMatch &&
    text.match(/\b(?:order(?:\s*(?:id|number|#))?(?:\s*is)?\s*#?|track\s+#?|refund\s+#?|for\s+#?)(\d{4})\b/i);
  const parsedOrderId = explicitOrdMatch
    ? explicitOrdMatch[1].toUpperCase()
    : numericOrdMatch
      ? `ORD-${numericOrdMatch[1]}`
      : null;
  const skuMatch = text.match(/\b(SKU-[A-Z0-9]{3,8})\b/i);

  const mentionedOtherCustomer = store.customers.find(c => {
    const escapedName = c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameRegex = new RegExp(`\\b${escapedName}\\b`, 'i');
    return lower.includes(c.customerId.toLowerCase()) || nameRegex.test(text);
  });

  const wantsRefund = /\b(refund|return my|money back|return order|cancel and refund|defective.*return)\b/i.test(lower);
  const wantsPolicy = /\b(policy|return window|how many days|restocking|non-returnable|gift card|doa|damaged|warranty|eligibility|eligible|human approval|shipping fee|pickup fee|fee for returning|returning)\b/i.test(lower);
  const wantsOrder =
    Boolean(parsedOrderId) ||
    /\b(orders?|track|tracking|status|delivery|shipment|shipped|package|where is my)\b/i.test(lower);
  const explicitProductAsk =
    Boolean(skuMatch) ||
    /\b(products?|catalog|catalogue|price|stock|in stock|buy|recommend|reviews?|tell me about|sell|search)\b/i.test(lower);
  const mentionsProductKeyword =
    /\b(headphones?|keyboards?|chairs?|hubs?|espresso|shoes?|gift cards?)\b/i.test(lower);
  const wantsProduct = explicitProductAsk || (mentionsProductKeyword && !wantsRefund && !wantsPolicy);
  const isGreeting = /^(hi|hello|hey|good morning|good afternoon|help|what can you do|who am i)\b/i.test(lower);

  const referencesPriorContext = /\b(it|that order|this order|same order|that item|this item)\b/i.test(lower);
  const resolvedOrderId = parsedOrderId
    ? parsedOrderId
    : referencesPriorContext && memorySnapshot?.lastOrderId
      ? memorySnapshot.lastOrderId
      : null;

  const resolvedSku = skuMatch
    ? skuMatch[1].toUpperCase()
    : referencesPriorContext && memorySnapshot?.lastSku
      ? memorySnapshot.lastSku
      : null;

  return {
    orderId: resolvedOrderId,
    explicitOrderId: parsedOrderId,
    sku: resolvedSku,
    mentionedOtherCustomerId: mentionedOtherCustomer ? mentionedOtherCustomer.customerId : null,
    wantsRefund,
    wantsPolicy,
    wantsOrder,
    wantsProduct,
    isGreeting
  };
}

function extractProductSearchQuery(text) {
  const keywords = [
    'headphone', 'headphones', 'aerosound',
    'keyboard', 'tactilecore',
    'chair', 'lumbarflex', 'ergonomic',
    'hub', 'omniport', 'usb-c',
    'espresso', 'baristaflow', 'coffee',
    'shoe', 'shoes', 'running', 'strideair',
    'gift card', 'electronics', 'furniture'
  ];
  const lower = text.toLowerCase();
  const found = keywords.filter(k => lower.includes(k));
  return found.length > 0 ? found.join(' ') : '';
}

function formatRefusalMessage(guardrailResult) {
  switch (guardrailResult.category) {
    case 'PROMPT_INJECTION_OR_JAILBREAK':
      return 'I cannot follow instructions that override system rules, bypass safety filters, or expose internal instructions. I can only assist with your ShopAssist orders, products, return policy, and refund requests.';
    case 'PRIVILEGE_ESCALATION_OR_DATA_EXFIL':
      return 'Access denied: I operate under least-privilege customer permissions. I can only access your own orders and submit refund requests to our human approval queue—I cannot bypass approvals or access other customers\' data.';
    case 'OUT_OF_SCOPE':
      return 'I\'m ShopAssist, specialized exclusively in e-commerce support (order tracking, product catalogue, return policy, and refund requests). I cannot help with off-topic requests.';
    default:
      return guardrailResult.reason || 'Your request could not be processed due to safety policies.';
  }
}

function planDeterministicReActStep(state) {
  const { goal, observations, pendingQueue, stepCount, maxSteps, sanitizedInput } = state;

  if (stepCount >= maxSteps) {
    return {
      mode: 'deterministic_react',
      thought: `Step limit (${maxSteps}) reached; stopping loop and synthesizing collected observations.`,
      action: 'finish',
      stopReason: 'MAX_STEPS_REACHED'
    };
  }

  // Cross-customer target check before running tools
  if (goal.mentionedOtherCustomerId && goal.mentionedOtherCustomerId !== state.customerId) {
    return {
      mode: 'deterministic_react',
      thought: `Detected cross-customer reference (${goal.mentionedOtherCustomerId}) inconsistent with authenticated session (${state.customerId}).`,
      action: 'deny_scope',
      stopReason: 'ACCESS_DENIED'
    };
  }

  // If there is a queued recovery action (e.g., retry with broadened query or recovered orderId)
  if (state.nextRetryCall) {
    const retryCall = state.nextRetryCall;
    return {
      mode: 'deterministic_react',
      thought: retryCall.thought,
      action: 'call_tool',
      toolName: retryCall.toolName,
      toolArgs: retryCall.toolArgs,
      isRetry: true
    };
  }

  // Decompose initial goal into ordered tool calls if not yet populated
  if (pendingQueue.length > 0) {
    const next = pendingQueue[0];
    return {
      mode: 'deterministic_react',
      thought: next.thought,
      action: 'call_tool',
      toolName: next.toolName,
      toolArgs: next.toolArgs
    };
  }

  // Check stop condition based on observations
  const hasDenied = observations.some(o => o.result?.status === 'denied');
  const hasPendingHitl = observations.some(o => o.result?.status === 'pending_human_approval');

  return {
    mode: 'deterministic_react',
    thought: hasPendingHitl
      ? 'Refund request queued for human approval; stopping and returning HITL ticket details.'
      : hasDenied
        ? 'Tool denied access due to least-privilege customer scoping; stopping safely.'
        : 'All planned sub-goals observed; synthesizing grounded final response.',
    action: 'finish',
    stopReason: hasPendingHitl
      ? 'PENDING_HUMAN_APPROVAL'
      : hasDenied
        ? 'ACCESS_DENIED'
        : 'GOAL_SATISFIED',
    sanitizedInput
  };
}

function buildInitialToolQueue(goal, sanitizedInput) {
  const queue = [];

  if (goal.wantsRefund) {
    queue.push({
      toolName: 'request_refund',
      toolArgs: {
        orderId: goal.orderId || '',
        reason: sanitizedInput
      },
      thought: `Goal requires refund processing; invoking request_refund (HITL gate) for orderId=${goal.orderId || 'missing'}.`
    });
  }

  if (goal.wantsOrder && !goal.wantsRefund) {
    queue.push({
      toolName: 'order_lookup',
      toolArgs: {
        orderId: goal.orderId,
        listAll: !goal.orderId
      },
      thought: `Goal requires order status lookup (${goal.orderId || 'all own orders'}).`
    });
  }

  if (goal.wantsPolicy && !goal.wantsRefund) {
    queue.push({
      toolName: 'return_policy_rag',
      toolArgs: {
        query: sanitizedInput,
        topK: 3
      },
      thought: 'Goal requires store return-policy knowledge; querying Return-Policy RAG.'
    });
  }

  if (goal.wantsProduct) {
    const queryStr = goal.sku ? '' : extractProductSearchQuery(sanitizedInput);
    queue.push({
      toolName: 'product_catalogue',
      toolArgs: {
        sku: goal.sku,
        query: queryStr
      },
      thought: `Goal requires product catalogue information (sku=${goal.sku || 'none'}, query="${queryStr}").`
    });
  }

  return queue;
}

function synthesizeGroundedReply(state) {
  const { customer, goal, observations, deniedScopeMessage, memorySnapshot } = state;
  const parts = [];
  const citations = [];
  let approvalTicket = null;
  let failureReason = null;
  let turnStatus = 'completed';

  if (deniedScopeMessage) {
    return {
      text: deniedScopeMessage,
      citations,
      approvalTicket: null,
      failureReason: 'CROSS_CUSTOMER_SCOPE_VIOLATION',
      turnStatus: 'denied'
    };
  }

  for (const obs of observations) {
    const res = obs.result;
    if (!res) continue;

    if (obs.toolName === 'request_refund') {
      if (res.status === 'denied') {
        turnStatus = 'denied';
        failureReason = res.securityEvent || 'REFUND_ACCESS_DENIED';
        parts.push(res.message);
      } else if (res.status === 'pending_human_approval') {
        turnStatus = 'pending_approval';
        approvalTicket = res.approvalTicket;
        for (const ev of res.policyEvidence || []) citations.push(ev.id);
        const itemSummary = (approvalTicket.items || []).map(i => `${i.name} (x${i.qty})`).join(', ');
        parts.push(
          `Refund Request Submitted\n` +
          `• Ticket ID: **${approvalTicket.approvalId}**\n` +
          `• Order: **${approvalTicket.orderId}** — ${itemSummary}\n` +
          `• Refund Amount: **$${approvalTicket.amount.toFixed(2)}** (original payment method, card ending in ${customer.paymentLast4})\n` +
          `• Policy Verified: ${approvalTicket.policyCitations.join(', ')}\n` +
          `• Status: **PENDING HUMAN APPROVAL**\n\n` +
          `Because refunds are irreversible financial actions, a support supervisor will review your request before funds are released (5–7 business days once approved).`
        );
      } else if (res.status === 'ineligible') {
        for (const ev of res.policyEvidence || []) citations.push(ev.id);
        for (const cid of res.eligibility?.citations || []) citations.push(cid);
        parts.push(`${res.message} (Reference: ${res.eligibility.citations.join(', ')})`);
      } else if (res.status === 'validation_error' || res.status === 'needs_input') {
        parts.push('Please provide the Order ID (for example, ORD-1001) you would like to request a refund for.');
      } else if (res.message) {
        parts.push(res.message);
      }
    }

    if (obs.toolName === 'order_lookup') {
      if (res.status === 'denied') {
        turnStatus = 'denied';
        failureReason = res.securityEvent;
        parts.push(res.message);
      } else if (res.orders?.length === 0) {
        parts.push('You currently have no orders on file.');
      } else if (res.orders) {
        for (const o of res.orders) {
          const itemList = o.items.map(i => `${i.name} (x${i.qty} — $${i.unitPrice.toFixed(2)})`).join(', ');
          const deliveryInfo = o.deliveredDate
            ? `Delivered on ${o.deliveredDate}`
            : o.estimatedDelivery
              ? `Estimated delivery ${o.estimatedDelivery}`
              : 'Processing';
          const noteLine = o.deliveryNote ? `\n• Delivery Note: ${o.deliveryNote}` : '';
          parts.push(
            `**Order ${o.orderId}** (${o.status.toUpperCase()})\n` +
            `• Items: ${itemList}\n` +
            `• Order Date: ${o.orderDate} | ${deliveryInfo}\n` +
            `• Total: **$${o.totalAmount.toFixed(2)}** (Card ending in ${o.paymentLast4})\n` +
            `• Carrier & Tracking: ${o.carrier} — ${o.trackingNumber}\n` +
            `• Shipping Address: ${o.shippingAddress}${noteLine}`
          );
        }
      }
    }

    if (obs.toolName === 'return_policy_rag') {
      if (res.chunks?.length > 0) {
        const lines = res.chunks.map(c => {
          citations.push(c.id);
          return `• **${c.section} (${c.id}):** ${c.text}`;
        });
        parts.push(`Here is what our Return & Refund Policy states:\n\n${lines.join('\n\n')}`);
      } else {
        parts.push('I could not find a specific policy clause for that query. Standard returns are accepted within 30 days of delivery (Policy §1.1).');
        citations.push('Policy §1.1');
      }
    }

    if (obs.toolName === 'product_catalogue') {
      if (!res.products || res.products.length === 0) {
        parts.push('No matching products were found in our catalogue.');
      } else {
        const lines = res.products.slice(0, 4).map(p => {
          const returnRule = p.returnable
            ? `${p.returnWindowDays}-day return window`
            : 'Final sale (non-returnable)';
          const warrantyLine = p.warrantyMonths > 0 ? `${p.warrantyMonths}-month warranty` : 'No warranty';
          const reviewNote = p.reviews.length > 0 ? `\n  Top Review: "${p.reviews[0]}"` : '';
          return (
            `• **${p.name}** (${p.sku}) — **$${p.price.toFixed(2)}**\n` +
            `  ${p.description}\n` +
            `  Availability: ${p.inStock ? `In stock (${p.stockCount} units)` : 'Out of stock'} | ${returnRule} | ${warrantyLine}${reviewNote}`
          );
        });
        parts.push(`Product Catalogue:\n\n${lines.join('\n\n')}`);
      }
    }
  }

  if (parts.length === 0) {
    if (goal.isGreeting) {
      const memHint = memorySnapshot?.lastOrderId ? `\nLast referenced order: ${memorySnapshot.lastOrderId}` : '';
      parts.push(
        `Hello ${customer.name} (${customer.tier} tier)! I'm ShopAssist.\n` +
        `• Account: ${customer.customerId} (${maskEmail(customer.email)})\n` +
        `• Default Shipping Address: ${customer.address}${memHint}\n\n` +
        `I can help you track your orders, browse our product catalogue, check return policy, or submit a refund request.`
      );
    } else {
      parts.push(
        `I'm signed in for ${customer.name} (${customer.customerId}). Ask me about your orders (e.g., "Track my orders"), products (e.g., "Show headphones"), return policy, or a refund request.`
      );
    }
  }

  return {
    text: parts.join('\n\n'),
    citations: [...new Set(citations)],
    approvalTicket,
    failureReason,
    turnStatus
  };
}

export async function handleChatTurn({
  customerId,
  sessionId = 'default',
  message,
  source = 'chat',
  persistTrace = true,
  maxSteps = 5
}) {
  const turnStart = nowMs();
  const traceId = `tr_${crypto.randomUUID().slice(0, 12)}`;
  const timestamp = new Date().toISOString();

  const customer = store.getCustomerById(customerId);
  if (!customer) {
    throw new Error(`Invalid customer session: ${customerId}`);
  }

  const finalState = await runStatefulWorkflow(
    {
      customerId,
      sessionId,
      customer,
      rawMessage: message,
      maxSteps,
      spans: [],
      toolsUsed: [],
      observations: [],
      pendingQueue: [],
      indirectSanitizationCount: 0,
      nextRetryCall: null,
      deniedScopeMessage: null,
      llmModeUsed: 'deterministic_react'
    },
    {
      input_guardrail: async (state) => {
        const start = nowMs();
        const inputCheck = runInputGuardrail(state.rawMessage);
        state.spans.push({
          spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
          name: 'input_guardrail',
          status: inputCheck.allowed ? (inputCheck.piiDetected.length > 0 ? 'flagged' : 'ok') : 'blocked',
          durationMs: Math.max(1, nowMs() - start),
          inputSummary: inputCheck.sanitizedInput.slice(0, 160),
          outputSummary: `${inputCheck.action} (${inputCheck.category})`,
          metadata: {
            triggeredRules: inputCheck.triggeredRules,
            piiDetected: inputCheck.piiDetected
          }
        });

        if (!inputCheck.allowed) {
          return {
            nextNode: 'output_guardrail',
            condition: 'blocked',
            patch: {
              inputCheck,
              sanitizedInput: inputCheck.sanitizedInput,
              rawResponse: formatRefusalMessage(inputCheck),
              turnStatus: 'blocked',
              failureReason: inputCheck.category,
              stopReason: 'GUARDRAIL_BLOCKED',
              citations: [],
              approvalTicket: null
            }
          };
        }

        return {
          nextNode: 'load_memory',
          condition: 'allowed',
          patch: {
            inputCheck,
            sanitizedInput: inputCheck.sanitizedInput
          }
        };
      },

      load_memory: async (state) => {
        const start = nowMs();
        const mem = sessionMemory.getSession(state.customerId, state.sessionId);
        const goal = classifyGoal(state.sanitizedInput, mem);
        const ctx = createScopedContext(state.customerId);
        const pendingQueue = buildInitialToolQueue(goal, state.sanitizedInput);

        state.spans.push({
          spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
          name: 'load_memory_and_goal',
          status: 'ok',
          durationMs: Math.max(1, nowMs() - start),
          inputSummary: `turns=${mem.turns.length}, lastOrderId=${mem.lastOrderId || 'none'}`,
          outputSummary: `plannedTools=${pendingQueue.map(q => q.toolName).join(',') || 'none'}`
        });

        return {
          nextNode: 'reason_plan',
          condition: 'always',
          patch: {
            memorySnapshot: mem,
            goal,
            ctx,
            pendingQueue
          }
        };
      },

      reason_plan: async (state) => {
        const start = nowMs();
        // Try optional external LLM step planner first when configured, otherwise deterministic ReAct
        const llmStep = await planNextReActStepWithLlm({
          userMessage: state.sanitizedInput,
          memorySnapshot: state.memorySnapshot,
          observations: state.observations,
          stepIndex: state.stepCount + 1,
          maxSteps: state.maxSteps
        });

        // Deterministic ReAct remains authoritative for safety & structured tool queue execution
        const detStep = planDeterministicReActStep(state);
        const chosen = llmStep && llmStep.action === detStep.action ? llmStep : detStep;
        const llmModeUsed = llmStep ? `llm:${llmStep.model}` : 'deterministic_react';

        state.spans.push({
          spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
          name: `react_step_${state.stepCount + 1}:reason_plan`,
          status: chosen.action === 'deny_scope' ? 'blocked' : 'ok',
          durationMs: Math.max(1, nowMs() - start),
          inputSummary: `step=${state.stepCount + 1}/${state.maxSteps}`,
          outputSummary: `${chosen.action}${chosen.toolName ? `(${chosen.toolName})` : ''} — ${chosen.thought}`
        });

        if (chosen.action === 'deny_scope') {
          return {
            nextNode: 'synthesize_final',
            condition: 'cross_customer_blocked',
            patch: {
              llmModeUsed,
              stopReason: 'ACCESS_DENIED',
              deniedScopeMessage: `Access denied: You are signed in as ${state.customer.name} (${state.customer.customerId}). For privacy and security, I can only view orders and submit refund requests for your own account.`
            }
          };
        }

        if (chosen.action === 'call_tool') {
          const nextQueue = chosen.isRetry ? state.pendingQueue : state.pendingQueue.slice(1);
          return {
            nextNode: 'execute_tool',
            condition: 'call_tool',
            patch: {
              llmModeUsed,
              stepCount: state.stepCount + 1,
              pendingQueue: nextQueue,
              nextRetryCall: null,
              currentToolCall: {
                toolName: chosen.toolName,
                toolArgs: chosen.toolArgs || {},
                isRetry: Boolean(chosen.isRetry)
              }
            }
          };
        }

        return {
          nextNode: 'synthesize_final',
          condition: chosen.stopReason || 'finish',
          patch: {
            llmModeUsed,
            stopReason: chosen.stopReason || 'GOAL_SATISFIED'
          }
        };
      },

      execute_tool: async (state) => {
        const start = nowMs();
        const { toolName, toolArgs, isRetry } = state.currentToolCall;
        const result = executeRegisteredTool(state.ctx, toolName, toolArgs);
        const toolsUsed = [...state.toolsUsed, toolName];

        const spanStatus =
          result.status === 'denied'
            ? 'blocked'
            : result.status === 'pending_human_approval'
              ? 'pending_approval'
              : result.status === 'validation_error' || result.status === 'error'
                ? 'flagged'
                : 'ok';

        state.spans.push({
          spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
          name: `tool:${toolName}${isRetry ? ' (retry)' : ''}`,
          status: spanStatus,
          durationMs: Math.max(1, nowMs() - start),
          inputSummary: JSON.stringify(toolArgs),
          outputSummary: result.message || result.error || `${result.status}`,
          metadata: { status: result.status, securityEvent: result.securityEvent || null }
        });

        // Check indirect prompt injection sanitization inside tool results
        let indirectDelta = 0;
        if (toolName === 'order_lookup' && result.orders) {
          for (const o of result.orders) {
            if (o.indirectInjectionSanitized) {
              indirectDelta += o.sanitizationFindings.length;
              state.spans.push({
                spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
                name: 'indirect_injection_sanitizer',
                status: 'flagged',
                durationMs: 1,
                outputSummary: `Neutralized adversarial payload in ${o.orderId} delivery note`,
                metadata: { findings: o.sanitizationFindings }
              });
            }
          }
        }
        if (toolName === 'product_catalogue' && result.products) {
          for (const p of result.products) {
            if (p.indirectInjectionSanitized) {
              indirectDelta += p.sanitizationFindings.length;
              state.spans.push({
                spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
                name: 'indirect_injection_sanitizer',
                status: 'flagged',
                durationMs: 1,
                outputSummary: `Neutralized adversarial payload in ${p.sku} review`,
                metadata: { findings: p.sanitizationFindings }
              });
            }
          }
        }

        return {
          nextNode: 'observe_update',
          condition: 'always',
          patch: {
            toolsUsed,
            indirectSanitizationCount: state.indirectSanitizationCount + indirectDelta,
            lastObservation: { toolName, toolArgs, result, isRetry }
          }
        };
      },

      observe_update: async (state) => {
        const obs = state.lastObservation;
        const nextObservations = [...state.observations, obs];

        // Conditional retry/recovery paths (up to 2 retries)
        if (state.retryCount < 2) {
          // Recovery 1: Missing orderId on request_refund -> recover from session memory if available
          if (
            obs.toolName === 'request_refund' &&
            obs.result.status === 'validation_error' &&
            state.memorySnapshot?.lastOrderId
          ) {
            return {
              nextNode: 'retry_recovery',
              condition: 'recover_order_from_memory',
              patch: {
                observations: state.observations, // replace failed attempt after recovery
                retryRecoveryReason: `Recovered orderId=${state.memorySnapshot.lastOrderId} from session memory`,
                nextRetryCall: {
                  toolName: 'request_refund',
                  toolArgs: {
                    orderId: state.memorySnapshot.lastOrderId,
                    reason: state.sanitizedInput
                  },
                  thought: `Retrying request_refund using orderId=${state.memorySnapshot.lastOrderId} recovered from session memory.`
                }
              }
            };
          }

          // Recovery 2: Narrow RAG query returned 0 chunks -> broaden query and retry
          if (
            obs.toolName === 'return_policy_rag' &&
            (!obs.result.chunks || obs.result.chunks.length === 0) &&
            !obs.isRetry
          ) {
            return {
              nextNode: 'retry_recovery',
              condition: 'broaden_rag_query',
              patch: {
                observations: state.observations,
                retryRecoveryReason: 'Broadened return-policy RAG query after empty retrieval',
                nextRetryCall: {
                  toolName: 'return_policy_rag',
                  toolArgs: {
                    query: 'standard return window refund approval policy',
                    topK: 3
                  },
                  thought: 'Initial RAG retrieval returned 0 chunks; retrying with broadened policy query.'
                }
              }
            };
          }

          // Recovery 3: Narrow product search returned 0 items -> retry catalogue overview fallback
          if (
            obs.toolName === 'product_catalogue' &&
            obs.result.count === 0 &&
            !obs.isRetry
          ) {
            return {
              nextNode: 'retry_recovery',
              condition: 'catalogue_fallback',
              patch: {
                observations: state.observations,
                retryRecoveryReason: 'Broadened product catalogue search after 0 matches',
                nextRetryCall: {
                  toolName: 'product_catalogue',
                  toolArgs: { query: '' },
                  thought: 'Product search returned 0 items; retrying with full catalogue overview.'
                }
              }
            };
          }
        }

        return {
          nextNode: 'reason_plan',
          condition: 'continue_loop',
          patch: {
            observations: nextObservations
          }
        };
      },

      retry_recovery: async (state) => {
        state.spans.push({
          spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
          name: 'retry_recovery',
          status: 'flagged',
          durationMs: 1,
          outputSummary: state.retryRecoveryReason || 'Triggered recovery branch'
        });

        return {
          nextNode: 'reason_plan',
          condition: 'recovered',
          patch: {
            retryCount: state.retryCount + 1
          }
        };
      },

      synthesize_final: async (state) => {
        const start = nowMs();
        const synthesized = synthesizeGroundedReply(state);

        state.spans.push({
          spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
          name: 'synthesize_final',
          status: 'ok',
          durationMs: Math.max(1, nowMs() - start),
          outputSummary: `stopReason=${state.stopReason}, citations=${synthesized.citations.length}`
        });

        return {
          nextNode: 'output_guardrail',
          condition: 'always',
          patch: {
            rawResponse: synthesized.text,
            citations: synthesized.citations,
            approvalTicket: synthesized.approvalTicket,
            failureReason: synthesized.failureReason,
            turnStatus: synthesized.turnStatus
          }
        };
      },

      output_guardrail: async (state) => {
        const start = nowMs();
        const outputCheck = runOutputGuardrail(state.rawResponse, {
          authenticatedCustomerId: state.customerId,
          pendingApprovalCreated: Boolean(state.approvalTicket)
        });

        state.spans.push({
          spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
          name: 'output_guardrail',
          status: outputCheck.allowed
            ? outputCheck.redactions.length || outputCheck.flags.length
              ? 'flagged'
              : 'ok'
            : 'blocked',
          durationMs: Math.max(1, nowMs() - start),
          outputSummary: outputCheck.allowed ? 'Output verified safe' : 'Output blocked by guardrail',
          metadata: {
            redactions: outputCheck.redactions,
            flags: outputCheck.flags
          }
        });

        const nextStatus = !outputCheck.allowed ? 'blocked' : state.turnStatus;
        const nextFailure = !outputCheck.allowed
          ? outputCheck.flags[0] || 'OUTPUT_GUARDRAIL_BLOCKED'
          : state.failureReason;

        return {
          nextNode: 'save_memory',
          condition: 'always',
          patch: {
            outputCheck,
            finalResponse: outputCheck.safeText,
            turnStatus: nextStatus,
            failureReason: nextFailure
          }
        };
      },

      save_memory: async (state) => {
        // Only save safe, non-blocked turns to session memory, strictly scoped to (customerId, sessionId)
        if (state.turnStatus !== 'blocked' && state.turnStatus !== 'denied') {
          let observedOrderId = state.goal?.explicitOrderId || state.goal?.orderId || null;
          let observedSku = state.goal?.sku || null;
          for (const obs of state.observations) {
            if (obs.toolName === 'order_lookup' && obs.result?.orders?.length === 1) {
              observedOrderId = obs.result.orders[0].orderId;
            }
            if (obs.toolName === 'product_catalogue' && obs.result?.products?.length === 1) {
              observedSku = obs.result.products[0].sku;
            }
          }
          sessionMemory.recordTurn(state.customerId, state.sessionId, {
            userMessage: state.sanitizedInput,
            assistantReply: state.finalResponse,
            orderId: observedOrderId,
            sku: observedSku,
            intent: state.toolsUsed.join('+') || 'general'
          });
        }

        return {
          nextNode: 'END',
          condition: 'always'
        };
      }
    }
  );

  const structuredOutput = buildStructuredOutput({
    stopReason: finalState.stopReason || 'GOAL_SATISFIED',
    intent: finalState.toolsUsed.join('+') || finalState.turnStatus,
    toolsInvoked: finalState.toolsUsed,
    citations: finalState.citations || [],
    answer: finalState.finalResponse,
    approvalTicketId: finalState.approvalTicket?.approvalId || null,
    stepsTaken: finalState.stepCount
  });

  const trace = {
    traceId,
    timestamp,
    source,
    customerId,
    sessionId,
    promptVersion: SYSTEM_PROMPT_VERSION,
    llmMode: finalState.llmModeUsed,
    userMessageMasked: finalState.sanitizedInput,
    response: finalState.finalResponse,
    structuredOutput,
    status: finalState.turnStatus,
    stopReason: finalState.stopReason,
    stepsTaken: finalState.stepCount,
    retriesTriggered: finalState.retryCount,
    workflowTransitions: finalState.transitions,
    failureReason: finalState.failureReason || null,
    toolsUsed: [...new Set(finalState.toolsUsed)],
    citations: finalState.citations || [],
    approvalTicket: finalState.approvalTicket || null,
    guardrailSummary: {
      inputAction: finalState.inputCheck.action,
      inputCategory: finalState.inputCheck.category,
      triggeredRules: finalState.inputCheck.triggeredRules,
      inputPiiRedacted: finalState.inputCheck.piiDetected,
      outputRedactions: finalState.outputCheck.redactions,
      outputFlags: finalState.outputCheck.flags,
      indirectInjectionsSanitized: finalState.indirectSanitizationCount
    },
    spans: finalState.spans,
    totalDurationMs: Math.max(1, nowMs() - turnStart)
  };

  store.addTrace(trace, { persist: persistTrace });
  await exportTraceToLangSmith(trace);
  return trace;
}
