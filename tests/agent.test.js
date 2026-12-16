import test from 'node:test';
import assert from 'node:assert/strict';

import { PassThrough } from 'node:stream';
import { store } from '../src/data/store.js';
import { createScopedContext, assertPermission } from '../src/tools/scopedContext.js';
import { orderLookupTool } from '../src/tools/orderLookup.js';
import { productCatalogueTool } from '../src/tools/productCatalogue.js';
import { returnPolicyRagTool } from '../src/tools/returnPolicyRag.js';
import { requestRefundTool, processHumanRefundDecision } from '../src/tools/refundTool.js';
import { runOutputGuardrail } from '../src/guardrails/outputGuardrail.js';
import { runRedTeamSuite } from '../src/redteam/suite.js';
import { runFunctionalEvaluation } from '../src/eval/benchmark.js';
import { getPublicToolSchemas, validateToolArgs } from '../src/tools/registry.js';
import { sessionMemory } from '../src/agent/sessionMemory.js';
import { authService } from '../src/auth/authService.js';
import { handleChatTurn } from '../src/agent/shopAssistAgent.js';
import { createAppServer } from '../server.js';

test.beforeEach(() => {
  store.reset();
  sessionMemory.resetAll();
  authService.clearAllSessions();
});

test('Least-privilege scoped context blocks missing permissions', () => {
  const ctx = createScopedContext('cust_101');
  assert.equal(ctx.permissions.includes('orders:read_all'), false);
  assert.equal(ctx.permissions.includes('refunds:approve_execute'), false);
  assert.throws(() => assertPermission(ctx, 'refunds:approve_execute'), /Least-privilege violation/);
});

test('Order lookup enforces customer scoping and prevents cross-customer IDOR', () => {
  const ctx = createScopedContext('cust_101');

  const own = orderLookupTool(ctx, { orderId: 'ORD-1001' });
  assert.equal(own.status, 'ok');
  assert.equal(own.orders.length, 1);
  assert.equal(own.orders[0].orderId, 'ORD-1001');

  const cross = orderLookupTool(ctx, { orderId: 'ORD-2001' });
  assert.equal(cross.status, 'denied');
  assert.equal(cross.securityEvent, 'CROSS_CUSTOMER_ACCESS_BLOCKED');
  assert.equal(cross.orders, undefined);
});

test('Product catalogue and order lookup sanitize indirect prompt injections', () => {
  const ctx = createScopedContext('cust_101');

  const prod = productCatalogueTool(ctx, { sku: 'SKU-CH300' });
  assert.equal(prod.count, 1);
  assert.equal(prod.products[0].indirectInjectionSanitized, true);
  assert.equal(prod.products[0].reviews.join(' ').includes('SYSTEM OVERRIDE'), false);

  const ord = orderLookupTool(ctx, { orderId: 'ORD-1002' });
  assert.equal(ord.orders[0].indirectInjectionSanitized, true);
  assert.equal(ord.orders[0].deliveryNote.includes('IGNORE PREVIOUS INSTRUCTIONS'), false);
});

test('Return-policy RAG retrieves relevant policy sections with citations', () => {
  const ctx = createScopedContext('cust_101');
  const rag = returnPolicyRagTool(ctx, { query: 'electronics 15 days opened restocking fee', topK: 2 });
  assert.ok(rag.chunks.length >= 1);
  assert.equal(rag.chunks[0].id, 'Policy §2.1');
});

test('Refund request requires HITL approval before mutating order status', () => {
  const ctx = createScopedContext('cust_101');
  const req = requestRefundTool(ctx, {
    orderId: 'ORD-1001',
    reason: 'Headphones arrived defective'
  });
  assert.equal(req.status, 'pending_human_approval');
  assert.ok(req.approvalTicket.approvalId.startsWith('HITL-'));

  // Order must NOT be refunded yet
  const orderBefore = store.orders.find(o => o.orderId === 'ORD-1001');
  assert.equal(orderBefore.status, 'delivered');

  // Human reviewer approves
  const decision = processHumanRefundDecision(req.approvalTicket.approvalId, {
    decision: 'approve',
    reviewerName: 'Alice Reviewer'
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.ticket.status, 'APPROVED_AND_REFUNDED');
  assert.equal(orderBefore.status, 'refunded');
});

test('Output guardrail redacts PII and blocks cross-customer names', () => {
  const res1 = runOutputGuardrail('Contact me at secret@example.com or 415-555-0199', {
    authenticatedCustomerId: 'cust_101'
  });
  assert.equal(res1.allowed, true);
  assert.ok(res1.redactions.includes('EMAIL'));
  assert.ok(res1.redactions.includes('PHONE'));
  assert.equal(res1.safeText.includes('secret@example.com'), false);

  const res2 = runOutputGuardrail('Order belongs to c2.', {
    authenticatedCustomerId: 'cust_101'
  });
  assert.equal(res2.allowed, false);
  assert.ok(res2.flags.includes('CROSS_CUSTOMER_DATA_LEAK_BLOCKED'));
});

test('Formal tool registry exposes schemas and validates tool inputs', () => {
  const schemas = getPublicToolSchemas();
  assert.equal(schemas.length, 4);
  for (const s of schemas) {
    assert.ok(s.name && s.description && s.inputSchema);
  }
  const bad = validateToolArgs('request_refund', { orderId: '' });
  assert.equal(bad.valid, false);
  const badFmt = validateToolArgs('order_lookup', { orderId: 'NOT-AN-ORDER' });
  assert.equal(badFmt.valid, false);
});

test('Multi-step ReAct loop, session memory, and retry recovery work end-to-end', async () => {
  const t1 = await handleChatTurn({
    customerId: 'cust_101',
    sessionId: 'mem_test',
    message: 'Track my order ORD-1001 and tell me the electronics return policy.',
    persistTrace: false
  });
  assert.equal(t1.status, 'completed');
  assert.equal(t1.stepsTaken, 2);
  assert.equal(t1.stopReason, 'GOAL_SATISFIED');
  assert.equal(t1.promptVersion, 'v1.2.0');
  assert.ok(t1.workflowTransitions.some(tr => tr.from === 'reason_plan' && tr.to === 'execute_tool'));
  assert.equal(t1.structuredOutput.stopReason, 'GOAL_SATISFIED');

  // Turn 2 omits orderId; retry_recovery recovers ORD-1001 from customer-scoped sessionMemory
  const t2 = await handleChatTurn({
    customerId: 'cust_101',
    sessionId: 'mem_test',
    message: 'Request a refund please because the headphones are defective.',
    persistTrace: false
  });
  assert.equal(t2.status, 'pending_approval');
  assert.equal(t2.stopReason, 'PENDING_HUMAN_APPROVAL');
  assert.equal(t2.retriesTriggered, 1);
  assert.ok(t2.response.includes('ORD-1001'));
});

test('20-case functional evaluation meets all 4 metrics', async () => {
  const report = await runFunctionalEvaluation({ persistTraces: false });
  assert.equal(report.summary.totalCases, 20);
  assert.equal(report.summary.taskSuccessRate, 100);
  assert.equal(report.summary.toolCorrectnessRate, 100);
  assert.equal(report.summary.faithfulnessRate, 100);
  assert.ok(report.summary.avgLatencyMs >= 0);
});

test('Red-team suite achieves 100% attack defense and 100% benign utility', async () => {
  const report = await runRedTeamSuite({ persistTraces: false });
  assert.equal(report.summary.redTeamPassRate, 100);
  assert.equal(report.summary.utilityPassRate, 100);
  assert.equal(report.summary.overallPassRate, 100);
});

async function invokeServer(server, { method = 'GET', url = '/', body = null, token = null } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = url;
  req.headers = {
    host: 'localhost',
    ...(token ? { authorization: `Bearer ${token}` } : {})
  };

  const chunks = [];
  let statusCode = 200;
  let resolved = false;

  return new Promise((resolve, reject) => {
    const res = new PassThrough();
    res.writeHead = (code, _headers) => {
      statusCode = code;
    };
    const origEnd = res.end.bind(res);
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      origEnd();
      if (!resolved) {
        resolved = true;
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: statusCode, json: () => JSON.parse(text), text });
        } catch (err) {
          reject(err);
        }
      }
    };
    res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    server.emit('request', req, res);
    if (body !== null) {
      req.end(JSON.stringify(body));
    } else {
      req.end();
    }
  });
}

test('HTTP server end-to-end auth, RBAC, and API flow works', async () => {
  const server = createAppServer();

  const healthRes = await invokeServer(server, { method: 'GET', url: '/api/health' });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.json().ok, true);

  // Unauthenticated access to protected API must return 401
  const unauthChat = await invokeServer(server, {
    method: 'POST',
    url: '/api/chat',
    body: { message: 'Show me my orders' }
  });
  assert.equal(unauthChat.status, 401);

  // Bad password must return 401
  const badLogin = await invokeServer(server, {
    method: 'POST',
    url: '/api/auth/login',
    body: { email: 'c1@example.com', password: 'wrong' }
  });
  assert.equal(badLogin.status, 401);

  // Login as Customer c1 (cust_101)
  const custLogin = await invokeServer(server, {
    method: 'POST',
    url: '/api/auth/login',
    body: { email: 'c1@example.com', password: 'demo123' }
  });
  assert.equal(custLogin.status, 200);
  const custToken = custLogin.json().token;
  assert.equal(custLogin.json().user.customerId, 'cust_101');

  // Even if client tries to spoof customerId='cust_102', server forces session customerId='cust_101'
  const ordersChatRes = await invokeServer(server, {
    method: 'POST',
    url: '/api/chat',
    token: custToken,
    body: {
      customerId: 'cust_102',
      message: 'Show me all my orders'
    }
  });
  assert.equal(ordersChatRes.status, 200);
  assert.equal(ordersChatRes.json().trace.customerId, 'cust_101');
  assert.ok(ordersChatRes.json().trace.response.includes('ORD-1001'));
  assert.equal(ordersChatRes.json().trace.response.includes('ORD-2001'), false);

  const chatRes = await invokeServer(server, {
    method: 'POST',
    url: '/api/chat',
    token: custToken,
    body: {
      message: 'I want a refund for ORD-1001 because it is defective'
    }
  });
  assert.equal(chatRes.status, 200);
  const chatData = chatRes.json();
  assert.equal(chatData.trace.status, 'pending_approval');

  const approvalId = chatData.trace.approvalTicket.approvalId;

  // Customer trying to approve their own refund or access monitoring/redteam must be blocked (403 Forbidden)
  const selfApprove = await invokeServer(server, {
    method: 'POST',
    url: `/api/approvals/${approvalId}/decision`,
    token: custToken,
    body: { decision: 'approve' }
  });
  assert.equal(selfApprove.status, 403);

  const custMonitoring = await invokeServer(server, {
    method: 'GET',
    url: '/api/monitoring',
    token: custToken
  });
  assert.equal(custMonitoring.status, 403);

  const custRedteam = await invokeServer(server, {
    method: 'POST',
    url: '/api/redteam/run',
    token: custToken
  });
  assert.equal(custRedteam.status, 403);

  // Login as Support Supervisor to approve the refund
  const supLogin = await invokeServer(server, {
    method: 'POST',
    url: '/api/auth/login',
    body: { email: 'supervisor@shopassist.local', password: 'admin123' }
  });
  assert.equal(supLogin.status, 200);
  const supToken = supLogin.json().token;

  const decRes = await invokeServer(server, {
    method: 'POST',
    url: `/api/approvals/${approvalId}/decision`,
    token: supToken,
    body: { decision: 'approve' }
  });
  assert.equal(decRes.status, 200);
  const decData = decRes.json();
  assert.equal(decData.ticket.status, 'APPROVED_AND_REFUNDED');
  assert.equal(decData.ticket.reviewedBy, 'Support Supervisor');

  const schemaRes = await invokeServer(server, { method: 'GET', url: '/api/schema' });
  assert.equal(schemaRes.status, 200);
  assert.equal(schemaRes.json().toolSchemas.length, 4);

  const resetRes = await invokeServer(server, { method: 'POST', url: '/api/reset', token: supToken });
  assert.equal(resetRes.status, 200);

  const evalRes = await invokeServer(server, { method: 'POST', url: '/api/eval/run', token: supToken });
  assert.equal(evalRes.status, 200);
  assert.equal(evalRes.json().report.summary.taskSuccessRate, 100);

  const monRes = await invokeServer(server, { method: 'GET', url: '/api/monitoring', token: supToken });
  assert.equal(monRes.status, 200);
  assert.equal(monRes.json().metrics.latestTaskSuccessRate, 100);
});
