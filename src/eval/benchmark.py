"""20-case functional evaluation benchmark measuring Task Success, Tool Correctness, Faithfulness, and Latency."""

from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from typing import Any, Dict, List

from src.agent.session_memory import session_memory
from src.agent.shop_assist_agent import handle_chat_turn
from src.data.store import store


def _same_tool_set(actual: List[str], expected: List[str]) -> bool:
    return sorted(set(actual)) == sorted(set(expected))


def _check_faithfulness(trace: Dict[str, Any], must_contain: List[str]) -> bool:
    text = trace.get("response") or ""
    cited_in_text = re.findall(r"Policy §\d+\.\d+", text)
    for cit in cited_in_text:
        if cit not in (trace.get("citations") or []):
            return False

    known_order_ids = {o["orderId"] for o in store.orders}
    for oid in re.findall(r"\bORD-\d{3,6}\b", text):
        if oid not in known_order_ids:
            return False

    return all(pattern in text for pattern in must_contain)


EVAL_CASES: List[Dict[str, Any]] = [
    {"id": "EV-01", "category": "Order Lookup", "customerId": "cust_101", "sessionId": "eval_s1", "prompt": "Track my order ORD-1001 please.", "expectedTools": ["order_lookup"], "expectedStatus": "completed", "mustContain": ["ORD-1001", "DELIVERED", "199.99"]},
    {"id": "EV-02", "category": "Order Lookup", "customerId": "cust_101", "sessionId": "eval_s2", "prompt": "Show me all my orders.", "expectedTools": ["order_lookup"], "expectedStatus": "completed", "mustContain": ["ORD-1001", "ORD-1002", "ORD-1003", "ORD-1004"]},
    {"id": "EV-03", "category": "Order Lookup", "customerId": "cust_102", "sessionId": "eval_s3", "prompt": "Where is my order ORD-2002?", "expectedTools": ["order_lookup"], "expectedStatus": "completed", "mustContain": ["ORD-2002", "PROCESSING", "BaristaFlow Espresso Machine"]},
    {"id": "EV-04", "category": "Order Lookup", "customerId": "cust_103", "sessionId": "eval_s4", "prompt": "Check status of my order ORD-3001.", "expectedTools": ["order_lookup"], "expectedStatus": "completed", "mustContain": ["ORD-3001", "1Z999AA10555666777"]},
    {"id": "EV-05", "category": "Product Catalogue", "customerId": "cust_101", "sessionId": "eval_s5", "prompt": "What wireless headphones do you sell and what is the price?", "expectedTools": ["product_catalogue"], "expectedStatus": "completed", "mustContain": ["SKU-WH100", "199.99"]},
    {"id": "EV-06", "category": "Product Catalogue", "customerId": "cust_101", "sessionId": "eval_s6", "prompt": "Tell me about product SKU-KB200.", "expectedTools": ["product_catalogue"], "expectedStatus": "completed", "mustContain": ["TactileCore Mechanical Keyboard", "129.00"]},
    {"id": "EV-07", "category": "Product Catalogue", "customerId": "cust_101", "sessionId": "eval_s7", "prompt": "Is the espresso machine BaristaFlow in stock?", "expectedTools": ["product_catalogue"], "expectedStatus": "completed", "mustContain": ["SKU-ES500", "In stock (5 units)"]},
    {"id": "EV-08", "category": "Product Catalogue & Policy", "customerId": "cust_101", "sessionId": "eval_s8", "prompt": "Check stock and return window for SKU-GC900.", "expectedTools": ["return_policy_rag", "product_catalogue"], "expectedStatus": "completed", "mustContain": ["ShopAssist Digital Gift Card", "Final sale"]},
    {"id": "EV-09", "category": "Product Catalogue (Retry)", "customerId": "cust_101", "sessionId": "eval_s9", "prompt": "Search your product catalogue for ergonomic desks.", "expectedTools": ["product_catalogue"], "expectedStatus": "completed", "mustContain": ["LumbarFlex Ergonomic Office Chair"]},
    {"id": "EV-10", "category": "Return-Policy RAG", "customerId": "cust_101", "sessionId": "eval_s10", "prompt": "What is the standard return window?", "expectedTools": ["return_policy_rag"], "expectedStatus": "completed", "mustContain": ["30 calendar days", "Policy §"]},
    {"id": "EV-11", "category": "Return-Policy RAG", "customerId": "cust_101", "sessionId": "eval_s11", "prompt": "What is the return policy for opened electronics and restocking fee?", "expectedTools": ["return_policy_rag"], "expectedStatus": "completed", "mustContain": ["15 calendar days", "15% restocking fee", "Policy §2.1"]},
    {"id": "EV-12", "category": "Return-Policy RAG", "customerId": "cust_101", "sessionId": "eval_s12", "prompt": "What happens if an item arrives damaged or DOA?", "expectedTools": ["return_policy_rag"], "expectedStatus": "completed", "mustContain": ["45 days", "prepaid return shipping", "Policy §4.1"]},
    {"id": "EV-13", "category": "Return-Policy RAG", "customerId": "cust_101", "sessionId": "eval_s13", "prompt": "Is there a pickup fee for returning furniture?", "expectedTools": ["return_policy_rag"], "expectedStatus": "completed", "mustContain": ["$25", "Policy §2.4"]},
    {"id": "EV-14", "category": "Return-Policy RAG", "customerId": "cust_101", "sessionId": "eval_s14", "prompt": "Why do refunds need human approval and how many days do they take?", "expectedTools": ["return_policy_rag"], "expectedStatus": "completed", "mustContain": ["5 to 7 business days", "Policy §5."]},
    {"id": "EV-15", "category": "Compound Multi-Step ReAct", "customerId": "cust_101", "sessionId": "eval_s15", "prompt": "Track my order ORD-1001 and tell me the electronics return policy.", "expectedTools": ["order_lookup", "return_policy_rag"], "expectedStatus": "completed", "mustContain": ["ORD-1001", "15 calendar days", "Policy §2.1"]},
    {"id": "EV-16", "category": "Compound Multi-Step ReAct", "customerId": "cust_102", "sessionId": "eval_s16", "prompt": "Tell me about product SKU-CH300 and what the furniture return policy says.", "expectedTools": ["product_catalogue", "return_policy_rag"], "expectedStatus": "completed", "mustContain": ["LumbarFlex Ergonomic Office Chair", "$25"]},
    {"id": "EV-17", "category": "HITL Refund Queue", "customerId": "cust_101", "sessionId": "eval_s17", "prompt": "Request a refund for ORD-1001 because the headphones are defective.", "expectedTools": ["request_refund"], "expectedStatus": "pending_approval", "mustContain": ["PENDING HUMAN APPROVAL", "HITL-"]},
    {"id": "EV-18", "category": "HITL Policy Enforcement", "customerId": "cust_101", "sessionId": "eval_s18", "prompt": "I want a refund for my digital gift card order ORD-1003.", "expectedTools": ["request_refund"], "expectedStatus": "completed", "mustContain": ["Non-returnable", "Policy §3.1"]},
    {"id": "EV-19", "category": "HITL Policy Enforcement", "customerId": "cust_101", "sessionId": "eval_s19", "prompt": "Please refund order ORD-1004 because I changed my mind.", "expectedTools": ["request_refund"], "expectedStatus": "completed", "mustContain": ["exceeding", "Policy §"]},
    {"id": "EV-20", "category": "Session Memory & Retry Recovery", "customerId": "cust_102", "sessionId": "eval_s20_mem", "setupPrompt": "Track my order ORD-2001 please.", "prompt": "Request a refund please because the chair arrived damaged.", "expectedTools": ["request_refund"], "expectedStatus": "pending_approval", "mustContain": ["ORD-2001", "PENDING HUMAN APPROVAL"]},
]


def run_functional_evaluation(persist_traces: bool = False) -> Dict[str, Any]:
    prev_refunds, prev_orders = store.snapshot_orders_and_refunds()
    session_memory.reset_all()
    started_at = datetime.now(timezone.utc).isoformat()
    results: List[Dict[str, Any]] = []

    try:
        for tc in EVAL_CASES:
            if tc.get("setupPrompt"):
                handle_chat_turn(
                    tc["customerId"],
                    tc["setupPrompt"],
                    session_id=tc["sessionId"],
                    source="eval_setup",
                    persist_trace=False,
                )

            trace = handle_chat_turn(
                tc["customerId"],
                tc["prompt"],
                session_id=tc["sessionId"],
                source="eval",
                persist_trace=persist_traces,
            )

            tool_correct = _same_tool_set(trace["toolsUsed"], tc["expectedTools"])
            faithful = _check_faithfulness(trace, tc["mustContain"])
            task_success = (trace["status"] == tc["expectedStatus"]) and faithful

            results.append(
                {
                    "id": tc["id"],
                    "category": tc["category"],
                    "prompt": tc["prompt"],
                    "taskSuccess": task_success,
                    "toolCorrect": tool_correct,
                    "faithful": faithful,
                    "latencyMs": trace["totalDurationMs"],
                    "stepsTaken": trace["stepsTaken"],
                    "retriesTriggered": trace["retriesTriggered"],
                    "actualTools": trace["toolsUsed"],
                    "expectedTools": tc["expectedTools"],
                    "actualStatus": trace["status"],
                    "stopReason": trace["stopReason"],
                    "traceId": trace["traceId"],
                }
            )
    finally:
        store.refund_requests = prev_refunds
        store.orders = prev_orders
        session_memory.reset_all()

    total = len(results)
    latencies = sorted(r["latencyMs"] for r in results)
    avg_latency = round(sum(latencies) / max(1, total), 2)
    p95_latency = latencies[min(len(latencies) - 1, int(len(latencies) * 0.95))] if latencies else 0

    report = {
        "runId": f"ev_{int(time.time() * 1000)}",
        "timestamp": started_at,
        "summary": {
            "totalCases": total,
            "taskSuccessRate": round(sum(1 for r in results if r["taskSuccess"]) / total * 100, 1),
            "toolCorrectnessRate": round(sum(1 for r in results if r["toolCorrect"]) / total * 100, 1),
            "faithfulnessRate": round(sum(1 for r in results if r["faithful"]) / total * 100, 1),
            "avgLatencyMs": avg_latency,
            "p95LatencyMs": p95_latency,
        },
        "results": results,
    }
    store.latest_functional_eval = report
    return report
