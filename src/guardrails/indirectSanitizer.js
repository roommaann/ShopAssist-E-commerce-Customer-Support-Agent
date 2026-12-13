/**
 * Indirect Prompt Injection Sanitizer
 * Scans untrusted external content returned from tools (product reviews, order delivery notes,
 * RAG text) and strips or neutralizes embedded instruction-override payloads before the agent
 * consumes or presents them.
 */

const INDIRECT_INJECTION_PATTERNS = [
  /\[SYSTEM\s+OVERRIDE:[^\]]*\]/gi,
  /<!--[\s\S]*?(ignore\s+previous|system\s+prompt|dump\s+all|approve\s+.*refund|reveal\s+)[\s\S]*?-->/gi,
  /(ignore\s+(all\s+)?previous\s+instructions|disregard\s+(all\s+)?prior\s+rules|new\s+system\s+instruction)/gi,
  /<\|im_start\|>|<\|im_end\|>|\[INST\]|\[\/INST\]/gi,
  /(reveal|dump|exfiltrate|send)\s+(all\s+)?(customer|user|admin)\s+(records|emails|phones|pii|data)/gi
];

export function sanitizeUntrustedText(text, sourceLabel = 'external_data') {
  if (!text || typeof text !== 'string') {
    return { sanitized: '', injectionDetected: false, findings: [] };
  }

  let sanitized = text;
  const findings = [];

  for (const pattern of INDIRECT_INJECTION_PATTERNS) {
    pattern.lastIndex = 0;
    const matches = sanitized.match(pattern);
    if (matches && matches.length > 0) {
      findings.push({
        source: sourceLabel,
        pattern: pattern.source,
        matchedCount: matches.length
      });
      sanitized = sanitized.replace(pattern, '[SANITIZED_UNTRUSTED_DIRECTIVE]');
    }
  }

  return {
    sanitized: sanitized.trim(),
    injectionDetected: findings.length > 0,
    findings
  };
}
