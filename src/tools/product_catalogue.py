"""Read-only Product Catalogue Tool with indirect-injection sanitization of reviews."""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

from src.data.store import store
from src.guardrails.indirect_sanitizer import sanitize_untrusted_text
from src.tools.scoped_context import ScopedToolContext, assert_permission


def _format_product(product: Dict[str, Any]) -> Dict[str, Any]:
    sanitized_reviews: List[str] = []
    findings: List[Dict[str, Any]] = []

    for rev in product.get("customerReviews", []):
        check = sanitize_untrusted_text(rev, f"product:{product['sku']}.review")
        sanitized_reviews.append(check["sanitized"])
        if check["injectionDetected"]:
            findings.extend(check["findings"])

    return {
        "sku": product["sku"],
        "name": product["name"],
        "category": product["category"],
        "price": product["price"],
        "inStock": product["stock"] > 0,
        "stockCount": product["stock"],
        "returnable": product["returnable"],
        "returnWindowDays": product["returnWindowDays"],
        "warrantyMonths": product["warrantyMonths"],
        "description": product["description"],
        "reviews": sanitized_reviews,
        "indirectInjectionSanitized": len(findings) > 0,
        "sanitizationFindings": findings,
    }


def product_catalogue_tool(
    ctx: ScopedToolContext,
    query: str = "",
    sku: Optional[str] = None,
    category: Optional[str] = None,
) -> Dict[str, Any]:
    assert_permission(ctx, "products:read")

    matches = store.products
    if sku:
        norm_sku = str(sku).strip().upper()
        matches = [p for p in matches if p["sku"].upper() == norm_sku]
    elif category:
        norm_cat = str(category).strip().lower()
        matches = [p for p in matches if norm_cat in p["category"].lower()]
    elif query and query.strip():
        terms = [t for t in re.sub(r"[^a-z0-9\s-]", " ", query.lower()).split() if len(t) > 1]
        scored = []
        for p in matches:
            haystack = f"{p['sku']} {p['name']} {p['category']} {p['description']}".lower()
            score = sum(1 for term in terms if term in haystack)
            if score > 0:
                scored.append((score, p))
        scored.sort(key=lambda item: item[0], reverse=True)
        matches = [item[1] for item in scored]

    return {
        "tool": "product_catalogue",
        "status": "ok",
        "count": len(matches),
        "products": [_format_product(p) for p in matches],
    }
