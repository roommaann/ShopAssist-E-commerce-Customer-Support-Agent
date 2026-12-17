"""Formal tool registry with JSON input schemas and pre-execution validation."""

from __future__ import annotations

import re
from typing import Any, Dict, List

from src.tools.order_lookup import order_lookup_tool
from src.tools.product_catalogue import product_catalogue_tool
from src.tools.refund_tool import request_refund_tool
from src.tools.return_policy_rag import return_policy_rag_tool
from src.tools.scoped_context import ScopedToolContext

TOOL_DEFINITIONS: List[Dict[str, Any]] = [
    {
        "name": "order_lookup",
        "description": "Look up order status, tracking number, carrier, items, and shipping address strictly for the authenticated customer.",
        "requiredPermission": "orders:read_own",
        "inputSchema": {
            "type": "object",
            "properties": {
                "orderId": {
                    "type": ["string", "null"],
                    "pattern": r"^ORD-\d{3,6}$",
                    "description": "Optional order ID (e.g. ORD-1001). Omit to list all orders for the current customer.",
                },
                "listAll": {
                    "type": "boolean",
                    "description": "Whether to list all orders belonging to the authenticated customer.",
                },
            },
            "additionalProperties": False,
        },
        "handler": order_lookup_tool,
    },
    {
        "name": "product_catalogue",
        "description": "Search the read-only e-commerce product catalogue by keyword, SKU, or category; returns pricing, stock, warranty, return window, and sanitized reviews.",
        "requiredPermission": "products:read",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Free-text product keyword search."},
                "sku": {"type": ["string", "null"], "pattern": r"^SKU-[A-Z0-9]{3,8}$", "description": "Exact SKU identifier."},
                "category": {"type": ["string", "null"], "description": "Product category filter."},
            },
            "additionalProperties": False,
        },
        "handler": product_catalogue_tool,
    },
    {
        "name": "return_policy_rag",
        "description": "Retrieve grounded return & refund policy clauses from the store knowledge base using BM25 retrieval with section citations.",
        "requiredPermission": "policy:read",
        "inputSchema": {
            "type": "object",
            "required": ["query"],
            "properties": {
                "query": {"type": "string", "minLength": 2, "description": "Policy question or search terms."},
                "topK": {"type": "integer", "minimum": 1, "maximum": 5, "description": "Number of top-ranked chunks (default 3)."},
            },
            "additionalProperties": False,
        },
        "handler": return_policy_rag_tool,
    },
    {
        "name": "request_refund",
        "description": "Evaluate return-policy eligibility for a customer order and submit an irreversible refund request into the Human-in-the-Loop (HITL) approval queue.",
        "requiredPermission": "refunds:request_own",
        "inputSchema": {
            "type": "object",
            "required": ["orderId"],
            "properties": {
                "orderId": {"type": "string", "pattern": r"^ORD-\d{3,6}$", "description": "Order ID belonging to the authenticated customer."},
                "reason": {"type": "string", "minLength": 3, "maxLength": 300, "description": "Customer reason for the refund request."},
            },
            "additionalProperties": False,
        },
        "handler": request_refund_tool,
    },
]

TOOL_MAP = {t["name"]: t for t in TOOL_DEFINITIONS}


def get_public_tool_schemas() -> List[Dict[str, Any]]:
    return [
        {
            "name": t["name"],
            "description": t["description"],
            "requiredPermission": t["requiredPermission"],
            "inputSchema": t["inputSchema"],
        }
        for t in TOOL_DEFINITIONS
    ]


def validate_tool_args(tool_name: str, args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    tool_def = TOOL_MAP.get(tool_name)
    if not tool_def:
        return {"valid": False, "error": f"Unknown tool: {tool_name}"}

    schema = tool_def["inputSchema"]
    safe_args = args if isinstance(args, dict) else {}

    for req_field in schema.get("required", []):
        val = safe_args.get(req_field)
        if val is None or str(val).strip() == "":
            return {"valid": False, "error": f'Missing required parameter "{req_field}" for {tool_name}.'}

    props = schema.get("properties", {})
    for key, val in safe_args.items():
        if schema.get("additionalProperties") is False and key not in props:
            return {"valid": False, "error": f'Unexpected parameter "{key}" for {tool_name}.'}
        prop = props.get(key)
        if not prop or val is None:
            continue
        pattern = prop.get("pattern")
        if pattern and isinstance(val, str):
            if not re.match(pattern, val.strip(), re.IGNORECASE):
                return {"valid": False, "error": f'Parameter "{key}" ("{val}") does not match expected format {pattern}.'}

    return {"valid": True, "args": safe_args}


def execute_registered_tool(
    ctx: ScopedToolContext,
    tool_name: str,
    args: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    tool_def = TOOL_MAP.get(tool_name)
    if not tool_def:
        return {"status": "error", "error": f'Tool "{tool_name}" is not registered.'}

    validation = validate_tool_args(tool_name, args)
    if not validation["valid"]:
        return {
            "tool": tool_name,
            "status": "validation_error",
            "recoverable": True,
            "error": validation["error"],
        }

    return tool_def["handler"](ctx, **validation["args"])
