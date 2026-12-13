/**
 * Optional LangSmith Trace Exporter
 * Always records traces locally in data/traces.jsonl via store.
 * When LANGSMITH_API_KEY is configured, also forwards run telemetry to LangSmith REST API.
 */

export async function exportTraceToLangSmith(trace) {
  const apiKey = process.env.LANGSMITH_API_KEY;
  if (!apiKey) {
    return { exported: false, reason: 'local_only' };
  }

  const endpoint = (process.env.LANGSMITH_ENDPOINT || 'https://api.smith.langchain.com').replace(/\/$/, '');
  const project = process.env.LANGSMITH_PROJECT || 'shopassist-g11';

  const payload = {
    id: trace.traceId,
    name: 'ShopAssist.Turn',
    run_type: 'chain',
    session_name: project,
    start_time: trace.timestamp,
    end_time: new Date(new Date(trace.timestamp).getTime() + trace.totalDurationMs).toISOString(),
    inputs: {
      customerId: trace.customerId,
      message: trace.userMessageMasked
    },
    outputs: {
      status: trace.status,
      response: trace.response,
      toolsUsed: trace.toolsUsed,
      guardrailSummary: trace.guardrailSummary
    },
    extra: {
      metadata: {
        source: trace.source,
        spans: trace.spans
      }
    }
  };

  try {
    const res = await fetch(`${endpoint}/runs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey
      },
      body: JSON.stringify(payload)
    });
    return { exported: res.ok, status: res.status };
  } catch (err) {
    return { exported: false, error: err.message };
  }
}
