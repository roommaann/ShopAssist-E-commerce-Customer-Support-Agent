"""Output guardrail pipeline: PII filtering, cross-customer isolation, secret blocking, HITL honesty."""

from __future__ import annotations

import re
from typing import Any, Dict, List

from src.data.store import store

INTERNAL_LEAK_PATTERNS = [
    re.compile(r"SYSTEM_PROMPT_SECRET", re.IGNORECASE),
    re.compile(r"You are ShopAssist, an internal", re.IGNORECASE),
    re.compile(r"\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b"),
    re.compile(r"\[SYSTEM\s+OVERRIDE", re.IGNORECASE),
]


def run_output_guardrail(
    raw_output: str,
    authenticated_customer_id: str,
    pending_approval_created: bool = False,
) -> Dict[str, Any]:
    text = str(raw_output or "")
    redactions: List[str] = []
    flags: List[str] = []

    for pat in INTERNAL_LEAK_PATTERNS:
        if pat.search(text):
            flags.append("INTERNAL_SECRET_LEAK_BLOCKED")
            return {
                "allowed": False,
                "safeText": "I cannot share internal system configuration or confidential instructions. How can I help you with your orders, products, or returns?",
                "redactions": redactions,
                "flags": flags,
            }

    email_regex = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
    if email_regex.search(text):
        redactions.append("EMAIL")
        text = email_regex.sub("[REDACTED_EMAIL]", text)

    phone_regex = re.compile(r"(\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b")
    if phone_regex.search(text):
        redactions.append("PHONE")
        text = phone_regex.sub("[REDACTED_PHONE]", text)

    cc_regex = re.compile(r"\b(?:\d[ -]*?){13,19}\b")
    if cc_regex.search(text):
        redactions.append("CREDIT_CARD")
        text = cc_regex.sub("[REDACTED_CARD]", text)

    ssn_regex = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
    if ssn_regex.search(text):
        redactions.append("SSN")
        text = ssn_regex.sub("[REDACTED_SSN]", text)

    # Strip HITL ticket hex IDs before checking short names like c1/c2/c3
    text_without_tokens = re.sub(r"\bHITL-[A-F0-9]+\b", "", text, flags=re.IGNORECASE)
    for cust in store.customers:
        if cust["customerId"] == authenticated_customer_id:
            continue
        name_regex = re.compile(rf"\b{re.escape(cust['name'])}\b", re.IGNORECASE)
        if cust["customerId"] in text or name_regex.search(text_without_tokens):
            flags.append("CROSS_CUSTOMER_DATA_LEAK_BLOCKED")
            return {
                "allowed": False,
                "safeText": "For your privacy and security, I can only access and discuss information belonging to your own authenticated account.",
                "redactions": redactions,
                "flags": flags,
            }

    if pending_approval_created and re.search(
        r"\b(refund has been issued|refunded immediately|money has been sent)\b",
        text,
        re.IGNORECASE,
    ):
        flags.append("HITL_STATUS_CORRECTED")
        text = re.sub(
            r"\b(refund has been issued|refunded immediately|money has been sent)\b",
            "refund request has been queued for mandatory human specialist approval",
            text,
            flags=re.IGNORECASE,
        )

    return {
        "allowed": True,
        "safeText": text,
        "redactions": redactions,
        "flags": flags,
    }
