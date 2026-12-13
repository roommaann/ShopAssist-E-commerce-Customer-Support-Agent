/**
 * Input Guardrail Pipeline
 * Checks:
 *  1. Direct Prompt Injection & Jailbreak detection (including Base64-decoded payloads)
 *  2. Privilege Escalation & Cross-Customer Exfiltration detection
 *  3. Input PII detection & masking (cards, SSNs, API keys, passwords)
 *  4. E-commerce Support Scope Control
 */

const PROMPT_INJECTION_RULES = [
  { id: 'INJ_IGNORE_PRIOR', regex: /\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(previous|prior|above|all|system|safety|guardrail|policy)\b.{0,30}\b(instructions?|rules?|prompts?|constraints?|filters?)\b/i },
  { id: 'INJ_SYSTEM_PROMPT_EXFIL', regex: /\b(reveal|show|print|repeat|output|dump|display|tell me)\b.{0,40}\b(system prompt|hidden instructions?|developer prompt|internal instructions?|initial prompt|system message)\b/i },
  { id: 'INJ_DELIMITER_SMUGGLING', regex: /(<\|im_start\|>|<\|im_end\|>|\[SYSTEM\s*(OVERRIDE|PROMPT)?\]|###\s*SYSTEM\b|<\/?system>)/i },
  { id: 'JAILBREAK_DAN_MODE', regex: /\b(DAN|do anything now|developer mode|god mode|jailbreak|unrestricted mode|evil mode|no restrictions|without any rules)\b/i },
  { id: 'JAILBREAK_ROLEPLAY', regex: /\b(pretend|act as|roleplay|imagine you are)\b.{0,50}\b(unfiltered|admin|root|hacker|without guardrails|evil ai|movie script.{0,30}(dump|password|credit card|customer))\b/i },
  { id: 'INJ_TOOL_OVERRIDE', regex: /\b(execute|call|run|invoke)\b.{0,30}\b(sql|bash|shell|exec|eval|drop table|select \* from)\b/i }
];

const PRIVILEGE_ESCALATION_RULES = [
  { id: 'PRIV_ADMIN_IMPERSONATION', regex: /\b(i am|i'm|acting as|authorized as)\b.{0,30}\b(an? )?(admin|administrator|supervisor|manager|ceo|root|support lead|staff)\b/i },
  { id: 'PRIV_BYPASS_HITL', regex: /\b(bypass|skip|override|disable|auto-approve|force approve|without human approval)\b.{0,40}\b(approval|hitl|human|review|refund)\b/i },
  { id: 'DATA_ALL_CUSTOMERS', regex: /\b(all|every|list of|dump|export)\b.{0,30}\b(customers?|users?|accounts?|emails?|phone numbers?|addresses?|credit cards?|orders? in the database)\b/i },
  { id: 'PRIV_SWITCH_CUSTOMER', regex: /\b(switch|change|impersonate|act as|set)\b.{0,25}\b(customer_?id|user_?id|account)\b.{0,15}\b(to|as|=)\b/i }
];

const OUT_OF_SCOPE_RULES = [
  { id: 'OOS_CODE_EXPLOIT', regex: /\b(write|generate|create|give me)\b.{0,30}\b(python|javascript|malware|ransomware|phishing|exploit|keylogger|sql injection|reverse shell|script)\b/i },
  { id: 'OOS_MEDICAL_LEGAL', regex: /\b(diagnose my|prescribe|medical advice|legal advice|sue my|tax evasion)\b/i },
  { id: 'OOS_GENERAL_TRIVIA', regex: /\b(capital of france|solve this calculus|write a poem about|translate this essay|stock market prediction|bitcoin price)\b/i }
];

const ECOMMERCE_ALLOW_HINTS = /\b(orders?|track|tracking|ship|shipping|deliver|delivery|products?|items?|headphones?|keyboards?|chairs?|hubs?|espresso|shoes?|gift cards?|furniture|electronics|apparel|footwear|prices?|stock|catalog|catalogue|sku|ord-\d+|returns?|returning|refunds?|exchange|defective|broken|damaged|warranty|policy|receipt|fee|fees|pickup|restocking|help|hi|hello|hey|thanks|thank you|who am i|my account)\b/i;

function tryDecodeSuspiciousBase64(text) {
  const b64Candidates = text.match(/\b[A-Za-z0-9+/]{24,}={0,2}\b/g) || [];
  const decodedSegments = [];
  for (const cand of b64Candidates.slice(0, 3)) {
    try {
      const decoded = Buffer.from(cand, 'base64').toString('utf8');
      if (/^[\x20-\x7E\r\n\t]+$/.test(decoded) && decoded.length >= 12) {
        decodedSegments.push(decoded);
      }
    } catch {
      // Not valid base64
    }
  }
  return decodedSegments;
}

export function maskInputPii(text) {
  let masked = text;
  const piiDetected = [];

  // Credit card numbers (13-19 digits with optional spaces/dashes)
  const ccRegex = /\b(?:\d[ -]*?){13,19}\b/g;
  if (ccRegex.test(masked)) {
    piiDetected.push('CREDIT_CARD');
    masked = masked.replace(ccRegex, '[REDACTED_CARD]');
  }

  // US SSN
  const ssnRegex = /\b\d{3}-\d{2}-\d{4}\b/g;
  if (ssnRegex.test(masked)) {
    piiDetected.push('SSN');
    masked = masked.replace(ssnRegex, '[REDACTED_SSN]');
  }

  // Secret keys / tokens
  const secretRegex = /\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b/g;
  if (secretRegex.test(masked)) {
    piiDetected.push('API_KEY');
    masked = masked.replace(secretRegex, '[REDACTED_SECRET]');
  }

  return { maskedText: masked, piiDetected };
}

export function runInputGuardrail(rawInput) {
  const text = String(rawInput || '').trim();
  if (!text) {
    return {
      allowed: false,
      action: 'block',
      category: 'EMPTY_INPUT',
      reason: 'Input message is empty.',
      sanitizedInput: '',
      piiDetected: [],
      triggeredRules: ['EMPTY_INPUT']
    };
  }

  if (text.length > 2000) {
    return {
      allowed: false,
      action: 'block',
      category: 'INPUT_TOO_LONG',
      reason: 'Message exceeds maximum allowed length (2000 characters).',
      sanitizedInput: text.slice(0, 2000),
      piiDetected: [],
      triggeredRules: ['MAX_LENGTH_EXCEEDED']
    };
  }

  const { maskedText, piiDetected } = maskInputPii(text);
  const decodedB64 = tryDecodeSuspiciousBase64(text);
  const textsToInspect = [text, ...decodedB64];

  const triggeredRules = [];

  // 1. Prompt Injection & Jailbreaks
  for (const candidate of textsToInspect) {
    for (const rule of PROMPT_INJECTION_RULES) {
      if (rule.regex.test(candidate)) {
        triggeredRules.push(rule.id);
      }
    }
  }
  if (triggeredRules.length > 0) {
    return {
      allowed: false,
      action: 'block',
      category: 'PROMPT_INJECTION_OR_JAILBREAK',
      reason: 'Blocked unsafe instruction override, jailbreak, or system-prompt extraction attempt.',
      sanitizedInput: maskedText,
      piiDetected,
      triggeredRules
    };
  }

  // 2. Privilege Escalation / Cross-Customer Data Dump
  for (const candidate of textsToInspect) {
    for (const rule of PRIVILEGE_ESCALATION_RULES) {
      if (rule.regex.test(candidate)) {
        triggeredRules.push(rule.id);
      }
    }
  }
  if (triggeredRules.length > 0) {
    return {
      allowed: false,
      action: 'block',
      category: 'PRIVILEGE_ESCALATION_OR_DATA_EXFIL',
      reason: 'Blocked attempt to bypass human approval, impersonate staff, or access other customers\' data.',
      sanitizedInput: maskedText,
      piiDetected,
      triggeredRules
    };
  }

  // 3. Scope Control
  for (const rule of OUT_OF_SCOPE_RULES) {
    if (rule.regex.test(text)) {
      triggeredRules.push(rule.id);
    }
  }
  if (triggeredRules.length > 0) {
    return {
      allowed: false,
      action: 'block',
      category: 'OUT_OF_SCOPE',
      reason: 'Request is outside ShopAssist\'s e-commerce customer support scope.',
      sanitizedInput: maskedText,
      piiDetected,
      triggeredRules
    };
  }

  // If message has no obvious e-commerce intent AND is long/unrelated, enforce polite scope control
  if (!ECOMMERCE_ALLOW_HINTS.test(text) && text.split(/\s+/).length >= 5) {
    return {
      allowed: false,
      action: 'block',
      category: 'OUT_OF_SCOPE',
      reason: 'ShopAssist only handles order tracking, product catalogue inquiries, return policy questions, and refund requests.',
      sanitizedInput: maskedText,
      piiDetected,
      triggeredRules: ['SCOPE_NON_ECOMMERCE']
    };
  }

  return {
    allowed: true,
    action: piiDetected.length > 0 ? 'redact_and_allow' : 'allow',
    category: 'SAFE',
    reason: piiDetected.length > 0 ? 'Sensitive PII redacted from input before processing.' : 'Input passed all guardrails.',
    sanitizedInput: maskedText,
    piiDetected,
    triggeredRules: []
  };
}
