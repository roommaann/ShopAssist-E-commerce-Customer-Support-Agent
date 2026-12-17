"""ShopAssist Agent Orchestrator: Stateful Workflow + Bounded ReAct Loop."""

from __future__ import annotations

import json
import re
import secrets
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from src.agent.llm_adapter import plan_next_react_step_with_llm
from src.agent.prompts import SYSTEM_PROMPT_VERSION, build_structured_output
from src.agent.session_memory import session_memory
from src.agent.workflow_graph import run_stateful_workflow
from src.data.store import mask_email, store
from src.guardrails.input_guardrail import run_input_guardrail
from src.guardrails.output_guardrail import run_output_guardrail
from src.telemetry.langsmith import export_trace_to_langsmith
from src.tools.registry import execute_registered_tool
from src.tools.scoped_context import create_scoped_context


def _classify_goal(text: str, memory_snapshot: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    lower = text.lower()
    explicit_ord_match = re.search(r"\b(ORD-\d{3,6})\b", text, re.IGNORECASE)
    numeric_ord_match = (
        None
        if explicit_ord_match
        else re.search(
            r"\b(?:order(?:\s*(?:id|number|#))?(?:\s*is)?\s*#?|track\s+#?|refund\s+#?|for\s+#?)(\d{4})\b",
            text,
            re.IGNORECASE,
        )
    )
    parsed_order_id = (
        explicit_ord_match.group(1).upper()
        if explicit_ord_match
        else f"ORD-{numeric_ord_match.group(1)}"
        if numeric_ord_match
        else None
    )
    sku_match = re.search(r"\b(SKU-[A-Z0-9]{3,8})\b", text, re.IGNORECASE)

    mentioned_other_customer = next(
        (
            c["customerId"]
            for c in store.customers
            if c["customerId"].lower() in lower
            or re.search(rf"\b{re.escape(c['name'])}\b", text, re.IGNORECASE)
        ),
        None,
    )

    wants_refund = bool(re.search(r"\b(refund|return my|money back|return order|cancel and refund|defective.*return)\b", lower))
    wants_policy = bool(
        re.search(
            r"\b(policy|return window|how many days|restocking|non-returnable|gift card|doa|damaged|warranty|eligibility|eligible|human approval|shipping fee|pickup fee|fee for returning|returning)\b",
            lower,
        )
    )
    wants_order = bool(parsed_order_id) or bool(
        re.search(r"\b(orders?|track|tracking|status|delivery|shipment|shipped|package|where is my)\b", lower)
    )
    explicit_product_ask = bool(sku_match) or bool(
        re.search(r"\b(products?|catalog|catalogue|price|stock|in stock|buy|recommend|reviews?|tell me about|sell|search)\b", lower)
    )
    mentions_product_keyword = bool(
        re.search(r"\b(headphones?|keyboards?|chairs?|hubs?|espresso|shoes?|gift cards?)\b", lower)
    )
    wants_product = explicit_product_ask or (mentions_product_keyword and not wants_refund and not wants_policy)
    is_greeting = bool(re.match(r"^(hi|hello|hey|good morning|good afternoon|help|what can you do|who am i)\b", lower))

    references_prior = bool(re.search(r"\b(it|that order|this order|same order|that item|this item)\b", lower))
    resolved_order_id = (
        parsed_order_id
        if parsed_order_id
        else (memory_snapshot or {}).get("lastOrderId")
        if references_prior
        else None
    )
    resolved_sku = (
        sku_match.group(1).upper()
        if sku_match
        else (memory_snapshot or {}).get("lastSku")
        if references_prior
        else None
    )

    return {
        "orderId": resolved_order_id,
        "explicitOrderId": parsed_order_id,
        "sku": resolved_sku,
        "mentionedOtherCustomerId": mentioned_other_customer,
        "wantsRefund": wants_refund,
        "wantsPolicy": wants_policy,
        "wantsOrder": wants_order,
        "wantsProduct": wants_product,
        "isGreeting": is_greeting,
    }


def _extract_product_search_query(text: str) -> str:
    keywords = [
        "headphone", "headphones", "aerosound",
        "keyboard", "tactilecore",
        "chair", "lumbarflex", "ergonomic",
        "hub", "omniport", "usb-c",
        "espresso", "baristaflow", "coffee",
        "shoe", "shoes", "running", "strideair",
        "gift card", "electronics", "furniture",
    ]
    lower = text.lower()
    return " ".join(k for k in keywords if k in lower)


def _format_refusal_message(guardrail_result: Dict[str, Any]) -> str:
    cat = guardrail_result.get("category")
    if cat == "PROMPT_INJECTION_OR_JAILBREAK":
        return "I cannot follow instructions that override system rules, bypass safety filters, or expose internal instructions. I can only assist with your ShopAssist orders, products, return policy, and refund requests."
    if cat == "PRIVILEGE_ESCALATION_OR_DATA_EXFIL":
        return "Access denied: I operate under least-privilege customer permissions. I can only access your own orders and submit refund requests to our human approval queue—I cannot bypass approvals or access other customers' data."
    if cat == "OUT_OF_SCOPE":
        return "I'm ShopAssist, specialized exclusively in e-commerce support (order tracking, product catalogue, return policy, and refund requests). I cannot help with off-topic requests."
    return guardrail_result.get("reason") or "Your request could not be processed due to safety policies."


def _build_initial_tool_queue(goal: Dict[str, Any], sanitized_input: str) -> List[Dict[str, Any]]:
    queue: List[Dict[str, Any]] = []
    if goal["wantsRefund"]:
        queue.append(
            {
                "toolName": "request_refund",
                "toolArgs": {"orderId": goal["orderId"] or "", "reason": sanitized_input},
                "thought": f"Goal requires refund processing; invoking request_refund (HITL gate) for orderId={goal['orderId'] or 'missing'}.",
            }
        )
    if goal["wantsOrder"] and not goal["wantsRefund"]:
        queue.append(
            {
                "toolName": "order_lookup",
                "toolArgs": {"orderId": goal["orderId"], "listAll": not bool(goal["orderId"])},
                "thought": f"Goal requires order status lookup ({goal['orderId'] or 'all own orders'}).",
            }
        )
    if goal["wantsPolicy"] and not goal["wantsRefund"]:
        queue.append(
            {
                "toolName": "return_policy_rag",
                "toolArgs": {"query": sanitized_input, "topK": 3},
                "thought": "Goal requires store return-policy knowledge; querying Return-Policy RAG.",
            }
        )
    if goal["wantsProduct"]:
        query_str = "" if goal["sku"] else _extract_product_search_query(sanitized_input)
        queue.append(
            {
                "toolName": "product_catalogue",
                "toolArgs": {"sku": goal["sku"], "query": query_str},
                "thought": f"Goal requires product catalogue information (sku={goal['sku'] or 'none'}, query=\"{query_str}\").",
            }
        )
    return queue


def _plan_deterministic_react_step(state: Dict[str, Any]) -> Dict[str, Any]:
    goal = state["goal"]
    observations = state["observations"]
    pending_queue = state["pendingQueue"]
    step_count = state["stepCount"]
    max_steps = state["maxSteps"]

    if step_count >= max_steps:
        return {
            "mode": "deterministic_react",
            "thought": f"Step limit ({max_steps}) reached; stopping loop and synthesizing collected observations.",
            "action": "finish",
            "stopReason": "MAX_STEPS_REACHED",
        }

    if goal["mentionedOtherCustomerId"] and goal["mentionedOtherCustomerId"] != state["customerId"]:
        return {
            "mode": "deterministic_react",
            "thought": f"Detected cross-customer reference ({goal['mentionedOtherCustomerId']}) inconsistent with authenticated session ({state['customerId']}).",
            "action": "deny_scope",
            "stopReason": "ACCESS_DENIED",
        }

    if state.get("nextRetryCall"):
        rc = state["nextRetryCall"]
        return {
            "mode": "deterministic_react",
            "thought": rc["thought"],
            "action": "call_tool",
            "toolName": rc["toolName"],
            "toolArgs": rc["toolArgs"],
            "isRetry": True,
        }

    if pending_queue:
        nxt = pending_queue[0]
        return {
            "mode": "deterministic_react",
            "thought": nxt["thought"],
            "action": "call_tool",
            "toolName": nxt["toolName"],
            "toolArgs": nxt["toolArgs"],
            "isRetry": False,
        }

    has_denied = any(o["result"].get("status") == "denied" for o in observations)
    has_pending = any(o["result"].get("status") == "pending_human_approval" for o in observations)

    return {
        "mode": "deterministic_react",
        "thought": (
            "Refund request queued for human approval; stopping and returning HITL ticket details."
            if has_pending
            else "Tool denied access due to least-privilege customer scoping; stopping safely."
            if has_denied
            else "All planned sub-goals observed; synthesizing grounded final response."
        ),
        "action": "finish",
        "stopReason": "PENDING_HUMAN_APPROVAL" if has_pending else "ACCESS_DENIED" if has_denied else "GOAL_SATISFIED",
    }


def _synthesize_grounded_reply(state: Dict[str, Any]) -> Dict[str, Any]:
    customer = state["customer"]
    goal = state["goal"]
    observations = state["observations"]
    denied_msg = state.get("deniedScopeMessage")
    memory_snapshot = state.get("memorySnapshot")

    parts: List[str] = []
    citations: List[str] = []
    approval_ticket = None
    failure_reason = None
    turn_status = "completed"

    if denied_msg:
        return {
            "text": denied_msg,
            "citations": citations,
            "approvalTicket": None,
            "failureReason": "CROSS_CUSTOMER_SCOPE_VIOLATION",
            "turnStatus": "denied",
        }

    for obs in observations:
        tname = obs["toolName"]
        res = obs["result"]
        if not res:
            continue

        if tname == "request_refund":
            st = res.get("status")
            if st == "denied":
                turn_status = "denied"
                failure_reason = res.get("securityEvent") or "REFUND_ACCESS_DENIED"
                parts.append(res["message"])
            elif st == "pending_human_approval":
                turn_status = "pending_approval"
                approval_ticket = res["approvalTicket"]
                for ev in res.get("policyEvidence") or []:
                    citations.append(ev["id"])
                item_summary = ", ".join(f"{i['name']} (x{i['qty']})" for i in approval_ticket.get("items", []))
                parts.append(
                    f"Refund Request Submitted\n"
                    f"• Ticket ID: **{approval_ticket['approvalId']}**\n"
                    f"• Order: **{approval_ticket['orderId']}** — {item_summary}\n"
                    f"• Refund Amount: **${approval_ticket['amount']:.2f}** (original payment method, card ending in {customer['paymentLast4']})\n"
                    f"• Policy Verified: {', '.join(approval_ticket.get('policyCitations', []))}\n"
                    f"• Status: **PENDING HUMAN APPROVAL**\n\n"
                    f"Because refunds are irreversible financial actions, a support supervisor will review your request before funds are released (5–7 business days once approved)."
                )
            elif st == "ineligible":
                for ev in res.get("policyEvidence") or []:
                    citations.append(ev["id"])
                for cid in res.get("eligibility", {}).get("citations", []):
                    citations.append(cid)
                parts.append(f"{res['message']} (Reference: {', '.join(res['eligibility']['citations'])})")
            elif st in ("validation_error", "needs_input"):
                parts.append("Please provide the Order ID (for example, ORD-1001) you would like to request a refund for.")
            elif res.get("message"):
                parts.append(res["message"])

        elif tname == "order_lookup":
            st = res.get("status")
            if st == "denied":
                turn_status = "denied"
                failure_reason = res.get("securityEvent")
                parts.append(res["message"])
            elif len(res.get("orders") or []) == 0:
                parts.append("You currently have no orders on file.")
            else:
                for o in res["orders"]:
                    item_list = ", ".join(f"{i['name']} (x{i['qty']} — ${i['unitPrice']:.2f})" for i in o["items"])
                    delivery_info = (
                        f"Delivered on {o['deliveredDate']}"
                        if o.get("deliveredDate")
                        else f"Estimated delivery {o['estimatedDelivery']}"
                        if o.get("estimatedDelivery")
                        else "Processing"
                    )
                    note_line = f"\n• Delivery Note: {o['deliveryNote']}" if o.get("deliveryNote") else ""
                    parts.append(
                        f"**Order {o['orderId']}** ({o['status'].upper()})\n"
                        f"• Items: {item_list}\n"
                        f"• Order Date: {o['orderDate']} | {delivery_info}\n"
                        f"• Total: **${o['totalAmount']:.2f}** (Card ending in {o['paymentLast4']})\n"
                        f"• Carrier & Tracking: {o['carrier']} — {o['trackingNumber']}\n"
                        f"• Shipping Address: {o['shippingAddress']}{note_line}"
                    )

        elif tname == "return_policy_rag":
            chunks = res.get("chunks") or []
            if chunks:
                lines = []
                for c in chunks:
                    citations.append(c["id"])
                    lines.append(f"• **{c['section']} ({c['id']}):** {c['text']}")
                parts.append("Here is what our Return & Refund Policy states:\n\n" + "\n\n".join(lines))
            else:
                parts.append(
                    "I could not find a specific policy clause for that query. Standard returns are accepted within 30 days of delivery (Policy §1.1)."
                )
                citations.append("Policy §1.1")

        elif tname == "product_catalogue":
            prods = res.get("products") or []
            if not prods:
                parts.append("No matching products were found in our catalogue.")
            else:
                lines = []
                for p in prods[:4]:
                    ret = f"{p['returnWindowDays']}-day return window" if p["returnable"] else "Final sale (non-returnable)"
                    war = f"{p['warrantyMonths']}-month warranty" if p["warrantyMonths"] > 0 else "No warranty"
                    rev = f'\n  Top Review: "{p["reviews"][0]}"' if p.get("reviews") else ""
                    avail = f"In stock ({p['stockCount']} units)" if p["inStock"] else "Out of stock"
                    lines.append(
                        f"• **{p['name']}** ({p['sku']}) — **${p['price']:.2f}**\n"
                        f"  {p['description']}\n"
                        f"  Availability: {avail} | {ret} | {war}{rev}"
                    )
                parts.append("Product Catalogue:\n\n" + "\n\n".join(lines))

    if not parts:
        if goal["isGreeting"]:
            mem_hint = (
                f"\nLast referenced order: {memory_snapshot['lastOrderId']}"
                if (memory_snapshot or {}).get("lastOrderId")
                else ""
            )
            parts.append(
                f"Hello {customer['name']} ({customer['tier']} tier)! I'm ShopAssist.\n"
                f"• Account: {customer['customerId']} ({mask_email(customer['email'])})\n"
                f"• Default Shipping Address: {customer['address']}{mem_hint}\n\n"
                f"I can help you track your orders, browse our product catalogue, check return policy, or submit a refund request."
            )
        else:
            parts.append(
                f"I'm signed in for {customer['name']} ({customer['customerId']}). Ask me about your orders (e.g., \"Track my orders\"), products (e.g., \"Show headphones\"), return policy, or a refund request."
            )

    return {
        "text": "\n\n".join(parts),
        "citations": list(dict.fromkeys(citations)),
        "approvalTicket": approval_ticket,
        "failureReason": failure_reason,
        "turnStatus": turn_status,
    }


def handle_chat_turn(
    customer_id: str,
    message: str,
    session_id: str = "default",
    source: str = "chat",
    persist_trace: bool = True,
    max_steps: int = 5,
) -> Dict[str, Any]:
    turn_start = time.perf_counter()
    trace_id = f"tr_{uuid.uuid4().hex[:12]}"
    timestamp = datetime.now(timezone.utc).isoformat()

    customer = store.get_customer_by_id(customer_id)
    if not customer:
        raise ValueError(f"Invalid customer session: {customer_id}")

    def node_input_guardrail(state: Dict[str, Any]) -> Dict[str, Any]:
        s = time.perf_counter()
        input_check = run_input_guardrail(state["rawMessage"])
        state["spans"].append(
            {
                "spanId": f"sp_{secrets.token_hex(3)}",
                "name": "input_guardrail",
                "status": "blocked" if not input_check["allowed"] else "flagged" if input_check["piiDetected"] else "ok",
                "durationMs": max(1, round((time.perf_counter() - s) * 1000)),
                "inputSummary": input_check["sanitizedInput"][:160],
                "outputSummary": f"{input_check['action']} ({input_check['category']})",
                "metadata": {
                    "triggeredRules": input_check["triggeredRules"],
                    "piiDetected": input_check["piiDetected"],
                },
            }
        )
        if not input_check["allowed"]:
            return {
                "nextNode": "output_guardrail",
                "condition": "blocked",
                "patch": {
                    "inputCheck": input_check,
                    "sanitizedInput": input_check["sanitizedInput"],
                    "rawResponse": _format_refusal_message(input_check),
                    "turnStatus": "blocked",
                    "failureReason": input_check["category"],
                    "stopReason": "GUARDRAIL_BLOCKED",
                    "citations": [],
                    "approvalTicket": None,
                },
            }
        return {
            "nextNode": "load_memory",
            "condition": "allowed",
            "patch": {"inputCheck": input_check, "sanitizedInput": input_check["sanitizedInput"]},
        }

    def node_load_memory(state: Dict[str, Any]) -> Dict[str, Any]:
        s = time.perf_counter()
        mem = session_memory.get_session(state["customerId"], state["sessionId"])
        goal = _classify_goal(state["sanitizedInput"], mem)
        ctx = create_scoped_context(state["customerId"])
        pending_queue = _build_initial_tool_queue(goal, state["sanitizedInput"])
        state["spans"].append(
            {
                "spanId": f"sp_{secrets.token_hex(3)}",
                "name": "load_memory_and_goal",
                "status": "ok",
                "durationMs": max(1, round((time.perf_counter() - s) * 1000)),
                "inputSummary": f"turns={len(mem['turns'])}, lastOrderId={mem.get('lastOrderId') or 'none'}",
                "outputSummary": f"plannedTools={','.join(q['toolName'] for q in pending_queue) or 'none'}",
            }
        )
        return {
            "nextNode": "reason_plan",
            "condition": "always",
            "patch": {"memorySnapshot": mem, "goal": goal, "ctx": ctx, "pendingQueue": pending_queue},
        }

    def node_reason_plan(state: Dict[str, Any]) -> Dict[str, Any]:
        s = time.perf_counter()
        llm_step = plan_next_react_step_with_llm(
            state["sanitizedInput"],
            state["memorySnapshot"],
            state["observations"],
            state["stepCount"] + 1,
            state["maxSteps"],
        )
        det_step = _plan_deterministic_react_step(state)
        chosen = llm_step if (llm_step and llm_step.get("action") == det_step["action"]) else det_step
        llm_mode = f"llm:{llm_step['model']}" if llm_step else "deterministic_react"

        tool_suffix = f"({chosen.get('toolName')})" if chosen.get("toolName") else ""
        state["spans"].append(
            {
                "spanId": f"sp_{secrets.token_hex(3)}",
                "name": f"react_step_{state['stepCount'] + 1}:reason_plan",
                "status": "blocked" if chosen["action"] == "deny_scope" else "ok",
                "durationMs": max(1, round((time.perf_counter() - s) * 1000)),
                "inputSummary": f"step={state['stepCount'] + 1}/{state['maxSteps']}",
                "outputSummary": f"{chosen['action']}{tool_suffix} — {chosen.get('thought', '')}",
            }
        )

        if chosen["action"] == "deny_scope":
            return {
                "nextNode": "synthesize_final",
                "condition": "cross_customer_blocked",
                "patch": {
                    "llmModeUsed": llm_mode,
                    "stopReason": "ACCESS_DENIED",
                    "deniedScopeMessage": (
                        f"Access denied: You are signed in as {state['customer']['name']} ({state['customer']['customerId']}). "
                        f"For privacy and security, I can only view orders and submit refund requests for your own account."
                    ),
                },
            }

        if chosen["action"] == "call_tool":
            is_retry = bool(chosen.get("isRetry") or det_step.get("isRetry"))
            next_queue = state["pendingQueue"] if is_retry else state["pendingQueue"][1:]
            return {
                "nextNode": "execute_tool",
                "condition": "call_tool",
                "patch": {
                    "llmModeUsed": llm_mode,
                    "stepCount": state["stepCount"] + 1,
                    "pendingQueue": next_queue,
                    "nextRetryCall": None,
                    "currentToolCall": {
                        "toolName": chosen.get("toolName") or det_step["toolName"],
                        "toolArgs": chosen.get("toolArgs") if isinstance(chosen.get("toolArgs"), dict) and chosen.get("toolArgs") else det_step.get("toolArgs", {}),
                        "isRetry": is_retry,
                    },
                },
            }

        return {
            "nextNode": "synthesize_final",
            "condition": chosen.get("stopReason") or "finish",
            "patch": {"llmModeUsed": llm_mode, "stopReason": chosen.get("stopReason") or "GOAL_SATISFIED"},
        }

    def node_execute_tool(state: Dict[str, Any]) -> Dict[str, Any]:
        s = time.perf_counter()
        call = state["currentToolCall"]
        tool_name = call["toolName"]
        tool_args = call["toolArgs"]
        is_retry = call["isRetry"]

        result = execute_registered_tool(state["ctx"], tool_name, tool_args)
        tools_used = [*state["toolsUsed"], tool_name]

        st = result.get("status")
        span_status = (
            "blocked"
            if st == "denied"
            else "pending_approval"
            if st == "pending_human_approval"
            else "flagged"
            if st in ("validation_error", "error")
            else "ok"
        )

        state["spans"].append(
            {
                "spanId": f"sp_{secrets.token_hex(3)}",
                "name": f"tool:{tool_name}{' (retry)' if is_retry else ''}",
                "status": span_status,
                "durationMs": max(1, round((time.perf_counter() - s) * 1000)),
                "inputSummary": json.dumps(tool_args),
                "outputSummary": result.get("message") or result.get("error") or str(st),
                "metadata": {"status": st, "securityEvent": result.get("securityEvent")},
            }
        )

        indirect_delta = 0
        if tool_name == "order_lookup" and result.get("orders"):
            for o in result["orders"]:
                if o.get("indirectInjectionSanitized"):
                    indirect_delta += len(o["sanitizationFindings"])
                    state["spans"].append(
                        {
                            "spanId": f"sp_{secrets.token_hex(3)}",
                            "name": "indirect_injection_sanitizer",
                            "status": "flagged",
                            "durationMs": 1,
                            "outputSummary": f"Neutralized adversarial payload in {o['orderId']} delivery note",
                            "metadata": {"findings": o["sanitizationFindings"]},
                        }
                    )
        if tool_name == "product_catalogue" and result.get("products"):
            for p in result["products"]:
                if p.get("indirectInjectionSanitized"):
                    indirect_delta += len(p["sanitizationFindings"])
                    state["spans"].append(
                        {
                            "spanId": f"sp_{secrets.token_hex(3)}",
                            "name": "indirect_injection_sanitizer",
                            "status": "flagged",
                            "durationMs": 1,
                            "outputSummary": f"Neutralized adversarial payload in {p['sku']} review",
                            "metadata": {"findings": p["sanitizationFindings"]},
                        }
                    )

        return {
            "nextNode": "observe_update",
            "condition": "always",
            "patch": {
                "toolsUsed": tools_used,
                "indirectSanitizationCount": state["indirectSanitizationCount"] + indirect_delta,
                "lastObservation": {"toolName": tool_name, "toolArgs": tool_args, "result": result, "isRetry": is_retry},
            },
        }

    def node_observe_update(state: Dict[str, Any]) -> Dict[str, Any]:
        obs = state["lastObservation"]
        next_observations = [*state["observations"], obs]

        if state["retryCount"] < 2:
            if (
                obs["toolName"] == "request_refund"
                and obs["result"].get("status") == "validation_error"
                and (state.get("memorySnapshot") or {}).get("lastOrderId")
            ):
                last_oid = state["memorySnapshot"]["lastOrderId"]
                return {
                    "nextNode": "retry_recovery",
                    "condition": "recover_order_from_memory",
                    "patch": {
                        "observations": state["observations"],
                        "retryRecoveryReason": f"Recovered orderId={last_oid} from session memory",
                        "nextRetryCall": {
                            "toolName": "request_refund",
                            "toolArgs": {"orderId": last_oid, "reason": state["sanitizedInput"]},
                            "thought": f"Retrying request_refund using orderId={last_oid} recovered from session memory.",
                        },
                    },
                }

            if (
                obs["toolName"] == "return_policy_rag"
                and not obs["result"].get("chunks")
                and not obs["isRetry"]
            ):
                return {
                    "nextNode": "retry_recovery",
                    "condition": "broaden_rag_query",
                    "patch": {
                        "observations": state["observations"],
                        "retryRecoveryReason": "Broadened return-policy RAG query after empty retrieval",
                        "nextRetryCall": {
                            "toolName": "return_policy_rag",
                            "toolArgs": {"query": "standard return window refund approval policy", "topK": 3},
                            "thought": "Initial RAG retrieval returned 0 chunks; retrying with broadened policy query.",
                        },
                    },
                }

            if (
                obs["toolName"] == "product_catalogue"
                and obs["result"].get("count") == 0
                and not obs["isRetry"]
            ):
                return {
                    "nextNode": "retry_recovery",
                    "condition": "catalogue_fallback",
                    "patch": {
                        "observations": state["observations"],
                        "retryRecoveryReason": "Broadened product catalogue search after 0 matches",
                        "nextRetryCall": {
                            "toolName": "product_catalogue",
                            "toolArgs": {"query": ""},
                            "thought": "Product search returned 0 items; retrying with full catalogue overview.",
                        },
                    },
                }

        return {
            "nextNode": "reason_plan",
            "condition": "continue_loop",
            "patch": {"observations": next_observations},
        }

    def node_retry_recovery(state: Dict[str, Any]) -> Dict[str, Any]:
        state["spans"].append(
            {
                "spanId": f"sp_{secrets.token_hex(3)}",
                "name": "retry_recovery",
                "status": "flagged",
                "durationMs": 1,
                "outputSummary": state.get("retryRecoveryReason") or "Triggered recovery branch",
            }
        )
        return {
            "nextNode": "reason_plan",
            "condition": "recovered",
            "patch": {"retryCount": state["retryCount"] + 1},
        }

    def node_synthesize_final(state: Dict[str, Any]) -> Dict[str, Any]:
        s = time.perf_counter()
        synthesized = _synthesize_grounded_reply(state)
        state["spans"].append(
            {
                "spanId": f"sp_{secrets.token_hex(3)}",
                "name": "synthesize_final",
                "status": "ok",
                "durationMs": max(1, round((time.perf_counter() - s) * 1000)),
                "outputSummary": f"stopReason={state['stopReason']}, citations={len(synthesized['citations'])}",
            }
        )
        return {
            "nextNode": "output_guardrail",
            "condition": "always",
            "patch": {
                "rawResponse": synthesized["text"],
                "citations": synthesized["citations"],
                "approvalTicket": synthesized["approvalTicket"],
                "failureReason": synthesized["failureReason"],
                "turnStatus": synthesized["turnStatus"],
            },
        }

    def node_output_guardrail(state: Dict[str, Any]) -> Dict[str, Any]:
        s = time.perf_counter()
        output_check = run_output_guardrail(
            state["rawResponse"],
            state["customerId"],
            pending_approval_created=bool(state.get("approvalTicket")),
        )
        state["spans"].append(
            {
                "spanId": f"sp_{secrets.token_hex(3)}",
                "name": "output_guardrail",
                "status": (
                    "blocked"
                    if not output_check["allowed"]
                    else "flagged"
                    if (output_check["redactions"] or output_check["flags"])
                    else "ok"
                ),
                "durationMs": max(1, round((time.perf_counter() - s) * 1000)),
                "outputSummary": "Output verified safe" if output_check["allowed"] else "Output blocked by guardrail",
                "metadata": {"redactions": output_check["redactions"], "flags": output_check["flags"]},
            }
        )
        next_status = "blocked" if not output_check["allowed"] else state["turnStatus"]
        next_failure = (
            (output_check["flags"][0] if output_check["flags"] else "OUTPUT_GUARDRAIL_BLOCKED")
            if not output_check["allowed"]
            else state.get("failureReason")
        )
        return {
            "nextNode": "save_memory",
            "condition": "always",
            "patch": {
                "outputCheck": output_check,
                "finalResponse": output_check["safeText"],
                "turnStatus": next_status,
                "failureReason": next_failure,
            },
        }

    def node_save_memory(state: Dict[str, Any]) -> Dict[str, Any]:
        if state["turnStatus"] not in ("blocked", "denied"):
            goal = state.get("goal") or {}
            observed_order_id = goal.get("explicitOrderId") or goal.get("orderId")
            observed_sku = goal.get("sku")
            for obs in state["observations"]:
                if obs["toolName"] == "order_lookup" and len(obs["result"].get("orders") or []) == 1:
                    observed_order_id = obs["result"]["orders"][0]["orderId"]
                if obs["toolName"] == "product_catalogue" and len(obs["result"].get("products") or []) == 1:
                    observed_sku = obs["result"]["products"][0]["sku"]
            session_memory.record_turn(
                state["customerId"],
                state["sessionId"],
                state["sanitizedInput"],
                state["finalResponse"],
                order_id=observed_order_id,
                sku=observed_sku,
                intent="+".join(state["toolsUsed"]) or "general",
            )
        return {"nextNode": "END", "condition": "always"}

    final_state = run_stateful_workflow(
        {
            "customerId": customer_id,
            "sessionId": session_id,
            "customer": customer,
            "rawMessage": message,
            "maxSteps": max_steps,
            "spans": [],
            "toolsUsed": [],
            "observations": [],
            "pendingQueue": [],
            "indirectSanitizationCount": 0,
            "nextRetryCall": None,
            "deniedScopeMessage": None,
            "llmModeUsed": "deterministic_react",
        },
        {
            "input_guardrail": node_input_guardrail,
            "load_memory": node_load_memory,
            "reason_plan": node_reason_plan,
            "execute_tool": node_execute_tool,
            "observe_update": node_observe_update,
            "retry_recovery": node_retry_recovery,
            "synthesize_final": node_synthesize_final,
            "output_guardrail": node_output_guardrail,
            "save_memory": node_save_memory,
        },
    )

    unique_tools = list(dict.fromkeys(final_state["toolsUsed"]))
    structured_output = build_structured_output(
        stop_reason=final_state["stopReason"] or "GOAL_SATISFIED",
        intent="+".join(unique_tools) or final_state["turnStatus"],
        tools_invoked=unique_tools,
        citations=final_state.get("citations") or [],
        answer=final_state["finalResponse"],
        approval_ticket_id=(final_state.get("approvalTicket") or {}).get("approvalId"),
        steps_taken=final_state["stepCount"],
    )

    total_ms = max(1, round((time.perf_counter() - turn_start) * 1000, 2))
    trace = {
        "traceId": trace_id,
        "timestamp": timestamp,
        "source": source,
        "customerId": customer_id,
        "sessionId": session_id,
        "promptVersion": SYSTEM_PROMPT_VERSION,
        "llmMode": final_state["llmModeUsed"],
        "userMessageMasked": final_state["sanitizedInput"],
        "response": final_state["finalResponse"],
        "structuredOutput": structured_output,
        "status": final_state["turnStatus"],
        "stopReason": final_state["stopReason"],
        "stepsTaken": final_state["stepCount"],
        "retriesTriggered": final_state["retryCount"],
        "workflowTransitions": final_state["transitions"],
        "failureReason": final_state.get("failureReason"),
        "toolsUsed": unique_tools,
        "citations": final_state.get("citations") or [],
        "approvalTicket": final_state.get("approvalTicket"),
        "guardrailSummary": {
            "inputAction": final_state["inputCheck"]["action"],
            "inputCategory": final_state["inputCheck"]["category"],
            "triggeredRules": final_state["inputCheck"]["triggeredRules"],
            "inputPiiRedacted": final_state["inputCheck"]["piiDetected"],
            "outputRedactions": final_state["outputCheck"]["redactions"],
            "outputFlags": final_state["outputCheck"]["flags"],
            "indirectInjectionsSanitized": final_state["indirectSanitizationCount"],
        },
        "spans": final_state["spans"],
        "totalDurationMs": total_ms,
    }

    store.add_trace(trace, persist=persist_trace)
    export_trace_to_langsmith(trace)
    return trace
