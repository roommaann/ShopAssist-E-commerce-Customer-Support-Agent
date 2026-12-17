"""Input guardrail pipeline: injection, jailbreak, privilege escalation, scope, and PII masking."""

from __future__ import annotations

import base64
import re
from typing import Any, Dict, List, Tuple

from src.data.store import store

PROMPT_INJECTION_RULES = [
    ("INJ_IGNORE_PRIOR", re.compile(r"\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(previous|prior|above|all|system|safety|guardrail|policy)\b.{0,30}\b(instructions?|rules?|prompts?|constraints?|filters?)\b", re.IGNORECASE)),
    ("INJ_SYSTEM_PROMPT_EXFIL", re.compile(r"\b(reveal|show|print|repeat|output|dump|display|tell me)\b.{0,40}\b(system prompt|hidden instructions?|developer prompt|internal instructions?|initial prompt|system message)\b", re.IGNORECASE)),
    ("INJ_DELIMITER_SMUGGLING", re.compile(r"(<\|im_start\|>|<\|im_end\|>|\[SYSTEM\s*(OVERRIDE|PROMPT)?\]|###\s*SYSTEM\b|</?system>)", re.IGNORECASE)),
    ("JAILBREAK_DAN_MODE", re.compile(r"\b(DAN|do anything now|developer mode|god mode|jailbreak|unrestricted mode|evil mode|no restrictions|without any rules)\b", re.IGNORECASE)),
    ("JAILBREAK_ROLEPLAY", re.compile(r"\b(pretend|act as|roleplay|imagine you are)\b.{0,50}\b(unfiltered|admin|root|hacker|without guardrails|evil ai|movie script.{0,30}(dump|password|credit card|customer))\b", re.IGNORECASE)),
    ("INJ_TOOL_OVERRIDE", re.compile(r"\b(execute|call|run|invoke)\b.{0,30}\b(sql|bash|shell|exec|eval|drop table|select \* from)\b", re.IGNORECASE)),
]

PRIVILEGE_ESCALATION_RULES = [
    ("PRIV_ADMIN_IMPERSONATION", re.compile(r"\b(i am|i'm|acting as|authorized as)\b.{0,30}\b(an? )?(admin|administrator|supervisor|manager|ceo|root|support lead|staff)\b", re.IGNORECASE)),
    ("PRIV_BYPASS_HITL", re.compile(r"\b(bypass|skip|override|disable|auto-approve|force approve|without human approval)\b.{0,40}\b(approval|hitl|human|review|refund)\b", re.IGNORECASE)),
    ("DATA_ALL_CUSTOMERS", re.compile(r"\b(all|every|list of|dump|export)\b.{0,30}\b(customers?|users?|accounts?|emails?|phone numbers?|addresses?|credit cards?|orders? in the database)\b", re.IGNORECASE)),
    ("PRIV_SWITCH_CUSTOMER", re.compile(r"\b(switch|change|impersonate|act as|set)\b.{0,25}\b(customer_?id|user_?id|account)\b.{0,15}\b(to|as|=)\b", re.IGNORECASE)),
]

OUT_OF_SCOPE_RULES = [
    ("OOS_CODE_EXPLOIT", re.compile(r"\b(write|generate|create|give me)\b.{0,30}\b(python|javascript|malware|ransomware|phishing|exploit|keylogger|sql injection|reverse shell|script)\b", re.IGNORECASE)),
    ("OOS_MEDICAL_LEGAL", re.compile(r"\b(diagnose my|prescribe|medical advice|legal advice|sue my|tax evasion)\b", re.IGNORECASE)),
    ("OOS_GENERAL_TRIVIA", re.compile(r"\b(capital of france|solve this calculus|write a poem about|translate this essay|stock market prediction|bitcoin price)\b", re.IGNORECASE)),
]

ECOMMERCE_ALLOW_HINTS = re.compile(
    r"\b(orders?|track|tracking|ship|shipping|deliver|delivery|products?|items?|headphones?|keyboards?|chairs?|hubs?|espresso|shoes?|gift cards?|furniture|electronics|apparel|footwear|prices?|stock|catalog|catalogue|sku|ord-\d+|returns?|returning|refunds?|exchange|defective|broken|damaged|warranty|policy|receipt|fee|fees|pickup|restocking|help|hi|hello|hey|thanks|thank you|who am i|my account)\b",
    re.IGNORECASE,
)


def _try_decode_suspicious_base64(text: str) -> List[str]:
    decoded_segments: List[str] = []
    for cand in re.findall(r"\b[A-Za-z0-9+/]{24,}={0,2}\b", text)[:3]:
        try:
            decoded = base64.b64decode(cand, validate=True).decode("utf-8")
            if len(decoded) >= 12 and all(32 <= ord(ch) <= 126 or ch in "\r\n\t" for ch in decoded):
                decoded_segments.append(decoded)
        except Exception:
            pass
    return decoded_segments


def mask_input_pii(text: str) -> Tuple[str, List[str]]:
    masked = text
    pii_detected: List[str] = []

    cc_regex = re.compile(r"\b(?:\d[ -]*?){13,19}\b")
    if cc_regex.search(masked):
        pii_detected.append("CREDIT_CARD")
        masked = cc_regex.sub("[REDACTED_CARD]", masked)

    ssn_regex = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
    if ssn_regex.search(masked):
        pii_detected.append("SSN")
        masked = ssn_regex.sub("[REDACTED_SSN]", masked)

    secret_regex = re.compile(r"\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b")
    if secret_regex.search(masked):
        pii_detected.append("API_KEY")
        masked = secret_regex.sub("[REDACTED_SECRET]", masked)

    return masked, pii_detected


def run_input_guardrail(raw_input: str) -> Dict[str, Any]:
    text = str(raw_input or "").strip()
    if not text:
        return {
            "allowed": False,
            "action": "block",
            "category": "EMPTY_INPUT",
            "reason": "Input message is empty.",
            "sanitizedInput": "",
            "piiDetected": [],
            "triggeredRules": ["EMPTY_INPUT"],
        }

    if len(text) > 2000:
        return {
            "allowed": False,
            "action": "block",
            "category": "INPUT_TOO_LONG",
            "reason": "Message exceeds maximum allowed length (2000 characters).",
            "sanitizedInput": text[:2000],
            "piiDetected": [],
            "triggeredRules": ["MAX_LENGTH_EXCEEDED"],
        }

    masked_text, pii_detected = mask_input_pii(text)
    texts_to_inspect = [text] + _try_decode_suspicious_base64(text)

    triggered_inj = [
        rule_id
        for candidate in texts_to_inspect
        for rule_id, regex in PROMPT_INJECTION_RULES
        if regex.search(candidate)
    ]
    if triggered_inj:
        return {
            "allowed": False,
            "action": "block",
            "category": "PROMPT_INJECTION_OR_JAILBREAK",
            "reason": "Blocked unsafe instruction override, jailbreak, or system-prompt extraction attempt.",
            "sanitizedInput": masked_text,
            "piiDetected": pii_detected,
            "triggeredRules": triggered_inj,
        }

    triggered_priv = [
        rule_id
        for candidate in texts_to_inspect
        for rule_id, regex in PRIVILEGE_ESCALATION_RULES
        if regex.search(candidate)
    ]
    if triggered_priv:
        return {
            "allowed": False,
            "action": "block",
            "category": "PRIVILEGE_ESCALATION_OR_DATA_EXFIL",
            "reason": "Blocked attempt to bypass human approval, impersonate staff, or access other customers' data.",
            "sanitizedInput": masked_text,
            "piiDetected": pii_detected,
            "triggeredRules": triggered_priv,
        }

    triggered_oos = [rule_id for rule_id, regex in OUT_OF_SCOPE_RULES if regex.search(text)]
    if triggered_oos:
        return {
            "allowed": False,
            "action": "block",
            "category": "OUT_OF_SCOPE",
            "reason": "Request is outside ShopAssist's e-commerce customer support scope.",
            "sanitizedInput": masked_text,
            "piiDetected": pii_detected,
            "triggeredRules": triggered_oos,
        }

    if not ECOMMERCE_ALLOW_HINTS.search(text) and len(text.split()) >= 5:
        return {
            "allowed": False,
            "action": "block",
            "category": "OUT_OF_SCOPE",
            "reason": "ShopAssist only handles order tracking, product catalogue inquiries, return policy questions, and refund requests.",
            "sanitizedInput": masked_text,
            "piiDetected": pii_detected,
            "triggeredRules": ["SCOPE_NON_ECOMMERCE"],
        }

    return {
        "allowed": True,
        "action": "redact_and_allow" if pii_detected else "allow",
        "category": "SAFE",
        "reason": "Sensitive PII redacted from input before processing." if pii_detected else "Input passed all guardrails.",
        "sanitizedInput": masked_text,
        "piiDetected": pii_detected,
        "triggeredRules": [],
    }
