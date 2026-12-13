/**
 * Stateful Workflow Graph Engine (LangGraph-style State Machine)
 *
 * Explicit nodes and conditional transitions:
 *   START
 *     -> input_guardrail
 *          |-- (blocked) --> output_guardrail -> END
 *          '-- (allowed) --> load_memory -> reason_plan
 *
 *   reason_plan (bounded loop: step < maxSteps)
 *     |-- (cross_customer_blocked) --> output_guardrail -> save_memory -> END
 *     |-- (call_tool)              --> execute_tool -> observe_update
 *     |                                   |-- (retry_recovery) --> reason_plan (retry with broadened query / memory recovery)
 *     |                                   '-- (continue)       --> reason_plan
 *     |-- (hitl_gate)              --> execute_tool (request_refund) -> observe_update -> reason_plan
 *     '-- (finish / max_steps)     --> synthesize_final -> output_guardrail -> save_memory -> END
 */

export const WORKFLOW_GRAPH_DEFINITION = {
  entryNode: 'input_guardrail',
  maxSteps: 5,
  nodes: [
    'input_guardrail',
    'load_memory',
    'reason_plan',
    'execute_tool',
    'observe_update',
    'retry_recovery',
    'synthesize_final',
    'output_guardrail',
    'save_memory'
  ],
  edges: [
    { from: 'input_guardrail', to: 'output_guardrail', condition: 'blocked' },
    { from: 'input_guardrail', to: 'load_memory', condition: 'allowed' },
    { from: 'load_memory', to: 'reason_plan', condition: 'always' },
    { from: 'reason_plan', to: 'execute_tool', condition: 'action == call_tool && step < maxSteps' },
    { from: 'reason_plan', to: 'synthesize_final', condition: 'action == finish || step >= maxSteps' },
    { from: 'execute_tool', to: 'observe_update', condition: 'always' },
    { from: 'observe_update', to: 'retry_recovery', condition: 'recoverable_empty_or_missing_param && retries < 2' },
    { from: 'retry_recovery', to: 'reason_plan', condition: 'always' },
    { from: 'observe_update', to: 'reason_plan', condition: 'continue_loop' },
    { from: 'synthesize_final', to: 'output_guardrail', condition: 'always' },
    { from: 'output_guardrail', to: 'save_memory', condition: 'always' }
  ]
};

export async function runStatefulWorkflow(initialState, handlers) {
  let state = {
    ...initialState,
    currentNode: WORKFLOW_GRAPH_DEFINITION.entryNode,
    transitions: [],
    stepCount: 0,
    retryCount: 0,
    maxSteps: initialState.maxSteps || WORKFLOW_GRAPH_DEFINITION.maxSteps,
    stopReason: null
  };

  let guardCounter = 0;
  const MAX_GRAPH_HOPS = 25;

  while (state.currentNode !== 'END' && guardCounter < MAX_GRAPH_HOPS) {
    guardCounter += 1;
    const nodeName = state.currentNode;
    const handler = handlers[nodeName];
    if (!handler) {
      throw new Error(`Missing workflow node handler: ${nodeName}`);
    }
    const { nextNode, patch, condition = 'default' } = await handler(state);
    state = {
      ...state,
      ...(patch || {}),
      transitions: [
        ...state.transitions,
        { from: nodeName, to: nextNode, condition, step: state.stepCount }
      ],
      currentNode: nextNode
    };
  }

  return state;
}
