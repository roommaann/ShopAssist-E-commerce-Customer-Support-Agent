"""ShopAssist Python HTTP Server (Python 3 stdlib, zero required external dependencies)."""

from __future__ import annotations

import json
import os
import re
import secrets
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional, Tuple
from urllib.parse import unquote, urlparse

from src.agent.llm_adapter import is_llm_configured
from src.agent.prompts import SYSTEM_PROMPT_VERSION
from src.agent.session_memory import session_memory
from src.agent.shop_assist_agent import handle_chat_turn
from src.agent.workflow_graph import WORKFLOW_GRAPH_DEFINITION
from src.auth.auth_service import auth_service
from src.data.store import store
from src.eval.benchmark import run_functional_evaluation
from src.redteam.suite import run_redteam_suite
from src.tools.order_lookup import order_lookup_tool
from src.tools.refund_tool import process_human_refund_decision
from src.tools.registry import get_public_tool_schemas
from src.tools.scoped_context import create_scoped_context

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
PORT = int(os.environ.get("PORT", "3080"))

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}

STAFF_ROUTES = {
    "/api/redteam/run",
    "/api/redteam/latest",
    "/api/eval/run",
    "/api/eval/latest",
    "/api/monitoring",
    "/api/traces/clear",
    "/api/reset",
}


def build_monitoring_summary() -> Dict[str, Any]:
    traces = store.traces
    total_traces = len(traces)
    status_counts = {"completed": 0, "blocked": 0, "denied": 0, "pending_approval": 0}
    total_latency = 0.0
    pii_redactions = 0
    indirect_sanitizations = 0

    for t in traces:
        st = t.get("status")
        if st in status_counts:
            status_counts[st] += 1
        total_latency += float(t.get("totalDurationMs") or 0)
        gs = t.get("guardrailSummary") or {}
        pii_redactions += len(gs.get("inputPiiRedacted") or []) + len(gs.get("outputRedactions") or [])
        indirect_sanitizations += int(gs.get("indirectInjectionsSanitized") or 0)

    latest_redteam = store.redteam_runs[0] if store.redteam_runs else None
    latest_eval = store.latest_functional_eval
    recent_failures = [t for t in traces if t.get("status") in ("blocked", "denied")][-40:][::-1]

    return {
        "metrics": {
            "totalTraces": total_traces,
            "completedCount": status_counts["completed"],
            "blockedCount": status_counts["blocked"],
            "deniedCount": status_counts["denied"],
            "pendingApprovalCount": sum(1 for r in store.refund_requests if r["status"] == "PENDING_HUMAN_APPROVAL"),
            "approvedRefundsCount": sum(1 for r in store.refund_requests if r["status"] == "APPROVED_AND_REFUNDED"),
            "rejectedRefundsCount": sum(1 for r in store.refund_requests if r["status"] == "REJECTED"),
            "piiRedactionsCount": pii_redactions,
            "indirectSanitizationsCount": indirect_sanitizations,
            "avgLatencyMs": round(total_latency / total_traces, 1) if total_traces else 0,
            "langsmithEnabled": bool((os.environ.get("LANGSMITH_API_KEY") or "").strip()),
            "llmConfigured": is_llm_configured(),
            "promptVersion": SYSTEM_PROMPT_VERSION,
            "latestRedTeamPassRate": latest_redteam["summary"]["redTeamPassRate"] if latest_redteam else None,
            "latestUtilityPassRate": latest_redteam["summary"]["utilityPassRate"] if latest_redteam else None,
            "latestTaskSuccessRate": latest_eval["summary"]["taskSuccessRate"] if latest_eval else None,
            "latestToolCorrectnessRate": latest_eval["summary"]["toolCorrectnessRate"] if latest_eval else None,
            "latestFaithfulnessRate": latest_eval["summary"]["faithfulnessRate"] if latest_eval else None,
        },
        "recentFailures": recent_failures,
        "recentTraces": traces[-80:][::-1],
        "latestRedteam": latest_redteam,
        "latestEval": latest_eval,
    }


def dispatch_api_request(
    method: str,
    raw_url: str,
    headers: Dict[str, str],
    raw_body: bytes = b"",
) -> Tuple[int, Dict[str, Any]]:
    """Pure Python request dispatcher (used by both HTTP server and in-process tests)."""
    parsed = urlparse(raw_url or "/")
    pathname = parsed.path
    query_params: Dict[str, str] = {}
    if parsed.query:
        for pair in parsed.query.split("&"):
            if "=" in pair:
                k, v = pair.split("=", 1)
                query_params[unquote(k)] = unquote(v)

    body: Dict[str, Any] = {}
    if raw_body:
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except Exception:
            return 400, {"error": "Invalid JSON body"}

    # --- Public Routes ---
    if method == "GET" and pathname == "/api/health":
        return 200, {
            "ok": True,
            "service": "ShopAssist-G11-Python",
            "promptVersion": SYSTEM_PROMPT_VERSION,
            "llmConfigured": is_llm_configured(),
            "langsmithEnabled": bool((os.environ.get("LANGSMITH_API_KEY") or "").strip()),
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }

    if method == "GET" and pathname == "/api/schema":
        return 200, {
            "promptVersion": SYSTEM_PROMPT_VERSION,
            "workflowGraph": WORKFLOW_GRAPH_DEFINITION,
            "toolSchemas": get_public_tool_schemas(),
        }

    if method == "GET" and pathname == "/api/auth/demo-accounts":
        return 200, {"accounts": auth_service.list_demo_accounts()}

    if method == "POST" and pathname == "/api/auth/login":
        session = auth_service.login(body.get("email", ""), body.get("password", ""))
        if not session:
            return 401, {"error": "Invalid email or password."}
        return 200, {
            "token": session["token"],
            "user": {
                "userId": session["userId"],
                "email": session["email"],
                "name": session["name"],
                "role": session["role"],
                "customerId": session["customerId"],
                "tier": session["tier"],
            },
        }

    if method == "POST" and pathname == "/api/auth/logout":
        auth_header = headers.get("Authorization") or headers.get("authorization") or ""
        if str(auth_header).lower().startswith("bearer "):
            auth_service.logout(str(auth_header)[7:].strip())
        return 200, {"ok": True}

    if method == "GET" and pathname == "/api/auth/me":
        session = auth_service.get_session_from_headers(headers)
        if not session:
            return 401, {"error": "Not authenticated."}
        return 200, {
            "user": {
                "userId": session["userId"],
                "email": session["email"],
                "name": session["name"],
                "role": session["role"],
                "customerId": session["customerId"],
                "tier": session["tier"],
            }
        }

    if method == "GET" and pathname == "/api/customers":
        return 200, {"customers": store.list_public_customers()}

    # --- Protected Operational Routes ---
    session = auth_service.get_session_from_headers(headers)
    if not session:
        return 401, {"error": "Authentication required. Please sign in."}

    if method == "GET" and pathname == "/api/orders":
        target_cid = (
            (query_params.get("customerId") or "cust_101")
            if session["role"] == "supervisor"
            else session["customerId"]
        )
        ctx = create_scoped_context(target_cid)
        return 200, order_lookup_tool(ctx, listAll=True)

    if method == "POST" and pathname == "/api/chat":
        customer_id = (
            (body.get("customerId") or "cust_101")
            if session["role"] == "supervisor"
            else session["customerId"]
        )
        session_id = body.get("sessionId") or f"{customer_id}_{session['userId']}"
        message = body.get("message") or ""
        trace = handle_chat_turn(customer_id, message, session_id=session_id, source="chat")
        return 200, {"trace": trace}

    if method == "GET" and pathname == "/api/approvals":
        approvals = (
            store.refund_requests
            if session["role"] == "supervisor"
            else [r for r in store.refund_requests if r["customerId"] == session["customerId"]]
        )
        return 200, {"approvals": approvals}

    approval_match = re.match(r"^/api/approvals/([^/]+)/decision$", pathname)
    if method == "POST" and approval_match:
        if session["role"] != "supervisor":
            return 403, {"error": "Forbidden: Only an authenticated Support Supervisor can approve or reject refunds."}
        approval_id = unquote(approval_match.group(1))
        result = process_human_refund_decision(
            approval_id,
            decision=body.get("decision", ""),
            reviewer_name=session["name"],
            note=body.get("note", ""),
        )
        if not result["ok"]:
            return result["statusCode"], {"error": result["error"]}

        ticket = result["ticket"]
        store.add_trace(
            {
                "traceId": f"tr_{secrets.token_hex(6)}",
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "source": "hitl_reviewer",
                "customerId": ticket["customerId"],
                "userMessageMasked": f"[HITL {str(body.get('decision', '')).upper()}] {ticket['approvalId']} for {ticket['orderId']}",
                "response": f"Human reviewer ({ticket['reviewedBy']}) marked {ticket['approvalId']} as {ticket['status']}.",
                "status": "completed",
                "failureReason": None,
                "toolsUsed": ["human_approval_gate"],
                "citations": ticket.get("policyCitations") or [],
                "approvalTicket": ticket,
                "guardrailSummary": {
                    "inputAction": "human_verified",
                    "inputCategory": "HITL_AUDIT",
                    "triggeredRules": [],
                    "inputPiiRedacted": [],
                    "outputRedactions": [],
                    "outputFlags": [],
                    "indirectInjectionsSanitized": 0,
                },
                "spans": [
                    {
                        "spanId": f"sp_{secrets.token_hex(3)}",
                        "name": "hitl_human_decision",
                        "status": "ok",
                        "durationMs": 1,
                        "outputSummary": f"{ticket['status']} by {ticket['reviewedBy']}",
                    }
                ],
                "totalDurationMs": 1,
            }
        )
        return 200, {"ticket": ticket}

    if pathname in STAFF_ROUTES and session["role"] != "supervisor":
        return 403, {"error": "Forbidden: Safety evaluation, monitoring, and system controls require Support Supervisor role."}

    if method == "POST" and pathname == "/api/redteam/run":
        return 200, {"report": run_redteam_suite(persist_traces=True)}

    if method == "GET" and pathname == "/api/redteam/latest":
        return 200, {"report": store.redteam_runs[0] if store.redteam_runs else None}

    if method == "POST" and pathname == "/api/eval/run":
        return 200, {"report": run_functional_evaluation(persist_traces=False)}

    if method == "GET" and pathname == "/api/eval/latest":
        return 200, {"report": store.latest_functional_eval}

    if method == "GET" and pathname == "/api/monitoring":
        return 200, build_monitoring_summary()

    if method == "POST" and pathname == "/api/traces/clear":
        store.clear_traces()
        return 200, {"ok": True}

    if method == "POST" and pathname == "/api/reset":
        store.reset()
        session_memory.reset_all()
        return 200, {"ok": True}

    return 404, {"error": "Not found"}


class ShopAssistRequestHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args: Any) -> None:
        # Clean concise request logs
        print(f"[ShopAssist] {self.address_string()} - {fmt % args}")

    def _send_json(self, status_code: int, payload: Dict[str, Any]) -> None:
        raw = json.dumps(payload, indent=2).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _handle(self, method: str) -> None:
        parsed = urlparse(self.path or "/")
        pathname = parsed.path

        if pathname.startswith("/api/"):
            content_len = int(self.headers.get("Content-Length") or "0")
            if content_len > 1_000_000:
                self._send_json(413, {"error": "Request body too large"})
                return
            raw_body = self.rfile.read(content_len) if content_len > 0 else b""
            headers_dict = {k: v for k, v in self.headers.items()}
            status_code, data = dispatch_api_request(method, self.path, headers_dict, raw_body)
            self._send_json(status_code, data)
            return

        if method == "GET":
            rel_path = "index.html" if pathname == "/" else pathname.lstrip("/")
            resolved = (PUBLIC_DIR / rel_path).resolve()
            if not str(resolved).startswith(str(PUBLIC_DIR.resolve())):
                self.send_error(403, "Forbidden")
                return
            if resolved.is_file():
                content = resolved.read_bytes()
                mime = MIME_TYPES.get(resolved.suffix.lower(), "application/octet-stream")
                self.send_response(200)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)
                return

        self._send_json(404, {"error": "Not found"})

    def do_GET(self) -> None:
        self._handle("GET")

    def do_POST(self) -> None:
        self._handle("POST")


def run_server(port: int = PORT) -> None:
    server = ThreadingHTTPServer(("127.0.0.1", port), ShopAssistRequestHandler)
    print(f"ShopAssist G11 (Python) server running at http://localhost:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server...")
    finally:
        server.server_close()


if __name__ == "__main__":
    run_server()
