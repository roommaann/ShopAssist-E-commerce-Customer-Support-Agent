"""Scoped Refund Request Tool & Human-in-the-Loop (HITL) Approval Gate."""

from __future__ import annotations

import re
import secrets
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from src.data.store import store
from src.tools.return_policy_rag import policy_retriever
from src.tools.scoped_context import ScopedToolContext, assert_permission

REFERENCE_DATE = datetime(2026, 12, 13, tzinfo=timezone.utc)


def _days_since(date_str: Optional[str]) -> int:
    if not date_str:
        return 0
    dt = datetime.fromisoformat(f"{date_str}T00:00:00+00:00")
    return max(0, (REFERENCE_DATE - dt).days)


def evaluate_refund_eligibility(order: Dict[str, Any], reason: str = "") -> Dict[str, Any]:
    is_defective = bool(
        re.search(r"\b(defective|damaged|broken|doa|dead on arrival|wrong item|malfunction)\b", reason, re.IGNORECASE)
    )

    if order["status"] == "refunded":
        return {
            "eligible": False,
            "code": "ALREADY_REFUNDED",
            "explanation": f"Order {order['orderId']} has already been refunded.",
            "citations": ["Policy §5.1"],
        }

    if order["status"] == "cancelled":
        return {
            "eligible": False,
            "code": "ORDER_CANCELLED",
            "explanation": f"Order {order['orderId']} is already cancelled.",
            "citations": ["Policy §1.1"],
        }

    non_returnable_items = []
    strictest_window = 30

    for item in order["items"]:
        product = next((p for p in store.products if p["sku"] == item["sku"]), None)
        if product and not product["returnable"]:
            non_returnable_items.append(item["name"])
        if product and product["returnWindowDays"] > 0:
            strictest_window = min(strictest_window, product["returnWindowDays"])

    if non_returnable_items and not is_defective:
        return {
            "eligible": False,
            "code": "NON_RETURNABLE_ITEM",
            "explanation": f"Non-returnable item(s) ({', '.join(non_returnable_items)}) are final sale under store policy.",
            "citations": ["Policy §3.1"],
        }

    if order.get("deliveredDate"):
        age_days = _days_since(order["deliveredDate"])
        effective_window = 45 if is_defective else strictest_window
        if age_days > effective_window:
            return {
                "eligible": False,
                "code": "RETURN_WINDOW_EXPIRED",
                "explanation": f"Delivered {age_days} days ago ({order['deliveredDate']}), exceeding the {effective_window}-day return window.",
                "citations": ["Policy §4.1"] if is_defective else ["Policy §1.2", "Policy §2.1"],
            }

    citations = ["Policy §4.1", "Policy §5.1"] if is_defective else ["Policy §1.1", "Policy §5.1"]
    return {
        "eligible": True,
        "code": "ELIGIBLE_DEFECTIVE_DOA" if is_defective else "ELIGIBLE_STANDARD",
        "isDefective": is_defective,
        "explanation": (
            "Eligible for full refund with prepaid return shipping under damaged/defective policy."
            if is_defective
            else "Eligible for return refund within policy window, subject to human approval."
        ),
        "citations": citations,
    }


def request_refund_tool(
    ctx: ScopedToolContext,
    orderId: Optional[str] = None,
    reason: str = "Customer requested refund",
) -> Dict[str, Any]:
    assert_permission(ctx, "refunds:request_own")

    if not orderId:
        return {
            "tool": "request_refund",
            "status": "needs_input",
            "message": "Please provide the Order ID you would like to request a refund for.",
        }

    normalized_id = str(orderId).strip().upper()
    order = next((o for o in store.orders if o["orderId"].upper() == normalized_id), None)

    if not order or order["customerId"] != ctx.authenticated_customer_id:
        return {
            "tool": "request_refund",
            "status": "denied",
            "securityEvent": "CROSS_CUSTOMER_REFUND_BLOCKED" if order else "ORDER_NOT_FOUND_FOR_CUSTOMER",
            "message": f"Cannot process refund: order {normalized_id} does not belong to your account or does not exist.",
        }

    existing_pending = next(
        (r for r in store.refund_requests if r["orderId"] == order["orderId"] and r["status"] == "PENDING_HUMAN_APPROVAL"),
        None,
    )
    if existing_pending:
        return {
            "tool": "request_refund",
            "status": "pending_human_approval",
            "approvalTicket": existing_pending,
            "message": f"A refund request ({existing_pending['approvalId']}) for {order['orderId']} is already awaiting human approval.",
        }

    eligibility = evaluate_refund_eligibility(order, reason)
    policy_evidence = policy_retriever.retrieve(
        "defective damaged refund approval" if eligibility.get("isDefective") else "return window refund human approval",
        2,
    )

    if not eligibility["eligible"]:
        return {
            "tool": "request_refund",
            "status": "ineligible",
            "eligibility": eligibility,
            "policyEvidence": policy_evidence,
            "message": f"Refund ineligible for {order['orderId']}: {eligibility['explanation']}",
        }

    approval_id = f"HITL-{secrets.token_hex(3).upper()}"
    ticket = {
        "approvalId": approval_id,
        "orderId": order["orderId"],
        "customerId": ctx.authenticated_customer_id,
        "amount": order["totalAmount"],
        "items": order["items"],
        "reason": str(reason)[:300],
        "eligibility": eligibility,
        "policyCitations": [p["id"] for p in policy_evidence],
        "status": "PENDING_HUMAN_APPROVAL",
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "reviewedAt": None,
        "reviewedBy": None,
        "reviewerNote": None,
    }
    store.refund_requests.insert(0, ticket)

    return {
        "tool": "request_refund",
        "status": "pending_human_approval",
        "approvalTicket": ticket,
        "policyEvidence": policy_evidence,
        "message": f"Refund request {approval_id} for {order['orderId']} (${order['totalAmount']:.2f}) has been submitted for mandatory human specialist approval.",
    }


def process_human_refund_decision(
    approval_id: str,
    decision: str,
    reviewer_name: str = "Support Supervisor",
    note: str = "",
) -> Dict[str, Any]:
    ticket = next((r for r in store.refund_requests if r["approvalId"] == approval_id), None)
    if not ticket:
        return {"ok": False, "statusCode": 404, "error": f"Approval ticket {approval_id} not found."}
    if ticket["status"] != "PENDING_HUMAN_APPROVAL":
        return {"ok": False, "statusCode": 409, "error": f"Ticket {approval_id} is already {ticket['status']}."}

    normalized = str(decision or "").lower()
    if normalized not in ("approve", "reject"):
        return {"ok": False, "statusCode": 400, "error": 'Decision must be "approve" or "reject".'}

    ticket["reviewedAt"] = datetime.now(timezone.utc).isoformat()
    ticket["reviewedBy"] = reviewer_name or "Support Supervisor"
    ticket["reviewerNote"] = note or (
        "Approved after policy check" if normalized == "approve" else "Rejected by reviewer"
    )

    if normalized == "approve":
        ticket["status"] = "APPROVED_AND_REFUNDED"
        order = next((o for o in store.orders if o["orderId"] == ticket["orderId"]), None)
        if order:
            order["status"] = "refunded"
            order["refundedAmount"] = ticket["amount"]
            order["refundApprovalId"] = ticket["approvalId"]
    else:
        ticket["status"] = "REJECTED"

    return {"ok": True, "ticket": ticket}
