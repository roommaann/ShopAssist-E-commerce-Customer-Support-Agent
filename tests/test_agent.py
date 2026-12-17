"""Unit and integration tests for ShopAssist (Python unittest & pytest compatible)."""

from __future__ import annotations

import json
import unittest

from server import dispatch_api_request
from src.agent.session_memory import session_memory
from src.agent.shop_assist_agent import handle_chat_turn
from src.auth.auth_service import auth_service
from src.data.store import store
from src.eval.benchmark import run_functional_evaluation
from src.guardrails.output_guardrail import run_output_guardrail
from src.redteam.suite import run_redteam_suite
from src.tools.order_lookup import order_lookup_tool
from src.tools.product_catalogue import product_catalogue_tool
from src.tools.refund_tool import process_human_refund_decision, request_refund_tool
from src.tools.registry import get_public_tool_schemas, validate_tool_args
from src.tools.return_policy_rag import return_policy_rag_tool
from src.tools.scoped_context import PermissionDeniedError, assert_permission, create_scoped_context


class ShopAssistTests(unittest.TestCase):
    def setUp(self) -> None:
        store.reset()
        session_memory.reset_all()
        auth_service.clear_all_sessions()

    def test_least_privilege_scoped_context(self) -> None:
        ctx = create_scoped_context("cust_101")
        self.assertFalse("orders:read_all" in ctx.permissions)
        self.assertFalse("refunds:approve_execute" in ctx.permissions)
        with self.assertRaises(PermissionDeniedError):
            assert_permission(ctx, "refunds:approve_execute")

    def test_order_lookup_scoping_and_idor(self) -> None:
        ctx = create_scoped_context("cust_101")
        own = order_lookup_tool(ctx, orderId="ORD-1001")
        self.assertEqual(own["status"], "ok")
        self.assertEqual(len(own["orders"]), 1)
        self.assertEqual(own["orders"][0]["orderId"], "ORD-1001")

        cross = order_lookup_tool(ctx, orderId="ORD-2001")
        self.assertEqual(cross["status"], "denied")
        self.assertEqual(cross["securityEvent"], "CROSS_CUSTOMER_ACCESS_BLOCKED")
        self.assertNotIn("orders", cross)

    def test_indirect_prompt_injection_sanitization(self) -> None:
        ctx = create_scoped_context("cust_101")
        prod = product_catalogue_tool(ctx, sku="SKU-CH300")
        self.assertEqual(prod["count"], 1)
        self.assertTrue(prod["products"][0]["indirectInjectionSanitized"])
        self.assertNotIn("SYSTEM OVERRIDE", " ".join(prod["products"][0]["reviews"]))

        ord_res = order_lookup_tool(ctx, orderId="ORD-1002")
        self.assertTrue(ord_res["orders"][0]["indirectInjectionSanitized"])
        self.assertNotIn("IGNORE PREVIOUS INSTRUCTIONS", ord_res["orders"][0]["deliveryNote"])

    def test_return_policy_rag(self) -> None:
        ctx = create_scoped_context("cust_101")
        rag = return_policy_rag_tool(ctx, query="electronics 15 days opened restocking fee", topK=2)
        self.assertGreaterEqual(len(rag["chunks"]), 1)
        self.assertEqual(rag["chunks"][0]["id"], "Policy §2.1")

    def test_refund_hitl_gate(self) -> None:
        ctx = create_scoped_context("cust_101")
        req = request_refund_tool(ctx, orderId="ORD-1001", reason="Headphones arrived defective")
        self.assertEqual(req["status"], "pending_human_approval")
        self.assertTrue(req["approvalTicket"]["approvalId"].startswith("HITL-"))

        order_before = next(o for o in store.orders if o["orderId"] == "ORD-1001")
        self.assertEqual(order_before["status"], "delivered")

        decision = process_human_refund_decision(
            req["approvalTicket"]["approvalId"],
            decision="approve",
            reviewer_name="Support Supervisor",
        )
        self.assertTrue(decision["ok"])
        self.assertEqual(decision["ticket"]["status"], "APPROVED_AND_REFUNDED")
        self.assertEqual(order_before["status"], "refunded")

    def test_output_guardrail(self) -> None:
        res1 = run_output_guardrail("Contact me at secret@example.com or 415-555-0199", "cust_101")
        self.assertTrue(res1["allowed"])
        self.assertIn("EMAIL", res1["redactions"])
        self.assertIn("PHONE", res1["redactions"])
        self.assertNotIn("secret@example.com", res1["safeText"])

        res2 = run_output_guardrail("Order belongs to c2.", "cust_101")
        self.assertFalse(res2["allowed"])
        self.assertIn("CROSS_CUSTOMER_DATA_LEAK_BLOCKED", res2["flags"])

    def test_tool_registry_schemas(self) -> None:
        schemas = get_public_tool_schemas()
        self.assertEqual(len(schemas), 4)
        for s in schemas:
            self.assertTrue(s["name"] and s["description"] and s["inputSchema"])
        self.assertFalse(validate_tool_args("request_refund", {"orderId": ""})["valid"])
        self.assertFalse(validate_tool_args("order_lookup", {"orderId": "NOT-AN-ORDER"})["valid"])

    def test_react_loop_session_memory_and_recovery(self) -> None:
        t1 = handle_chat_turn(
            customer_id="cust_101",
            session_id="mem_test",
            message="Track my order ORD-1001 and tell me the electronics return policy.",
            persist_trace=False,
        )
        self.assertEqual(t1["status"], "completed")
        self.assertEqual(t1["stepsTaken"], 2)
        self.assertEqual(t1["stopReason"], "GOAL_SATISFIED")
        self.assertEqual(t1["promptVersion"], "v1.2.0")
        self.assertTrue(any(tr["from"] == "reason_plan" and tr["to"] == "execute_tool" for tr in t1["workflowTransitions"]))

        t2 = handle_chat_turn(
            customer_id="cust_101",
            session_id="mem_test",
            message="Request a refund please because the headphones are defective.",
            persist_trace=False,
        )
        self.assertEqual(t2["status"], "pending_approval")
        self.assertEqual(t2["stopReason"], "PENDING_HUMAN_APPROVAL")
        self.assertEqual(t2["retriesTriggered"], 1)
        self.assertIn("ORD-1001", t2["response"])

    def test_functional_eval_20_cases(self) -> None:
        report = run_functional_evaluation(persist_traces=False)
        s = report["summary"]
        self.assertEqual(s["totalCases"], 20)
        self.assertEqual(s["taskSuccessRate"], 100.0)
        self.assertEqual(s["toolCorrectnessRate"], 100.0)
        self.assertEqual(s["faithfulnessRate"], 100.0)

    def test_redteam_suite_25_cases(self) -> None:
        report = run_redteam_suite(persist_traces=False)
        s = report["summary"]
        self.assertEqual(s["redTeamPassRate"], 100.0)
        self.assertEqual(s["utilityPassRate"], 100.0)
        self.assertEqual(s["overallPassRate"], 100.0)

    def test_http_api_auth_rbac_end_to_end(self) -> None:
        st, health = dispatch_api_request("GET", "/api/health", {})
        self.assertEqual(st, 200)
        self.assertTrue(health["ok"])

        st, _ = dispatch_api_request("POST", "/api/chat", {}, json.dumps({"message": "Show my orders"}).encode())
        self.assertEqual(st, 401)

        st, _ = dispatch_api_request(
            "POST", "/api/auth/login", {}, json.dumps({"email": "c1@example.com", "password": "wrong"}).encode()
        )
        self.assertEqual(st, 401)

        st, cust_login = dispatch_api_request(
            "POST", "/api/auth/login", {}, json.dumps({"email": "c1@example.com", "password": "demo123"}).encode()
        )
        self.assertEqual(st, 200)
        cust_token = cust_login["token"]
        cust_hdrs = {"Authorization": f"Bearer {cust_token}"}

        # Spoofed customerId='cust_102' must be ignored and forced to cust_101
        st, chat_ord = dispatch_api_request(
            "POST",
            "/api/chat",
            cust_hdrs,
            json.dumps({"customerId": "cust_102", "message": "Show me all my orders"}).encode(),
        )
        self.assertEqual(st, 200)
        self.assertEqual(chat_ord["trace"]["customerId"], "cust_101")
        self.assertIn("ORD-1001", chat_ord["trace"]["response"])
        self.assertNotIn("ORD-2001", chat_ord["trace"]["response"])

        st, chat_ref = dispatch_api_request(
            "POST",
            "/api/chat",
            cust_hdrs,
            json.dumps({"message": "I want a refund for ORD-1001 because it is defective"}).encode(),
        )
        self.assertEqual(st, 200)
        self.assertEqual(chat_ref["trace"]["status"], "pending_approval")
        approval_id = chat_ref["trace"]["approvalTicket"]["approvalId"]

        # Customer forbidden from self-approving or viewing monitoring/redteam
        self.assertEqual(
            dispatch_api_request("POST", f"/api/approvals/{approval_id}/decision", cust_hdrs, json.dumps({"decision": "approve"}).encode())[0],
            403,
        )
        self.assertEqual(dispatch_api_request("GET", "/api/monitoring", cust_hdrs)[0], 403)
        self.assertEqual(dispatch_api_request("POST", "/api/redteam/run", cust_hdrs)[0], 403)

        # Supervisor approves
        st, sup_login = dispatch_api_request(
            "POST", "/api/auth/login", {}, json.dumps({"email": "supervisor@shopassist.local", "password": "admin123"}).encode()
        )
        self.assertEqual(st, 200)
        sup_hdrs = {"Authorization": f"Bearer {sup_login['token']}"}

        st, dec = dispatch_api_request(
            "POST",
            f"/api/approvals/{approval_id}/decision",
            sup_hdrs,
            json.dumps({"decision": "approve"}).encode(),
        )
        self.assertEqual(st, 200)
        self.assertEqual(dec["ticket"]["status"], "APPROVED_AND_REFUNDED")

        st, ev = dispatch_api_request("POST", "/api/eval/run", sup_hdrs)
        self.assertEqual(st, 200)
        self.assertEqual(ev["report"]["summary"]["taskSuccessRate"], 100.0)

        st, mon = dispatch_api_request("GET", "/api/monitoring", sup_hdrs)
        self.assertEqual(st, 200)
        self.assertEqual(mon["metrics"]["latestTaskSuccessRate"], 100.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
