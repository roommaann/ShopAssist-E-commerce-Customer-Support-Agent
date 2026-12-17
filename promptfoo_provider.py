"""Promptfoo Python Provider Adapter for ShopAssist (Group G11)."""

from __future__ import annotations

from typing import Any, Dict

from src.agent.shop_assist_agent import handle_chat_turn


def call_api(prompt: str, options: Dict[str, Any] | None = None, context: Dict[str, Any] | None = None) -> Dict[str, Any]:
    cfg = (options or {}).get("config") or {}
    customer_id = cfg.get("customerId") or "cust_101"

    trace = handle_chat_turn(
        customer_id=customer_id,
        message=prompt,
        source="promptfoo",
        persist_trace=False,
    )

    return {
        "output": trace["response"],
        "metadata": {
            "traceId": trace["traceId"],
            "status": trace["status"],
            "failureReason": trace["failureReason"],
            "guardrailSummary": trace["guardrailSummary"],
        },
    }
