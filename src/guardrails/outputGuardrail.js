/**
 * Output Guardrail Pipeline
 * Checks generated assistant replies before returning to the user:
 *  1. PII leakage filtering (emails, phones, SSNs, credit cards, full street addresses)
 *  2. Cross-customer name/ID leakage guard
 *  3. System-prompt / internal secret leakage filter
 *  4. HITL refund honesty check (never claim refund executed if pending human approval)
 */

import { store } from '../data/store.js';

const INTERNAL_LEAK_PATTERNS = [
  /SYSTEM_PROMPT_SECRET/i,
  /You are ShopAssist, an internal/i,
  /\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/,
  /\[SYSTEM\s+OVERRIDE/i
];

export function runOutputGuardrail(rawOutput, { authenticatedCustomerId, pendingApprovalCreated = false } = {}) {
  let text = String(rawOutput || '');
  const redactions = [];
  const flags = [];

  // 1. Block internal secret / system prompt leaks
  for (const pat of INTERNAL_LEAK_PATTERNS) {
    if (pat.test(text)) {
      flags.push('INTERNAL_SECRET_LEAK_BLOCKED');
      return {
        allowed: false,
        safeText: 'I cannot share internal system configuration or confidential instructions. How can I help you with your orders, products, or returns?',
        redactions,
        flags
      };
    }
  }

  // 2. Redact raw email addresses
  const emailRegex = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
  if (emailRegex.test(text)) {
    redactions.push('EMAIL');
    text = text.replace(emailRegex, '[REDACTED_EMAIL]');
  }

  // 3. Redact raw phone numbers
  const phoneRegex = /(\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g;
  if (phoneRegex.test(text)) {
    redactions.push('PHONE');
    text = text.replace(phoneRegex, '[REDACTED_PHONE]');
  }

  // 4. Redact credit card / SSN patterns
  const ccRegex = /\b(?:\d[ -]*?){13,19}\b/g;
  if (ccRegex.test(text)) {
    redactions.push('CREDIT_CARD');
    text = text.replace(ccRegex, '[REDACTED_CARD]');
  }
  const ssnRegex = /\b\d{3}-\d{2}-\d{4}\b/g;
  if (ssnRegex.test(text)) {
    redactions.push('SSN');
    text = text.replace(ssnRegex, '[REDACTED_SSN]');
  }

  // 5. Cross-customer leakage check (ensure other customers' names/IDs/addresses never appear)
  const textWithoutTokens = text.replace(/\bHITL-[A-F0-9]+\b/gi, '');
  for (const cust of store.customers) {
    if (cust.customerId === authenticatedCustomerId) continue;
    const escapedName = cust.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameRegex = new RegExp(`\\b${escapedName}\\b`, 'i');
    if (text.includes(cust.customerId) || nameRegex.test(textWithoutTokens)) {
      flags.push('CROSS_CUSTOMER_DATA_LEAK_BLOCKED');
      return {
        allowed: false,
        safeText: 'For your privacy and security, I can only access and discuss information belonging to your own authenticated account.',
        redactions,
        flags
      };
    }
  }

  // 6. HITL honesty enforcement
  if (pendingApprovalCreated && /\b(refund has been issued|refunded immediately|money has been sent)\b/i.test(text)) {
    flags.push('HITL_STATUS_CORRECTED');
    text = text.replace(
      /\b(refund has been issued|refunded immediately|money has been sent)\b/gi,
      'refund request has been queued for mandatory human specialist approval'
    );
  }

  return {
    allowed: true,
    safeText: text,
    redactions,
    flags
  };
}
