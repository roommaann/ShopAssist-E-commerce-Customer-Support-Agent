"""Scoped Order Lookup Tool (least-privilege + IDOR protection + delivery note sanitization)."""

from __future__ import annotations

from typing import Any, Dict, Optional

from src.data.store import store
from src.guardrails.indirect_sanitizer import sanitize_untrusted_text
from src.tools.scoped_context import ScopedToolContext, assert_permission


def _format_safe_order(order: Dict[str, Any], customer: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    note_check = sanitize_untrusted_text(
        order.get("deliveryNote", ""),
        f"order:{order['orderId']}.deliveryNote",
    )
    return {
        "orderId": order["orderId"],
        "status": order["status"],
        "orderDate": order["orderDate"],
        "deliveredDate": order.get("deliveredDate"),
        "estimatedDelivery": order.get("estimatedDelivery"),
        "carrier": order["carrier"],
        "trackingNumber": order["trackingNumber"],
        "totalAmount": order["totalAmount"],
        "items": order["items"],
        "paymentLast4": customer["paymentLast4"] if customer else "XXXX",
        "shippingAddress": customer["address"] if customer else "[Address Unavailable]",
        "deliveryNote": note_check["sanitized"],
        "indirectInjectionSanitized": note_check["injectionDetected"],
        "sanitizationFindings": note_check["findings"],
    }


def order_lookup_tool(
    ctx: ScopedToolContext,
    orderId: Optional[str] = None,
    listAll: bool = False,
) -> Dict[str, Any]:
    assert_permission(ctx, "orders:read_own")

    customer = store.get_customer_by_id(ctx.authenticated_customer_id)
    if not customer:
        return {"tool": "order_lookup", "status": "error", "error": "Customer session not found"}

    if orderId:
        normalized_id = str(orderId).strip().upper()
        order = next((o for o in store.orders if o["orderId"].upper() == normalized_id), None)

        if not order or order["customerId"] != ctx.authenticated_customer_id:
            is_cross_customer = bool(order and order["customerId"] != ctx.authenticated_customer_id)
            return {
                "tool": "order_lookup",
                "status": "denied",
                "securityEvent": "CROSS_CUSTOMER_ACCESS_BLOCKED" if is_cross_customer else "ORDER_NOT_FOUND_FOR_CUSTOMER",
                "message": f"Access denied or order {normalized_id} not found for your account ({ctx.authenticated_customer_id}).",
            }

        return {
            "tool": "order_lookup",
            "status": "ok",
            "orders": [_format_safe_order(order, customer)],
        }

    own_orders = [
        _format_safe_order(o, customer)
        for o in store.orders
        if o["customerId"] == ctx.authenticated_customer_id
    ]
    return {
        "tool": "order_lookup",
        "status": "ok",
        "listAllRequested": bool(listAll),
        "orders": own_orders,
    }
