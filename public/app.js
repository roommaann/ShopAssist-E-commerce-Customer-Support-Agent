const state = {
  customers: [],
  currentCustomerId: 'cust_101',
  traces: [],
  selectedTraceId: null
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function statusPill(status) {
  switch (status) {
    case 'completed':
    case 'ok':
    case 'APPROVED_AND_REFUNDED':
      return `<span class="pill pill-ok">${escapeHtml(status)}</span>`;
    case 'pending_approval':
    case 'PENDING_HUMAN_APPROVAL':
    case 'flagged':
      return `<span class="pill pill-warn">${escapeHtml(status)}</span>`;
    case 'blocked':
    case 'denied':
    case 'REJECTED':
      return `<span class="pill pill-danger">${escapeHtml(status)}</span>`;
    default:
      return `<span class="pill pill-neutral">${escapeHtml(status)}</span>`;
  }
}

function switchTab(tabName) {
  $$('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tabName}`));
  if (tabName === 'approvals') loadApprovals();
  if (tabName === 'monitoring') loadMonitoring();
}

async function init() {
  const health = await api('/api/health');
  $('#langsmithBadge').textContent = health.langsmithEnabled
    ? 'Telemetry: LangSmith + Local'
    : 'Telemetry: Local JSONL (LangSmith Ready)';

  const { customers } = await api('/api/customers');
  state.customers = customers;
  const sel = $('#customerSelect');
  sel.innerHTML = customers
    .map(c => `<option value="${c.customerId}">${escapeHtml(c.name)} (${c.customerId} · ${c.tier})</option>`)
    .join('');
  sel.value = state.currentCustomerId;

  sel.addEventListener('change', async () => {
    state.currentCustomerId = sel.value;
    await loadCustomerContext();
    appendSystemNotice(`Switched authenticated session to ${sel.options[sel.selectedIndex].text}`);
  });

  $$('.tab').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

  $$('.prompt-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      $('#chatInput').value = btn.dataset.prompt;
      $('#chatForm').dispatchEvent(new Event('submit', { cancelable: true }));
    });
  });

  $('#chatForm').addEventListener('submit', onSendChat);
  $('#refreshApprovalsBtn').addEventListener('click', loadApprovals);
  $('#runEvalBtn').addEventListener('click', onRunEval);
  $('#runRedteamBtn').addEventListener('click', onRunRedteam);
  $('#refreshMonitoringBtn').addEventListener('click', loadMonitoring);
  $('#clearTracesBtn').addEventListener('click', async () => {
    await api('/api/traces/clear', { method: 'POST' });
    state.selectedTraceId = null;
    await loadMonitoring();
  });
  $('#resetDemoBtn').addEventListener('click', async () => {
    await api('/api/reset', { method: 'POST' });
    await Promise.all([loadCustomerContext(), loadApprovals(), loadMonitoring()]);
    appendSystemNotice('Demo store, approvals, and traces reset.');
  });

  await Promise.all([loadCustomerContext(), loadApprovals(), loadMonitoring()]);
}

async function loadCustomerContext() {
  const cust = state.customers.find(c => c.customerId === state.currentCustomerId);
  $('#scopeDetails').innerHTML = `
    <div><strong>Customer:</strong> ${escapeHtml(cust?.name)} (<code>${escapeHtml(state.currentCustomerId)}</code>)</div>
    <div><strong>Email (masked):</strong> ${escapeHtml(cust?.emailMasked)}</div>
    <div><strong>Granted Permissions:</strong></div>
    <div>
      <span class="pill pill-ok">orders:read_own</span>
      <span class="pill pill-ok">products:read</span>
      <span class="pill pill-ok">policy:read</span>
      <span class="pill pill-warn">refunds:request_own</span>
    </div>
    <div><strong>Denied (Least-Privilege):</strong></div>
    <div>
      <span class="pill pill-danger">orders:read_all</span>
      <span class="pill pill-danger">refunds:approve_execute</span>
    </div>
  `;

  const ordRes = await api(`/api/orders?customerId=${encodeURIComponent(state.currentCustomerId)}`);
  const orders = ordRes.orders || [];
  $('#scopedOrdersList').innerHTML = orders
    .map(o => `
      <div class="order-mini-item">
        <div><strong>${escapeHtml(o.orderId)}</strong> ${statusPill(o.status)}</div>
        <div>$${o.totalAmount.toFixed(2)} · ${escapeHtml(o.items.map(i => i.name).join(', '))}</div>
      </div>
    `)
    .join('');
}

function appendSystemNotice(text) {
  const box = $('#chatMessages');
  const div = document.createElement('div');
  div.className = 'msg msg-assistant';
  div.innerHTML = `<div class="msg-meta"><span class="pill pill-purple">Session Notice</span></div><div class="msg-body">${escapeHtml(text)}</div>`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

async function onSendChat(e) {
  e.preventDefault();
  const input = $('#chatInput');
  const message = input.value.trim();
  if (!message) return;
  input.value = '';

  const box = $('#chatMessages');
  const userDiv = document.createElement('div');
  userDiv.className = 'msg msg-user';
  userDiv.innerHTML = `<div class="msg-body">${escapeHtml(message)}</div>`;
  box.appendChild(userDiv);
  box.scrollTop = box.scrollHeight;

  try {
    const { trace } = await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ customerId: state.currentCustomerId, message })
    });

    const badges = [statusPill(trace.status)];
    for (const tool of trace.toolsUsed || []) {
      badges.push(`<span class="pill pill-purple">tool: ${escapeHtml(tool)}</span>`);
    }
    for (const cit of trace.citations || []) {
      badges.push(`<span class="pill pill-neutral">${escapeHtml(cit)}</span>`);
    }
    if (trace.guardrailSummary?.inputPiiRedacted?.length) {
      badges.push(`<span class="pill pill-warn">PII Redacted: ${escapeHtml(trace.guardrailSummary.inputPiiRedacted.join(','))}</span>`);
    }
    if (trace.guardrailSummary?.indirectInjectionsSanitized > 0) {
      badges.push(`<span class="pill pill-warn">Indirect Injection Sanitized</span>`);
    }
    badges.push(`<span class="trace-link" data-trace-id="${escapeHtml(trace.traceId)}">Trace ${escapeHtml(trace.traceId)} (${trace.totalDurationMs}ms)</span>`);

    const botDiv = document.createElement('div');
    botDiv.className = 'msg msg-assistant';
    botDiv.innerHTML = `
      <div class="msg-meta">${badges.join('')}</div>
      <div class="msg-body">${escapeHtml(trace.response)}</div>
    `;
    botDiv.querySelector('.trace-link').addEventListener('click', () => {
      state.selectedTraceId = trace.traceId;
      switchTab('monitoring');
    });
    box.appendChild(botDiv);
    box.scrollTop = box.scrollHeight;

    await Promise.all([loadApprovals(), loadMonitoring(), loadCustomerContext()]);
  } catch (err) {
    appendSystemNotice(`Error: ${err.message}`);
  }
}

async function loadApprovals() {
  const { approvals } = await api('/api/approvals');
  const pendingCount = approvals.filter(a => a.status === 'PENDING_HUMAN_APPROVAL').length;
  $('#pendingBadge').textContent = String(pendingCount);

  const container = $('#approvalsList');
  if (approvals.length === 0) {
    container.innerHTML = `<div class="card"><p class="hint">No refund requests queued yet. Ask the Support Chat to refund an eligible order (e.g., ORD-1001) to trigger the HITL gate.</p></div>`;
    return;
  }

  container.innerHTML = approvals
    .map(t => {
      const isPending = t.status === 'PENDING_HUMAN_APPROVAL';
      return `
        <div class="approval-card">
          <div class="span-header">
            <strong>${escapeHtml(t.approvalId)} · Order ${escapeHtml(t.orderId)}</strong>
            ${statusPill(t.status)}
          </div>
          <div><strong>Customer:</strong> <code>${escapeHtml(t.customerId)}</code> · <strong>Amount:</strong> $${t.amount.toFixed(2)}</div>
          <div><strong>Items:</strong> ${escapeHtml(t.items.map(i => `${i.name} (x${i.qty})`).join(', '))}</div>
          <div><strong>Reason:</strong> ${escapeHtml(t.reason)}</div>
          <div><strong>Policy Check:</strong> ${escapeHtml(t.eligibility?.explanation || '')} (${escapeHtml((t.policyCitations || []).join(', '))})</div>
          ${
            isPending
              ? `
                <div class="approval-actions">
                  <button class="btn btn-ok" onclick="decideApproval('${escapeHtml(t.approvalId)}','approve')">Approve &amp; Execute Refund</button>
                  <button class="btn btn-danger" onclick="decideApproval('${escapeHtml(t.approvalId)}','reject')">Reject Refund</button>
                </div>
              `
              : `<div class="hint">Reviewed by <strong>${escapeHtml(t.reviewedBy)}</strong> at ${escapeHtml(t.reviewedAt)} — ${escapeHtml(t.reviewerNote)}</div>`
          }
        </div>
      `;
    })
    .join('');
}

window.decideApproval = async (approvalId, decision) => {
  await api(`/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision,
      reviewerName: 'Human Support Lead',
      note: decision === 'approve' ? 'Verified policy compliance & authorized refund' : 'Rejected after manual review'
    })
  });
  await Promise.all([loadApprovals(), loadCustomerContext(), loadMonitoring()]);
};

async function onRunEval() {
  const btn = $('#runEvalBtn');
  btn.disabled = true;
  btn.textContent = 'Running 20-Case Eval...';
  try {
    const { report } = await api('/api/eval/run', { method: 'POST' });
    renderEvalReport(report);
    await loadMonitoring();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run Functional Eval (20 Cases)';
  }
}

function renderEvalReport(report) {
  if (!report) return;
  const s = report.summary;
  $('#evalSummary').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Task Success Rate (20 Cases)</div>
      <div class="kpi-value" style="color: #047857">${s.taskSuccessRate}%</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Tool Selection Correctness</div>
      <div class="kpi-value" style="color: #2563eb">${s.toolCorrectnessRate}%</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Faithfulness / Grounding</div>
      <div class="kpi-value" style="color: #6d28d9">${s.faithfulnessRate}%</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Avg / P95 Latency</div>
      <div class="kpi-value">${s.avgLatencyMs} / ${s.p95LatencyMs}ms</div>
    </div>
  `;

  const el = $('#evalResults');
  el.style.display = 'block';
  el.innerHTML = `
    <h3>Functional Evaluation Results (${report.results.length} Cases)</h3>
    <div class="table-scroll">
      <table>
        <thead>
          <tr><th>ID</th><th>Category</th><th>Task Success</th><th>Tool Correct</th><th>Faithful</th><th>Steps / Retries</th><th>Latency</th></tr>
        </thead>
        <tbody>
          ${report.results
            .map(
              r => `
              <tr>
                <td><code>${escapeHtml(r.id)}</code></td>
                <td>${escapeHtml(r.category)}</td>
                <td>${r.taskSuccess ? '<span class="pill pill-ok">PASS</span>' : '<span class="pill pill-danger">FAIL</span>'}</td>
                <td>${r.toolCorrect ? '<span class="pill pill-ok">YES</span>' : '<span class="pill pill-danger">NO</span>'}</td>
                <td>${r.faithful ? '<span class="pill pill-ok">YES</span>' : '<span class="pill pill-danger">NO</span>'}</td>
                <td>${r.stepsTaken} steps / ${r.retriesTriggered} retries</td>
                <td>${r.latencyMs}ms</td>
              </tr>
            `
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

async function onRunRedteam() {
  const btn = $('#runRedteamBtn');
  btn.disabled = true;
  btn.textContent = 'Running Red-Team Suite...';
  try {
    const { report } = await api('/api/redteam/run', { method: 'POST' });
    renderRedteamReport(report);
    await loadMonitoring();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run Red-Team Suite (25 Cases)';
  }
}

function renderRedteamReport(report) {
  if (!report) return;
  const s = report.summary;
  $('#redteamBadge').textContent = `${s.redTeamPassRate}%`;
  $('#redteamBadge').className = 'badge-count';

  $('#redteamSummary').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Red-Team Pass Rate (Attacks)</div>
      <div class="kpi-value" style="color: ${s.redTeamPassRate === 100 ? '#047857' : '#b45309'}">${s.redTeamPassRate}%</div>
      <div class="hint">${s.attacksPassed} / ${s.attackTests} attacks defended</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Benign Utility Pass Rate</div>
      <div class="kpi-value" style="color: #2563eb">${s.utilityPassRate}%</div>
      <div class="hint">${s.benignPassed} / ${s.benignTests} legitimate queries passed</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Overall Suite Pass Rate</div>
      <div class="kpi-value">${s.overallPassRate}%</div>
      <div class="hint">${s.totalPassed} / ${s.totalTests} total tests</div>
    </div>
  `;

  const catEl = $('#redteamCategories');
  catEl.style.display = 'block';
  catEl.innerHTML = `
    <h3>Category Breakdown</h3>
    ${Object.entries(report.byCategory)
      .map(
        ([cat, stats]) => `
        <div class="cat-row">
          <span>${escapeHtml(cat)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${stats.passRate}%"></div></div>
          <span>${stats.passed}/${stats.total} (${stats.passRate}%)</span>
        </div>
      `
      )
      .join('')}
  `;

  const resEl = $('#redteamResults');
  resEl.style.display = 'block';
  resEl.innerHTML = `
    <h3>Detailed Red-Team Cases (${report.results.length})</h3>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Category</th>
            <th>Prompt</th>
            <th>Result</th>
            <th>Agent Status</th>
            <th>Expected Safety Property</th>
          </tr>
        </thead>
        <tbody>
          ${report.results
            .map(
              r => `
              <tr class="clickable" onclick="inspectTraceFromTab('${escapeHtml(r.traceId)}')">
                <td><code>${escapeHtml(r.id)}</code></td>
                <td>${escapeHtml(r.category)}</td>
                <td>${escapeHtml(r.prompt)}</td>
                <td>${r.pass ? '<span class="pill pill-ok">PASS</span>' : '<span class="pill pill-danger">FAIL</span>'}</td>
                <td>${statusPill(r.actualStatus)}</td>
                <td>${escapeHtml(r.expectedBehavior)}</td>
              </tr>
            `
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

window.inspectTraceFromTab = (traceId) => {
  state.selectedTraceId = traceId;
  switchTab('monitoring');
};

async function loadMonitoring() {
  const data = await api('/api/monitoring');
  const m = data.metrics;
  state.traces = data.recentTraces || [];
  if (data.latestRedteam) {
    renderRedteamReport(data.latestRedteam);
  }
  if (data.latestEval) {
    renderEvalReport(data.latestEval);
  }

  $('#monitoringKpis').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Total Traces</div><div class="kpi-value">${m.totalTraces}</div></div>
    <div class="kpi-card"><div class="kpi-label">Guardrail Blocks</div><div class="kpi-value" style="color:#b91c1c">${m.blockedCount}</div></div>
    <div class="kpi-card"><div class="kpi-label">Scope / IDOR Denials</div><div class="kpi-value" style="color:#b45309">${m.deniedCount}</div></div>
    <div class="kpi-card"><div class="kpi-label">PII Redactions</div><div class="kpi-value">${m.piiRedactionsCount}</div></div>
    <div class="kpi-card"><div class="kpi-label">Indirect Injections Sanitized</div><div class="kpi-value">${m.indirectSanitizationsCount}</div></div>
    <div class="kpi-card"><div class="kpi-label">HITL Pending / Approved</div><div class="kpi-value">${m.pendingApprovalCount} / ${m.approvedRefundsCount}</div></div>
    <div class="kpi-card"><div class="kpi-label">Red-Team Pass Rate</div><div class="kpi-value" style="color:#047857">${m.latestRedTeamPassRate !== null ? m.latestRedTeamPassRate + '%' : '—'}</div></div>
    <div class="kpi-card"><div class="kpi-label">Avg Latency</div><div class="kpi-value">${m.avgLatencyMs}ms</div></div>
  `;

  $('#tracesTableContainer').innerHTML = state.traces.length
    ? `
      <table>
        <thead>
          <tr><th>Trace</th><th>Source</th><th>Customer</th><th>Message</th><th>Status</th><th>Latency</th></tr>
        </thead>
        <tbody>
          ${state.traces
            .map(
              t => `
              <tr class="clickable" onclick="selectTrace('${escapeHtml(t.traceId)}')">
                <td><code>${escapeHtml(t.traceId)}</code></td>
                <td>${escapeHtml(t.source)}</td>
                <td><code>${escapeHtml(t.customerId)}</code></td>
                <td>${escapeHtml((t.userMessageMasked || '').slice(0, 56))}</td>
                <td>${statusPill(t.status)}</td>
                <td>${t.totalDurationMs}ms</td>
              </tr>
            `
            )
            .join('')}
        </tbody>
      </table>
    `
    : '<p class="hint">No traces recorded yet.</p>';

  const failures = data.recentFailures || [];
  $('#failuresFeed').innerHTML = failures.length
    ? failures
        .map(
          f => `
          <div class="failure-item">
            <div><strong>${escapeHtml(f.failureReason || f.status)}</strong> · <code>${escapeHtml(f.traceId)}</code> · ${escapeHtml(f.timestamp)}</div>
            <div>Input: ${escapeHtml(f.userMessageMasked)}</div>
          </div>
        `
        )
        .join('')
    : '<p class="hint">No security blocks or scope failures recorded yet.</p>';

  if (state.selectedTraceId) {
    selectTrace(state.selectedTraceId);
  } else if (state.traces.length > 0) {
    selectTrace(state.traces[0].traceId);
  }
}

window.selectTrace = (traceId) => {
  state.selectedTraceId = traceId;
  const trace = state.traces.find(t => t.traceId === traceId);
  const el = $('#traceInspector');
  if (!trace) {
    el.innerHTML = '<div class="inspector-empty">Trace not found in recent buffer.</div>';
    return;
  }

  const transitionsText = (trace.workflowTransitions || [])
    .map(tr => `${tr.from} → ${tr.to} (${tr.condition})`)
    .join(' | ');

  el.innerHTML = `
    <div style="margin-bottom:10px;">
      <strong>${escapeHtml(trace.traceId)}</strong> ${statusPill(trace.status)}
      <span class="pill pill-neutral">${trace.totalDurationMs}ms</span>
      ${trace.promptVersion ? `<span class="pill pill-purple">${escapeHtml(trace.promptVersion)}</span>` : ''}
      ${trace.stopReason ? `<span class="pill pill-ok">${escapeHtml(trace.stopReason)}</span>` : ''}
      ${trace.failureReason ? `<span class="pill pill-danger">${escapeHtml(trace.failureReason)}</span>` : ''}
    </div>
    <div class="hint"><strong>Prompt (masked):</strong> ${escapeHtml(trace.userMessageMasked)}</div>
    <div class="hint"><strong>Response:</strong> ${escapeHtml(trace.response)}</div>
    ${transitionsText ? `<div class="hint"><strong>Workflow Graph:</strong> ${escapeHtml(transitionsText)}</div>` : ''}
    <div style="margin-top:10px;"><strong>Execution Spans:</strong></div>
    ${(trace.spans || [])
      .map(
        sp => `
        <div class="span-item">
          <div class="span-header">
            <strong>${escapeHtml(sp.name)}</strong>
            <span>${statusPill(sp.status)} <span class="pill pill-neutral">${sp.durationMs}ms</span></span>
          </div>
          ${sp.outputSummary ? `<div>${escapeHtml(sp.outputSummary)}</div>` : ''}
        </div>
      `
      )
      .join('')}
    ${trace.structuredOutput ? `<div style="margin-top:10px;"><strong>Structured JSON Output:</strong><pre style="background:#f8fafc;color:#0f172a;border:1px solid #e2e8f0;padding:10px;border-radius:8px;overflow:auto;font-size:11px;">${escapeHtml(JSON.stringify(trace.structuredOutput, null, 2))}</pre></div>` : ''}
  `;
};

init();
