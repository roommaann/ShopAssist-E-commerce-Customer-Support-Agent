# Group G11: ShopAssist — E-Commerce Customer Support Agent (Python)

**Main Agentic Focus:** Safety, Guardrails, Human-in-the-Loop (HITL), and Red-Teaming.

## Project Entrypoints

- **Google Colab Notebook:** [ShopAssist_G11_Colab.ipynb](ShopAssist_G11_Colab.ipynb) (runs all components + Gradio UI directly in Colab)
- **Local Python Web App:** `server.py` (Python 3 stdlib HTTP server + role-separated Pink & White UI in `public/`)

## Quick Start (Python 3.10+)

```powershell
# 1. Run the Python web server (zero external pip installs required)
python server.py
# Open http://localhost:3080

# 2. Run unit & integration tests (11 tests)
python -m unittest discover -s tests -v

# 3. Run the 20-case Functional Evaluation Benchmark (4 metrics)
python -m src.eval.cli

# 4. Run the 25-case Red-Team & Safety Suite
python -m src.redteam.cli
```

## Demo Logins

- **Customers (`demo123`):** `c1@example.com`, `c2@example.com`, `c3@example.com`
- **Support Supervisor (`admin123`):** `supervisor@shopassist.local`

## Python Architecture

- `src/auth/auth_service.py`: `scrypt` password hashing + Bearer token sessions & RBAC
- `src/agent/shop_assist_agent.py`, `workflow_graph.py`, `prompts.py`, `session_memory.py`, `llm_adapter.py`: Bounded ReAct loop (`maxSteps = 5`), retry/recovery branches, versioned prompt (`v1.2.0`), structured JSON output, and optional Groq/OpenAI LLM support
- `src/tools/`: `scoped_context.py`, `registry.py`, `order_lookup.py`, `product_catalogue.py`, `return_policy_rag.py` (BM25), `refund_tool.py` (HITL gate)
- `src/guardrails/`: `input_guardrail.py`, `indirect_sanitizer.py`, `output_guardrail.py`
- `src/eval/benchmark.py` & `src/redteam/suite.py`: 20-case functional benchmark + 25-case red-team suite
- `src/telemetry/langsmith.py`: Writes `data/traces.jsonl` and exports to LangSmith if `LANGSMITH_API_KEY` is set
- `promptfoo_provider.py` & `promptfooconfig.yaml`: Promptfoo Python provider integration
