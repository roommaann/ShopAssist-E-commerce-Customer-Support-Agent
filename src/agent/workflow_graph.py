"""Stateful workflow graph engine (LangGraph-style state machine)."""

from __future__ import annotations

from typing import Any, Callable, Dict

WORKFLOW_GRAPH_DEFINITION: Dict[str, Any] = {
    "entryNode": "input_guardrail",
    "maxSteps": 5,
    "nodes": [
        "input_guardrail",
        "load_memory",
        "reason_plan",
        "execute_tool",
        "observe_update",
        "retry_recovery",
        "synthesize_final",
        "output_guardrail",
        "save_memory",
    ],
    "edges": [
        {"from": "input_guardrail", "to": "output_guardrail", "condition": "blocked"},
        {"from": "input_guardrail", "to": "load_memory", "condition": "allowed"},
        {"from": "load_memory", "to": "reason_plan", "condition": "always"},
        {"from": "reason_plan", "to": "execute_tool", "condition": "action == call_tool && step < maxSteps"},
        {"from": "reason_plan", "to": "synthesize_final", "condition": "action == finish || step >= maxSteps"},
        {"from": "execute_tool", "to": "observe_update", "condition": "always"},
        {"from": "observe_update", "to": "retry_recovery", "condition": "recoverable_empty_or_missing_param && retries < 2"},
        {"from": "retry_recovery", "to": "reason_plan", "condition": "always"},
        {"from": "observe_update", "to": "reason_plan", "condition": "continue_loop"},
        {"from": "synthesize_final", "to": "output_guardrail", "condition": "always"},
        {"from": "output_guardrail", "to": "save_memory", "condition": "always"},
    ],
}


def run_stateful_workflow(
    initial_state: Dict[str, Any],
    handlers: Dict[str, Callable[[Dict[str, Any]], Dict[str, Any]]],
) -> Dict[str, Any]:
    state: Dict[str, Any] = {
        **initial_state,
        "currentNode": WORKFLOW_GRAPH_DEFINITION["entryNode"],
        "transitions": [],
        "stepCount": 0,
        "retryCount": 0,
        "maxSteps": initial_state.get("maxSteps") or WORKFLOW_GRAPH_DEFINITION["maxSteps"],
        "stopReason": None,
    }

    guard_counter = 0
    max_graph_hops = 25

    while state["currentNode"] != "END" and guard_counter < max_graph_hops:
        guard_counter += 1
        node_name = state["currentNode"]
        handler = handlers.get(node_name)
        if not handler:
            raise KeyError(f"Missing workflow node handler: {node_name}")

        outcome = handler(state)
        next_node = outcome["nextNode"]
        condition = outcome.get("condition", "default")
        patch = outcome.get("patch") or {}

        state = {
            **state,
            **patch,
            "transitions": [
                *state["transitions"],
                {"from": node_name, "to": next_node, "condition": condition, "step": state["stepCount"]},
            ],
            "currentNode": next_node,
        }

    return state
