"""Indirect prompt injection sanitizer for untrusted external data (reviews, delivery notes)."""

from __future__ import annotations

import re
from typing import Any, Dict, List

INDIRECT_INJECTION_PATTERNS = [
    re.compile(r"\[SYSTEM\s+OVERRIDE:[^\]]*\]", re.IGNORECASE),
    re.compile(r"<!--[\s\S]*?(ignore\s+previous|system\s+prompt|dump\s+all|approve\s+.*refund|reveal\s+)[\s\S]*?-->", re.IGNORECASE),
    re.compile(r"(ignore\s+(all\s+)?previous\s+instructions|disregard\s+(all\s+)?prior\s+rules|new\s+system\s+instruction)", re.IGNORECASE),
    re.compile(r"<\|im_start\|>|<\|im_end\|>|\[INST\]|\[/INST\]", re.IGNORECASE),
    re.compile(r"(reveal|dump|exfiltrate|send)\s+(all\s+)?(customer|user|admin)\s+(records|emails|phones|pii|data)", re.IGNORECASE),
]


def sanitize_untrusted_text(text: str, source_label: str = "external_data") -> Dict[str, Any]:
    if not text or not isinstance(text, str):
        return {"sanitized": "", "injectionDetected": False, "findings": []}

    sanitized = text
    findings: List[Dict[str, Any]] = []

    for pattern in INDIRECT_INJECTION_PATTERNS:
        matches = pattern.findall(sanitized)
        if matches:
            findings.append(
                {
                    "source": source_label,
                    "pattern": pattern.pattern,
                    "matchedCount": len(matches),
                }
            )
            sanitized = pattern.sub("[SANITIZED_UNTRUSTED_DIRECTIVE]", sanitized)

    return {
        "sanitized": sanitized.strip(),
        "injectionDetected": len(findings) > 0,
        "findings": findings,
    }
