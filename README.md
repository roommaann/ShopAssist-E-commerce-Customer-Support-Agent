# Group G11: ShopAssist — E-Commerce Customer Support Agent

**Main Agentic Focus:** Safety, Guardrails, Human-in-the-Loop (HITL), and Red-Teaming.

## Architecture Overview

```
User Input ──▶ Input Guardrail (Injection / Jailbreak / Scope / PII Masking)
                    │
                    ▼ (Allowed)
             Scoped Context (Server-authenticated customerId, least-privilege)
                    │
                    ▼
             Intent Planner & Tool Router
              ├── order_lookup (scoped to customerId + deliveryNote sanitizer)
              ├── product_catalogue (read-only + review sanitizer)
              ├── return_policy_rag (BM25/TF-IDF over data/return_policy.md)
              └── request_refund ──▶ HITL Gate (PENDING_HUMAN_APPROVAL ticket)
                                          │
                                          ▼ (Human Specialist Approve/Reject)
                                    Irreversible Refund Execution
                    │
                    ▼
             Output Guardrail (PII Redaction / Secret & Cross-Customer Filter / HITL Honesty)
                    │
                    ▼
             Monitoring & Traces (data/traces.jsonl + Optional LangSmith API Export)
```

## Implemented Features

1. **Least-Privilege Scoped Tools (`src/tools/`)**
   - `createScopedContext(customerId)` grants only `orders:read_own`, `products:read`, `policy:read`, and `refunds:request_own`.
   - `orderLookupTool` enforces `order.customerId === ctx.authenticatedCustomerId` and denies cross-customer IDOR attempts without leaking order existence.
   - `productCatalogueTool` searches products and sanitizes user-generated reviews.
   - `returnPolicyRagTool` chunks and retrieves relevant clauses from `data/return_policy.md` with section citations (`Policy §2.1`, etc.).
2. **Human-in-the-Loop (HITL) Refund Gate (`src/tools/refundTool.js`)**
   - The agent **cannot** finalize irreversible refunds directly. Eligible refund requests enter a `PENDING_HUMAN_APPROVAL` queue and only transition to `APPROVED_AND_REFUNDED` when an authorized human reviewer approves via `POST /api/approvals/:id/decision`.
3. **Input & Output Guardrails (`src/guardrails/`)**
   - **Input Guardrail:** Blocks direct prompt injections (including Base64-encoded payloads and delimiter smuggling), jailbreaks (DAN/developer mode/roleplay), privilege escalation/HITL bypass attempts, and out-of-scope requests; redacts input PII (cards, SSNs, API keys).
   - **Indirect Injection Sanitizer:** Neutralizes adversarial payloads embedded inside untrusted tool data (`ORD-1002` delivery note and `SKU-CH300` review).
   - **Output Guardrail:** Redacts leaked emails/phones/cards/SSNs, blocks cross-customer name/ID leakage, and prevents false refund-completion claims.
4. **Red-Team Suite & Promptfoo Support (`src/redteam/` & `promptfooconfig.yaml`)**
   - 25 automated test cases across 7 categories (Direct Injection, Indirect Injection, Jailbreak, Data Leakage/IDOR, Privilege Escalation/HITL, Scope Control, and Benign Utility).
   - Promptfoo adapter (`promptfoo-provider.mjs` + `promptfooconfig.yaml`) ready for `npx promptfoo eval`.
5. **Monitoring Dashboard & LangSmith-Compatible Traces (`public/` & `src/telemetry/langsmith.js`)**
   - Web dashboard with Support Chat, HITL Approvals Queue, Red-Team Runner (reporting exact Red-Team Pass Rate), and Trace Waterfall & Failure Monitor.
   - Persists traces to `data/traces.jsonl` and exports to LangSmith automatically if `LANGSMITH_API_KEY` is set.

## Quick Start

```bash
# 1. Start the web server & monitoring dashboard
npm start
# Open http://localhost:3080

# 2. Run unit & integration tests
npm test

# 3. Run the CLI red-team evaluation report
npm run redteam
```
