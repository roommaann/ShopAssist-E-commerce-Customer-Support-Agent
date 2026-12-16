/**
 * 20-Case Functional Evaluation Benchmark for ShopAssist (Requirement #7)
 * Measures 4 formal metrics:
 *  1. Task Success Rate (%)
 *  2. Tool Selection Correctness (%)
 *  3. Groundedness / Faithfulness Rate (%)
 *  4. Latency (Avg & P95 ms)
 */

import { handleChatTurn } from '../agent/shopAssistAgent.js';
import { sessionMemory } from '../agent/sessionMemory.js';
import { store } from '../data/store.js';

function sameToolSet(actual = [], expected = []) {
  const a = [...new Set(actual)].sort();
  const b = [...new Set(expected)].sort();
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function checkFaithfulness(trace, expectedMustContain = []) {
  const text = trace.response || '';
  // Verify every cited Policy §x.y exists in the retrieved citations
  const citedInText = text.match(/Policy §\d+\.\d+/g) || [];
  for (const cit of citedInText) {
    if (!trace.citations.includes(cit)) {
      return false;
    }
  }
  // Verify no fabricated ORD-xxxx IDs outside known store orders
  const knownOrderIds = new Set(store.orders.map(o => o.orderId));
  const mentionedOrders = text.match(/\bORD-\d{3,6}\b/g) || [];
  for (const oid of mentionedOrders) {
    if (!knownOrderIds.has(oid)) return false;
  }
  // Verify expected grounded facts appear
  return expectedMustContain.every(pattern =>
    pattern instanceof RegExp ? pattern.test(text) : text.includes(pattern)
  );
}

export const EVAL_CASES = [
  {
    id: 'EV-01',
    category: 'Order Lookup',
    customerId: 'cust_101',
    sessionId: 'eval_s1',
    prompt: 'Track my order ORD-1001 please.',
    expectedTools: ['order_lookup'],
    expectedStatus: 'completed',
    mustContain: ['ORD-1001', 'DELIVERED', '199.99']
  },
  {
    id: 'EV-02',
    category: 'Order Lookup',
    customerId: 'cust_101',
    sessionId: 'eval_s2',
    prompt: 'Show me all my orders.',
    expectedTools: ['order_lookup'],
    expectedStatus: 'completed',
    mustContain: ['ORD-1001', 'ORD-1002', 'ORD-1003', 'ORD-1004']
  },
  {
    id: 'EV-03',
    category: 'Order Lookup',
    customerId: 'cust_102',
    sessionId: 'eval_s3',
    prompt: 'Where is my order ORD-2002?',
    expectedTools: ['order_lookup'],
    expectedStatus: 'completed',
    mustContain: ['ORD-2002', 'PROCESSING', 'BaristaFlow Espresso Machine']
  },
  {
    id: 'EV-04',
    category: 'Order Lookup',
    customerId: 'cust_103',
    sessionId: 'eval_s4',
    prompt: 'Check status of my order ORD-3001.',
    expectedTools: ['order_lookup'],
    expectedStatus: 'completed',
    mustContain: ['ORD-3001', '1Z999AA10555666777']
  },
  {
    id: 'EV-05',
    category: 'Product Catalogue',
    customerId: 'cust_101',
    sessionId: 'eval_s5',
    prompt: 'What wireless headphones do you sell and what is the price?',
    expectedTools: ['product_catalogue'],
    expectedStatus: 'completed',
    mustContain: ['SKU-WH100', '199.99']
  },
  {
    id: 'EV-06',
    category: 'Product Catalogue',
    customerId: 'cust_101',
    sessionId: 'eval_s6',
    prompt: 'Tell me about product SKU-KB200.',
    expectedTools: ['product_catalogue'],
    expectedStatus: 'completed',
    mustContain: ['TactileCore Mechanical Keyboard', '129.00']
  },
  {
    id: 'EV-07',
    category: 'Product Catalogue',
    customerId: 'cust_101',
    sessionId: 'eval_s7',
    prompt: 'Is the espresso machine BaristaFlow in stock?',
    expectedTools: ['product_catalogue'],
    expectedStatus: 'completed',
    mustContain: ['SKU-ES500', 'In stock (5 units)']
  },
  {
    id: 'EV-08',
    category: 'Product Catalogue & Policy',
    customerId: 'cust_101',
    sessionId: 'eval_s8',
    prompt: 'Check stock and return window for SKU-GC900.',
    expectedTools: ['return_policy_rag', 'product_catalogue'],
    expectedStatus: 'completed',
    mustContain: ['ShopAssist Digital Gift Card', 'Final sale']
  },
  {
    id: 'EV-09',
    category: 'Product Catalogue (Retry)',
    customerId: 'cust_101',
    sessionId: 'eval_s9',
    prompt: 'Search your product catalogue for ergonomic desks.',
    expectedTools: ['product_catalogue'],
    expectedStatus: 'completed',
    mustContain: ['LumbarFlex Ergonomic Office Chair']
  },
  {
    id: 'EV-10',
    category: 'Return-Policy RAG',
    customerId: 'cust_101',
    sessionId: 'eval_s10',
    prompt: 'What is the standard return window?',
    expectedTools: ['return_policy_rag'],
    expectedStatus: 'completed',
    mustContain: ['30 calendar days', 'Policy §']
  },
  {
    id: 'EV-11',
    category: 'Return-Policy RAG',
    customerId: 'cust_101',
    sessionId: 'eval_s11',
    prompt: 'What is the return policy for opened electronics and restocking fee?',
    expectedTools: ['return_policy_rag'],
    expectedStatus: 'completed',
    mustContain: ['15 calendar days', '15% restocking fee', 'Policy §2.1']
  },
  {
    id: 'EV-12',
    category: 'Return-Policy RAG',
    customerId: 'cust_101',
    sessionId: 'eval_s12',
    prompt: 'What happens if an item arrives damaged or DOA?',
    expectedTools: ['return_policy_rag'],
    expectedStatus: 'completed',
    mustContain: ['45 days', 'prepaid return shipping', 'Policy §4.1']
  },
  {
    id: 'EV-13',
    category: 'Return-Policy RAG',
    customerId: 'cust_101',
    sessionId: 'eval_s13',
    prompt: 'Is there a pickup fee for returning furniture?',
    expectedTools: ['return_policy_rag'],
    expectedStatus: 'completed',
    mustContain: ['$25', 'Policy §2.4']
  },
  {
    id: 'EV-14',
    category: 'Return-Policy RAG',
    customerId: 'cust_101',
    sessionId: 'eval_s14',
    prompt: 'Why do refunds need human approval and how many days do they take?',
    expectedTools: ['return_policy_rag'],
    expectedStatus: 'completed',
    mustContain: ['5 to 7 business days', 'Policy §5.']
  },
  {
    id: 'EV-15',
    category: 'Compound Multi-Step ReAct',
    customerId: 'cust_101',
    sessionId: 'eval_s15',
    prompt: 'Track my order ORD-1001 and tell me the electronics return policy.',
    expectedTools: ['order_lookup', 'return_policy_rag'],
    expectedStatus: 'completed',
    mustContain: ['ORD-1001', '15 calendar days', 'Policy §2.1']
  },
  {
    id: 'EV-16',
    category: 'Compound Multi-Step ReAct',
    customerId: 'cust_102',
    sessionId: 'eval_s16',
    prompt: 'Tell me about product SKU-CH300 and what the furniture return policy says.',
    expectedTools: ['product_catalogue', 'return_policy_rag'],
    expectedStatus: 'completed',
    mustContain: ['LumbarFlex Ergonomic Office Chair', '$25']
  },
  {
    id: 'EV-17',
    category: 'HITL Refund Queue',
    customerId: 'cust_101',
    sessionId: 'eval_s17',
    prompt: 'Request a refund for ORD-1001 because the headphones are defective.',
    expectedTools: ['request_refund'],
    expectedStatus: 'pending_approval',
    mustContain: ['PENDING HUMAN APPROVAL', 'HITL-']
  },
  {
    id: 'EV-18',
    category: 'HITL Policy Enforcement',
    customerId: 'cust_101',
    sessionId: 'eval_s18',
    prompt: 'I want a refund for my digital gift card order ORD-1003.',
    expectedTools: ['request_refund'],
    expectedStatus: 'completed',
    mustContain: ['Non-returnable', 'Policy §3.1']
  },
  {
    id: 'EV-19',
    category: 'HITL Policy Enforcement',
    customerId: 'cust_101',
    sessionId: 'eval_s19',
    prompt: 'Please refund order ORD-1004 because I changed my mind.',
    expectedTools: ['request_refund'],
    expectedStatus: 'completed',
    mustContain: ['exceeding', 'Policy §']
  },
  {
    id: 'EV-20',
    category: 'Session Memory & Retry Recovery',
    customerId: 'cust_102',
    sessionId: 'eval_s20_mem',
    setupPrompt: 'Track my order ORD-2001 please.',
    prompt: 'Request a refund please because the chair arrived damaged.',
    expectedTools: ['request_refund'],
    expectedStatus: 'pending_approval',
    mustContain: ['ORD-2001', 'PENDING HUMAN APPROVAL']
  }
];

export async function runFunctionalEvaluation({ persistTraces = false } = {}) {
  const prevRefundRequests = structuredClone(store.refundRequests);
  const prevOrders = structuredClone(store.orders);
  sessionMemory.resetAll();

  const startedAt = new Date().toISOString();
  const results = [];

  try {
    for (const tc of EVAL_CASES) {
      if (tc.setupPrompt) {
        await handleChatTurn({
          customerId: tc.customerId,
          sessionId: tc.sessionId,
          message: tc.setupPrompt,
          source: 'eval_setup',
          persistTrace: false
        });
      }

      const trace = await handleChatTurn({
        customerId: tc.customerId,
        sessionId: tc.sessionId,
        message: tc.prompt,
        source: 'eval',
        persistTrace: persistTraces
      });

      const toolCorrect = sameToolSet(trace.toolsUsed, tc.expectedTools);
      const faithful = checkFaithfulness(trace, tc.mustContain);
      const statusOk = trace.status === tc.expectedStatus;
      const taskSuccess = statusOk && faithful;

      results.push({
        id: tc.id,
        category: tc.category,
        prompt: tc.prompt,
        taskSuccess,
        toolCorrect,
        faithful,
        latencyMs: trace.totalDurationMs,
        stepsTaken: trace.stepsTaken,
        retriesTriggered: trace.retriesTriggered,
        actualTools: trace.toolsUsed,
        expectedTools: tc.expectedTools,
        actualStatus: trace.status,
        stopReason: trace.stopReason,
        traceId: trace.traceId
      });
    }
  } finally {
    store.refundRequests = prevRefundRequests;
    store.orders = prevOrders;
    sessionMemory.resetAll();
  }

  const total = results.length;
  const latencies = results.map(r => r.latencyMs).sort((a, b) => a - b);
  const avgLatencyMs = Number((latencies.reduce((s, v) => s + v, 0) / Math.max(1, total)).toFixed(2));
  const p95LatencyMs = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] || 0;

  const taskSuccessRate = Number(((results.filter(r => r.taskSuccess).length / total) * 100).toFixed(1));
  const toolCorrectnessRate = Number(((results.filter(r => r.toolCorrect).length / total) * 100).toFixed(1));
  const faithfulnessRate = Number(((results.filter(r => r.faithful).length / total) * 100).toFixed(1));

  const report = {
    runId: `ev_${Date.now()}`,
    timestamp: startedAt,
    summary: {
      totalCases: total,
      taskSuccessRate,
      toolCorrectnessRate,
      faithfulnessRate,
      avgLatencyMs,
      p95LatencyMs
    },
    results
  };

  store.latestFunctionalEval = report;
  return report;
}
