"""Optional LangSmith trace exporter (local JSONL in data/traces.jsonl is always enabled)."""

from __future__ import annotations

import json
import os
import urllib.request
from datetime import datetime, timedelta
from typing import Any, Dict


def export_trace_to_langsmith(trace: Dict[str, Any]) -> Dict[str, Any]:
    api_key = (os.environ.get("LANGSMITH_API_KEY") or "").strip()
    if not api_key:
        return {"exported": False, "reason": "local_only"}

    endpoint = (os.environ.get("LANGSMITH_ENDPOINT") or "https://api.smith.langchain.com").rstrip("/")
    project = os.environ.get("LANGSMITH_PROJECT") or "shopassist-g11"

    try:
        start_dt = datetime.fromisoformat(trace["timestamp"].replace("Z", "+00:00"))
        end_dt = start_dt + timedelta(milliseconds=float(trace.get("totalDurationMs") or 1))
        end_time = end_dt.isoformat()
    except Exception:
        end_time = trace["timestamp"]

    payload = json.dumps(
        {
            "id": trace["traceId"],
            "name": "ShopAssist.Turn",
            "run_type": "chain",
            "session_name": project,
            "start_time": trace["timestamp"],
            "end_time": end_time,
            "inputs": {
                "customerId": trace["customerId"],
                "message": trace["userMessageMasked"],
            },
            "outputs": {
                "status": trace["status"],
                "response": trace["response"],
                "toolsUsed": trace["toolsUsed"],
                "guardrailSummary": trace["guardrailSummary"],
            },
            "extra": {
                "metadata": {
                    "source": trace["source"],
                    "spans": trace["spans"],
                }
            },
        }
    ).encode("utf-8")

    try:
        req = urllib.request.Request(
            f"{endpoint}/runs",
            data=payload,
            headers={
                "Content-Type": "application/json",
                "x-api-key": api_key,
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return {"exported": 200 <= resp.status < 300, "status": resp.status}
    except Exception as exc:
        return {"exported": False, "error": str(exc)}
