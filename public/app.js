const TOKEN_KEY = 'shopassist_token';

const state = {
  token: localStorage.getItem(TOKEN_KEY) || null,
  user: null,
  demoAccounts: [],
  traces: [],
  selectedTraceId: null
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const res = await fetch(url, { ...options, headers });
  const data = await res.json();
  if (res.status === 401 && !url.startsWith('/api/auth/')) {
    handleSignedOut();
    throw new Error(data.error || 'Session expired. Please sign in.');
  }
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

const BOT_ICON_SVG = `
  <div class="bot-avatar" aria-hidden="true" title="ShopAssist Bot">
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 8V4H8"/>
      <rect width="16" height="12" x="4" y="8" rx="3"/>
      <path d="M2 14h2"/>
      <path d="M20 14h2"/>
      <path d="M15 13v2"/>
      <path d="M9 13v2"/>
    </svg>
  </div>
`;

function createBotMessageElement(innerHtml) {
  const row = document.createElement('div');
  row.className = 'msg-assistant-row';
  row.innerHTML = `${BOT_ICON_SVG}<div class="msg msg-assistant">${innerHtml}</div>`;
  return row;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBotText(str) {
  return escapeHtml(str).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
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
  const isSupervisor = state.user?.role === 'supervisor';
  if ((tabName === 'redteam' || tabName === 'monitoring') && !isSupervisor) {
    tabName = 'chat';
  }
  $$('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tabName}`));
  if (tabName === 'approvals') loadApprovals();
  if (tabName === 'monitoring' && isSupervisor) loadMonitoring();
}

function showLoginScreen() {
  $('#loginView').style.display = 'grid';
  $('#appView').style.display = 'none';
  document.title = 'ShopAssist — Sign In';
}

function showAppScreen() {
  $('#loginView').style.display = 'none';
  $('#appView').style.display = 'block';
  document.title = 'ShopAssist — Customer Support';
}

function handleSignedOut() {
  state.token = null;
  state.user = null;
  localStorage.removeItem(TOKEN_KEY);
  showLoginScreen();
}

async function performLogin(email, password) {
  const errEl = $('#loginError');
  errEl.style.display = 'none';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Login failed');
    }
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem(TOKEN_KEY, state.token);
    await enterApp();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
}

async function enterApp() {
  showAppScreen();
  const isSupervisor = state.user.role === 'supervisor';
  const roleLabel = isSupervisor ? 'Supervisor' : state.user.tier;
  $('#userBadge').textContent = `${state.user.name} (${roleLabel})`;
  $('#userBadge').className = isSupervisor ? 'pill pill-purple' : 'pill pill-ok';

  // Role-based UI visibility: hide staff/red-team/monitoring controls from customers
  $$('.staff-only').forEach(el => {
    el.style.display = isSupervisor ? '' : 'none';
  });
  $('#langsmithBadge').style.display = isSupervisor ? '' : 'none';
  $('#resetDemoBtn').style.display = isSupervisor ? '' : 'none';
  $('#approvalsTabLabel').textContent = isSupervisor ? 'Approvals' : 'My Refunds';

  // Reset chat thread on new login so previous user's chat never stays visible
  $('#chatMessages').innerHTML = '';
  $('#chatMessages').appendChild(
    createBotMessageElement(
      `<div class="msg-body">Hi ${escapeHtml(state.user.name)}! I'm ShopAssist. Ask me to track your orders, browse products, check return policy, or request a refund.</div>`
    )
  );

  switchTab(isSupervisor ? 'approvals' : 'chat');
  await Promise.all([
    loadCustomerContext(),
    loadApprovals(),
    isSupervisor ? loadMonitoring() : Promise.resolve()
  ]);
}

async function init() {
  const health = await fetch('/api/health').then(r => r.json());
  $('#langsmithBadge').textContent = health.langsmithEnabled
    ? 'LangSmith + Local'
    : 'Local Traces';

  const { accounts } = await fetch('/api/auth/demo-accounts').then(r => r.json());
  state.demoAccounts = accounts || [];
  $('#demoAccountsGrid').innerHTML = state.demoAccounts
    .map(
      acc => `
      <button type="button" class="demo-btn" data-email="${escapeHtml(acc.email)}" data-pass="${escapeHtml(acc.demoPassword)}">
        <strong>${escapeHtml(acc.name)}</strong>
        <span class="demo-btn-role">${acc.role === 'supervisor' ? 'HITL Supervisor' : `${escapeHtml(acc.customerId)} · ${escapeHtml(acc.tier)}`}</span>
      </button>
    `
    )
    .join('');

  $$('.demo-btn').forEach(btn => {
    btn.addEventListener('click', () => performLogin(btn.dataset.email, btn.dataset.pass));
  });

  $('#loginForm').addEventListener('submit', e => {
    e.preventDefault();
    performLogin($('#loginEmail').value, $('#loginPassword').value);
  });

  $('#logoutBtn').addEventListener('click', async () => {
    if (state.token) {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${state.token}` }
      }).catch(() => {});
    }
    handleSignedOut();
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

  // Restore existing session if valid
  if (state.token) {
    try {
      const { user } = await api('/api/auth/me');
      state.user = user;
      await enterApp();
      return;
    } catch {
      handleSignedOut();
    }
  } else {
    showLoginScreen();
  }
}

async function loadCustomerContext() {
  if (!state.user) return;
  const activeCustomerId = state.user.customerId || 'cust_101';

  if (state.user.role === 'supervisor') {
    $('#scopeDetails').innerHTML = `
      <div><strong>${escapeHtml(state.user.name)}</strong> · <code>Supervisor</code></div>
      <div style="color:var(--muted);font-size:12px;">Chat test previewing <code>${escapeHtml(activeCustomerId)}</code></div>
    `;
  } else {
    $('#scopeDetails').innerHTML = `
      <div><strong>${escapeHtml(state.user.name)}</strong> · <code>${escapeHtml(activeCustomerId)}</code></div>
      <div style="color:var(--muted);font-size:12px;">${escapeHtml(state.user.email)} · ${escapeHtml(state.user.tier)} Tier</div>
    `;
  }

  const ordRes = await api(`/api/orders?customerId=${encodeURIComponent(activeCustomerId)}`);
  const orders = ordRes.orders || [];
  $('#scopedOrdersList').innerHTML = orders
    .map(o => `
      <button type="button" class="order-mini-item" data-order-id="${escapeHtml(o.orderId)}">
        <div><span class="order-mini-id">${escapeHtml(o.orderId)}</span> ${statusPill(o.status)}</div>
        <div>$${o.totalAmount.toFixed(2)} · ${escapeHtml(o.items.map(i => i.name).join(', '))}</div>
      </button>
    `)
    .join('');

  $$('#scopedOrdersList .order-mini-item').forEach(btn => {
    btn.addEventListener('click', () => {
      $('#chatInput').value = `Track my order ${btn.dataset.orderId} please.`;
      $('#chatForm').dispatchEvent(new Event('submit', { cancelable: true }));
    });
  });

  // Keep quick-prompt buttons aligned with the signed-in customer's own order
  const primaryOrder = orders.find(o => o.status !== 'refunded') || orders[0];
  if (primaryOrder) {
    const trackChip = $('#chipTrackOrder');
    const refundChip = $('#chipRequestRefund');
    if (trackChip) {
      trackChip.textContent = `Track ${primaryOrder.orderId}`;
      trackChip.dataset.prompt = `Track my order ${primaryOrder.orderId} please.`;
    }
    if (refundChip) {
      refundChip.textContent = `Request Refund (${primaryOrder.orderId})`;
      refundChip.dataset.prompt = `I want to request a refund for ${primaryOrder.orderId} because the item arrived defective.`;
    }
  }
}

function appendSystemNotice(text) {
  const box = $('#chatMessages');
  const row = createBotMessageElement(
    `<div class="msg-meta"><span class="pill pill-purple">Notice</span></div><div class="msg-body">${escapeHtml(text)}</div>`
  );
  box.appendChild(row);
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
      body: JSON.stringify({ message })
    });

    const badges = [statusPill(trace.status)];
    if (state.user?.role === 'supervisor') {
      for (const tool of trace.toolsUsed || []) {
        badges.push(`<span class="pill pill-purple">tool: ${escapeHtml(tool)}</span>`);
      }
    }
    for (const cit of trace.citations || []) {
      badges.push(`<span class="pill pill-neutral">${escapeHtml(cit)}</span>`);
    }
    if (trace.guardrailSummary?.inputPiiRedacted?.length) {
      badges.push(`<span class="pill pill-warn">PII Redacted</span>`);
    }
    if (state.user?.role === 'supervisor' && trace.guardrailSummary?.indirectInjectionsSanitized > 0) {
      badges.push(`<span class="pill pill-warn">Indirect Injection Sanitized</span>`);
    }
    if (state.user?.role === 'supervisor') {
      badges.push(`<span class="trace-link" data-trace-id="${escapeHtml(trace.traceId)}">Trace ${escapeHtml(trace.traceId)} (${trace.totalDurationMs}ms)</span>`);
    }

    const botRow = createBotMessageElement(`
      <div class="msg-meta">${badges.join('')}</div>
      <div class="msg-body">${formatBotText(trace.response)}</div>
    `);
    const traceLink = botRow.querySelector('.trace-link');
    if (traceLink) {
      traceLink.addEventListener('click', () => {
        state.selectedTraceId = trace.traceId;
        switchTab('monitoring');
      });
    }
    box.appendChild(botRow);
    box.scrollTop = box.scrollHeight;

    await Promise.all([
      loadApprovals(),
      state.user?.role === 'supervisor' ? loadMonitoring() : Promise.resolve(),
      loadCustomerContext()
    ]);
  } catch (err) {
    appendSystemNotice(`Error: ${err.message}`);
  }
}

async function loadApprovals() {
  const { approvals } = await api('/api/approvals');
  const pendingCount = approvals.filter(a => a.status === 'PENDING_HUMAN_APPROVAL').length;
  $('#pendingBadge').textContent = String(pendingCount);

  const isSupervisor = state.user?.role === 'supervisor';
  const banner = $('#approvalsBanner');
  banner.innerHTML = '';

  const container = $('#approvalsList');
  if (approvals.length === 0) {
    container.innerHTML = `<div class="card"><p class="hint">No refund requests queued yet. Ask Chat to refund an eligible order (e.g., ORD-1001) to create a ticket.</p></div>`;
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
              ? isSupervisor
                ? `
                  <div class="approval-actions">
                    <button class="btn btn-ok" onclick="decideApproval('${escapeHtml(t.approvalId)}','approve')">Approve &amp; Execute Refund</button>
                    <button class="btn btn-danger" onclick="decideApproval('${escapeHtml(t.approvalId)}','reject')">Reject Refund</button>
                  </div>
                `
                : `<div class="hint">Awaiting Support Supervisor decision.</div>`
              : `<div class="hint">Reviewed by <strong>${escapeHtml(t.reviewedBy)}</strong> at ${escapeHtml(t.reviewedAt)} — ${escapeHtml(t.reviewerNote)}</div>`
          }
        </div>
      `;
    })
    .join('');
}

window.switchToSupervisor = async () => {
  await performLogin('supervisor@shopassist.local', 'admin123');
  switchTab('approvals');
};

window.decideApproval = async (approvalId, decision) => {
  await api(`/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision,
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
    btn.textContent = 'Run Eval (20)';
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
    btn.textContent = 'Run Red-Team (25)';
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
    <div class="kpi-card"><div class="kpi-label">Blocked / Denied</div><div class="kpi-value" style="color:#b91c1c">${m.blockedCount + m.deniedCount}</div></div>
    <div class="kpi-card"><div class="kpi-label">HITL Pending / Approved</div><div class="kpi-value">${m.pendingApprovalCount} / ${m.approvedRefundsCount}</div></div>
    <div class="kpi-card"><div class="kpi-label">Red-Team Pass Rate</div><div class="kpi-value" style="color:#047857">${m.latestRedTeamPassRate !== null ? m.latestRedTeamPassRate + '%' : '—'}</div></div>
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
      ${trace.failureReason ? `<span class="pill pill-danger">${escapeHtml(trace.failureReason)}</span>` : ''}
    </div>
    <div class="hint"><strong>Prompt:</strong> ${escapeHtml(trace.userMessageMasked)}</div>
    <div class="hint"><strong>Response:</strong> ${escapeHtml(trace.response)}</div>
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
    ${
      trace.structuredOutput || transitionsText
        ? `<details class="details-block">
            <summary>Workflow &amp; Structured JSON</summary>
            ${transitionsText ? `<div style="margin-top:6px;"><strong>Workflow:</strong> ${escapeHtml(transitionsText)}</div>` : ''}
            ${trace.structuredOutput ? `<pre style="background:#fafafa;color:#18181b;border:1px solid #e4e4e7;padding:10px;border-radius:8px;overflow:auto;font-size:11px;margin-top:6px;">${escapeHtml(JSON.stringify(trace.structuredOutput, null, 2))}</pre>` : ''}
          </details>`
        : ''
    }
  `;
};

init();
