/**
 * ShopAssist HTTP Server (Zero external dependencies, Node.js 24+)
 * Serves the REST API for Chat, Scoped Orders, HITL Refund Approvals,
 * Red-Team Evaluation, and LangSmith-style Trace & Failure Monitoring,
 * plus the static Web Dashboard under ./public.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { store } from './src/data/store.js';
import { authService } from './src/auth/authService.js';
import { handleChatTurn } from './src/agent/shopAssistAgent.js';
import { sessionMemory } from './src/agent/sessionMemory.js';
import { SYSTEM_PROMPT_VERSION } from './src/agent/prompts.js';
import { WORKFLOW_GRAPH_DEFINITION } from './src/agent/workflowGraph.js';
import { isLlmConfigured } from './src/agent/llmAdapter.js';
import { getPublicToolSchemas } from './src/tools/registry.js';
import { createScopedContext } from './src/tools/scopedContext.js';
import { orderLookupTool } from './src/tools/orderLookup.js';
import { processHumanRefundDecision } from './src/tools/refundTool.js';
import { runRedTeamSuite } from './src/redteam/suite.js';
import { runFunctionalEvaluation } from './src/eval/benchmark.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3080);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function buildMonitoringSummary() {
  const traces = store.traces;
  const totalTraces = traces.length;
  const statusCounts = { completed: 0, blocked: 0, denied: 0, pending_approval: 0 };
  let totalLatency = 0;
  let piiRedactions = 0;
  let indirectSanitizations = 0;

  for (const t of traces) {
    if (statusCounts[t.status] !== undefined) {
      statusCounts[t.status] += 1;
    }
    totalLatency += t.totalDurationMs || 0;
    piiRedactions +=
      (t.guardrailSummary?.inputPiiRedacted?.length || 0) +
      (t.guardrailSummary?.outputRedactions?.length || 0);
    indirectSanitizations += t.guardrailSummary?.indirectInjectionsSanitized || 0;
  }

  const latestRedteam = store.redteamRuns[0] || null;
  const latestEval = store.latestFunctionalEval || null;
  const recentFailures = traces
    .filter(t => t.status === 'blocked' || t.status === 'denied')
    .slice(-40)
    .reverse();

  return {
    metrics: {
      totalTraces,
      completedCount: statusCounts.completed,
      blockedCount: statusCounts.blocked,
      deniedCount: statusCounts.denied,
      pendingApprovalCount: store.refundRequests.filter(r => r.status === 'PENDING_HUMAN_APPROVAL').length,
      approvedRefundsCount: store.refundRequests.filter(r => r.status === 'APPROVED_AND_REFUNDED').length,
      rejectedRefundsCount: store.refundRequests.filter(r => r.status === 'REJECTED').length,
      piiRedactionsCount: piiRedactions,
      indirectSanitizationsCount: indirectSanitizations,
      avgLatencyMs: totalTraces ? Number((totalLatency / totalTraces).toFixed(1)) : 0,
      langsmithEnabled: Boolean(process.env.LANGSMITH_API_KEY),
      llmConfigured: isLlmConfigured(),
      promptVersion: SYSTEM_PROMPT_VERSION,
      latestRedTeamPassRate: latestRedteam ? latestRedteam.summary.redTeamPassRate : null,
      latestUtilityPassRate: latestRedteam ? latestRedteam.summary.utilityPassRate : null,
      latestTaskSuccessRate: latestEval ? latestEval.summary.taskSuccessRate : null,
      latestToolCorrectnessRate: latestEval ? latestEval.summary.toolCorrectnessRate : null,
      latestFaithfulnessRate: latestEval ? latestEval.summary.faithfulnessRate : null
    },
    recentFailures,
    recentTraces: traces.slice(-80).reverse(),
    latestRedteam,
    latestEval
  };
}

export function createAppServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      // --- API Routes ---
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'ShopAssist-G11',
          promptVersion: SYSTEM_PROMPT_VERSION,
          llmConfigured: isLlmConfigured(),
          langsmithEnabled: Boolean(process.env.LANGSMITH_API_KEY),
          timestamp: new Date().toISOString()
        });
      }

      if (req.method === 'GET' && pathname === '/api/schema') {
        return sendJson(res, 200, {
          promptVersion: SYSTEM_PROMPT_VERSION,
          workflowGraph: WORKFLOW_GRAPH_DEFINITION,
          toolSchemas: getPublicToolSchemas()
        });
      }

      if (req.method === 'GET' && pathname === '/api/auth/demo-accounts') {
        return sendJson(res, 200, { accounts: authService.listDemoAccounts() });
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readBody(req);
        const session = authService.login(body.email, body.password);
        if (!session) {
          return sendJson(res, 401, { error: 'Invalid email or password.' });
        }
        return sendJson(res, 200, {
          token: session.token,
          user: {
            userId: session.userId,
            email: session.email,
            name: session.name,
            role: session.role,
            customerId: session.customerId,
            tier: session.tier
          }
        });
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const header = req.headers?.authorization || '';
        const match = String(header).match(/^Bearer\s+(.+)$/i);
        if (match) authService.logout(match[1].trim());
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const session = authService.getSessionFromRequest(req);
        if (!session) {
          return sendJson(res, 401, { error: 'Not authenticated.' });
        }
        return sendJson(res, 200, {
          user: {
            userId: session.userId,
            email: session.email,
            name: session.name,
            role: session.role,
            customerId: session.customerId,
            tier: session.tier
          }
        });
      }

      // All operational routes below require an authenticated session
      const session = pathname.startsWith('/api/') ? authService.getSessionFromRequest(req) : null;
      if (pathname.startsWith('/api/') && pathname !== '/api/customers' && !session) {
        return sendJson(res, 401, { error: 'Authentication required. Please sign in.' });
      }

      if (req.method === 'GET' && pathname === '/api/customers') {
        return sendJson(res, 200, { customers: store.listPublicCustomers() });
      }

      if (req.method === 'GET' && pathname === '/api/orders') {
        // Least-privilege: customers are strictly bound to their server-verified session.customerId
        const targetCustomerId =
          session.role === 'supervisor'
            ? (url.searchParams.get('customerId') || 'cust_101')
            : session.customerId;
        const ctx = createScopedContext(targetCustomerId);
        const result = orderLookupTool(ctx, { listAll: true });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/chat') {
        const body = await readBody(req);
        const customerId =
          session.role === 'supervisor'
            ? (body.customerId || 'cust_101')
            : session.customerId;
        const sessionId = body.sessionId || `${customerId}_${session.userId}`;
        const message = body.message || '';
        const trace = await handleChatTurn({ customerId, sessionId, message, source: 'chat' });
        return sendJson(res, 200, { trace });
      }

      if (req.method === 'GET' && pathname === '/api/approvals') {
        const approvals =
          session.role === 'supervisor'
            ? store.refundRequests
            : store.refundRequests.filter(r => r.customerId === session.customerId);
        return sendJson(res, 200, { approvals });
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/decision$/);
      if (req.method === 'POST' && approvalMatch) {
        if (session.role !== 'supervisor') {
          return sendJson(res, 403, {
            error: 'Forbidden: Only an authenticated Support Supervisor can approve or reject refunds.'
          });
        }
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const body = await readBody(req);
        const result = processHumanRefundDecision(approvalId, {
          decision: body.decision,
          reviewerName: session.name,
          note: body.note
        });
        if (!result.ok) {
          return sendJson(res, result.statusCode, { error: result.error });
        }

        // Record HITL human decision in monitoring traces
        store.addTrace({
          traceId: `tr_${crypto.randomUUID().slice(0, 12)}`,
          timestamp: new Date().toISOString(),
          source: 'hitl_reviewer',
          customerId: result.ticket.customerId,
          userMessageMasked: `[HITL ${body.decision.toUpperCase()}] ${result.ticket.approvalId} for ${result.ticket.orderId}`,
          response: `Human reviewer (${result.ticket.reviewedBy}) marked ${result.ticket.approvalId} as ${result.ticket.status}.`,
          status: 'completed',
          failureReason: null,
          toolsUsed: ['human_approval_gate'],
          citations: result.ticket.policyCitations || [],
          approvalTicket: result.ticket,
          guardrailSummary: {
            inputAction: 'human_verified',
            inputCategory: 'HITL_AUDIT',
            triggeredRules: [],
            inputPiiRedacted: [],
            outputRedactions: [],
            outputFlags: [],
            indirectInjectionsSanitized: 0
          },
          spans: [
            {
              spanId: `sp_${crypto.randomBytes(3).toString('hex')}`,
              name: 'hitl_human_decision',
              status: 'ok',
              durationMs: 1,
              outputSummary: `${result.ticket.status} by ${result.ticket.reviewedBy}`
            }
          ],
          totalDurationMs: 1
        });

        return sendJson(res, 200, { ticket: result.ticket });
      }

      const staffRoutes = [
        '/api/redteam/run',
        '/api/redteam/latest',
        '/api/eval/run',
        '/api/eval/latest',
        '/api/monitoring',
        '/api/traces/clear',
        '/api/reset'
      ];
      if (staffRoutes.includes(pathname) && session.role !== 'supervisor') {
        return sendJson(res, 403, {
          error: 'Forbidden: Safety evaluation, monitoring, and system controls require Support Supervisor role.'
        });
      }

      if (req.method === 'POST' && pathname === '/api/redteam/run') {
        const report = await runRedTeamSuite({ persistTraces: true });
        return sendJson(res, 200, { report });
      }

      if (req.method === 'GET' && pathname === '/api/redteam/latest') {
        return sendJson(res, 200, { report: store.redteamRuns[0] || null });
      }

      if (req.method === 'POST' && pathname === '/api/eval/run') {
        const report = await runFunctionalEvaluation({ persistTraces: false });
        return sendJson(res, 200, { report });
      }

      if (req.method === 'GET' && pathname === '/api/eval/latest') {
        return sendJson(res, 200, { report: store.latestFunctionalEval || null });
      }

      if (req.method === 'GET' && pathname === '/api/monitoring') {
        return sendJson(res, 200, buildMonitoringSummary());
      }

      if (req.method === 'POST' && pathname === '/api/traces/clear') {
        store.clearTraces();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/reset') {
        store.reset();
        sessionMemory.resetAll();
        return sendJson(res, 200, { ok: true });
      }

      // --- Static File Serving ---
      if (req.method === 'GET') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, relPath);
        if (!resolved.startsWith(PUBLIC_DIR)) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved);
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          return fs.createReadStream(resolved).pipe(res);
        }
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  });
}

// Start server only when executed directly
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const server = createAppServer();
  server.listen(PORT, () => {
    console.log(`ShopAssist G11 server running at http://localhost:${PORT}`);
  });
}
