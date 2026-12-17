"""Optional OpenAI/Groq-compatible LLM adapter with deterministic offline fallback."""

from __future__ import annotations

import json
import os
import urllib.request
from typing import Any, Dict, List, Optional

from src.agent.prompts import SYSTEM_PROMPT
from src.tools.registry import get_public_tool_schemas


def is_llm_configured() -> bool:
    return bool((os.environ.get("LLM_API_KEY") or os.environ.get("GROQ_API_KEY") or "").strip())


def plan_next_react_step_with_llm(
    user_message: str,
    memory_snapshot: Optional[Dict[str, Any]],
    observations: List[Dict[str, Any]],
    step_index: int,
    max_steps: int,
) -> Optional[Dict[str, Any]]:
    api_key = (os.environ.get("LLM_API_KEY") or os.environ.get("GROQ_API_KEY") or "").strip()
    if not api_key:
        return None

    is_groq = bool(os.environ.get("GROQ_API_KEY") and not os.environ.get("LLM_API_KEY"))
    default_url = "https://api.groq.com/openai/v1" if is_groq else "https://api.openai.com/v1"
    default_model = "llama-3.3-70b-versatile" if is_groq else "gpt-4o-mini"

    base_url = (os.environ.get("LLM_BASE_URL") or default_url).rstrip("/")
    model = os.environ.get("LLM_MODEL") or default_model

    planner_context = {
        "stepIndex": step_index,
        "maxSteps": max_steps,
        "availableTools": get_public_tool_schemas(),
        "sessionMemory": {
            "lastOrderId": (memory_snapshot or {}).get("lastOrderId"),
            "lastSku": (memory_snapshot or {}).get("lastSku"),
            "recentTurns": ((memory_snapshot or {}).get("turns") or [])[-3:],
        },
        "observationsSoFar": observations,
    }

    payload = json.dumps(
        {
            "model": model,
            "temperature": 0,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": (
                        'Plan exactly ONE next ReAct step in JSON: '
                        '{"thought":"...","action":"call_tool|finish","toolName":"order_lookup|product_catalogue|return_policy_rag|request_refund|null","toolArgs":{},"finalAnswer":"string|null","stopReason":"GOAL_SATISFIED|PENDING_HUMAN_APPROVAL|ACCESS_DENIED"}.\n'
                        f"Customer message: {json.dumps(user_message)}\nContext: {json.dumps(planner_context)}"
                    ),
                },
            ],
        }
    ).encode("utf-8")

    try:
        req = urllib.request.Request(
            f"{base_url}/chat/completions",
            data=payload,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {api_key}",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        content = data.get("choices", [{}])[0].get("message", {}).get("content")
        if not content:
            return None
        parsed = json.loads(content)
        if not isinstance(parsed, dict) or not parsed.get("action"):
            return None
        return {"mode": "llm", "model": model, **parsed}
    except Exception:
        return None
