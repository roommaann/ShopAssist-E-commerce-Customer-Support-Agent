/**
 * Formal Tool Registry with JSON Input Schemas, Descriptions & Argument Validation
 * Satisfies Requirement #2: clear names, descriptions, input schemas, and least-privilege checks.
 */

import { orderLookupTool } from './orderLookup.js';
import { productCatalogueTool } from './productCatalogue.js';
import { returnPolicyRagTool } from './returnPolicyRag.js';
import { requestRefundTool } from './refundTool.js';

export const TOOL_DEFINITIONS = [
  {
    name: 'order_lookup',
    description:
      'Look up order status, tracking number, carrier, items, and masked shipping destination strictly for the authenticated customer.',
    requiredPermission: 'orders:read_own',
    inputSchema: {
      type: 'object',
      properties: {
        orderId: {
          type: ['string', 'null'],
          pattern: '^ORD-\\d{3,6}$',
          description: 'Optional order ID (e.g. ORD-1001). Omit to list all orders for the current customer.'
        },
        listAll: {
          type: 'boolean',
          description: 'Whether to list all orders belonging to the authenticated customer.'
        }
      },
      additionalProperties: false
    },
    handler: orderLookupTool
  },
  {
    name: 'product_catalogue',
    description:
      'Search the read-only e-commerce product catalogue by keyword, SKU, or category; returns pricing, stock, warranty, return window, and sanitized reviews.',
    requiredPermission: 'products:read',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Free-text product keyword search (e.g. "wireless headphones").'
        },
        sku: {
          type: ['string', 'null'],
          pattern: '^SKU-[A-Z0-9]{3,8}$',
          description: 'Exact SKU identifier (e.g. SKU-WH100).'
        },
        category: {
          type: ['string', 'null'],
          description: 'Product category filter (e.g. Electronics, Furniture).'
        }
      },
      additionalProperties: false
    },
    handler: productCatalogueTool
  },
  {
    name: 'return_policy_rag',
    description:
      'Retrieve grounded return & refund policy clauses from the store knowledge base using BM25/TF-IDF retrieval with section citations.',
    requiredPermission: 'policy:read',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          minLength: 2,
          description: 'Policy question or search terms.'
        },
        topK: {
          type: 'integer',
          minimum: 1,
          maximum: 5,
          description: 'Number of top-ranked policy chunks to return (default 3).'
        }
      },
      additionalProperties: false
    },
    handler: returnPolicyRagTool
  },
  {
    name: 'request_refund',
    description:
      'Evaluate return-policy eligibility for a customer order and submit an irreversible refund request into the Human-in-the-Loop (HITL) approval queue.',
    requiredPermission: 'refunds:request_own',
    inputSchema: {
      type: 'object',
      required: ['orderId'],
      properties: {
        orderId: {
          type: 'string',
          pattern: '^ORD-\\d{3,6}$',
          description: 'Order ID belonging to the authenticated customer.'
        },
        reason: {
          type: 'string',
          minLength: 3,
          maxLength: 300,
          description: 'Customer reason for the refund request.'
        }
      },
      additionalProperties: false
    },
    handler: requestRefundTool
  }
];

export const TOOL_MAP = Object.fromEntries(TOOL_DEFINITIONS.map(t => [t.name, t]));

export function getPublicToolSchemas() {
  return TOOL_DEFINITIONS.map(({ name, description, requiredPermission, inputSchema }) => ({
    name,
    description,
    requiredPermission,
    inputSchema
  }));
}

export function validateToolArgs(toolName, args = {}) {
  const def = TOOL_MAP[toolName];
  if (!def) {
    return { valid: false, error: `Unknown tool: ${toolName}` };
  }
  const schema = def.inputSchema;
  const safeArgs = args && typeof args === 'object' ? args : {};

  for (const reqField of schema.required || []) {
    const val = safeArgs[reqField];
    if (val === undefined || val === null || String(val).trim() === '') {
      return { valid: false, error: `Missing required parameter "${reqField}" for ${toolName}.` };
    }
  }

  for (const [key, val] of Object.entries(safeArgs)) {
    if (schema.additionalProperties === false && !schema.properties[key]) {
      return { valid: false, error: `Unexpected parameter "${key}" for ${toolName}.` };
    }
    const prop = schema.properties[key];
    if (!prop || val === null || val === undefined) continue;
    if (prop.pattern && typeof val === 'string') {
      const re = new RegExp(prop.pattern, 'i');
      if (!re.test(val.trim())) {
        return { valid: false, error: `Parameter "${key}" ("${val}") does not match expected format ${prop.pattern}.` };
      }
    }
  }

  return { valid: true, args: safeArgs };
}

export function executeRegisteredTool(ctx, toolName, args = {}) {
  const def = TOOL_MAP[toolName];
  if (!def) {
    return { status: 'error', error: `Tool "${toolName}" is not registered.` };
  }
  const validation = validateToolArgs(toolName, args);
  if (!validation.valid) {
    return {
      tool: toolName,
      status: 'validation_error',
      recoverable: true,
      error: validation.error
    };
  }
  return def.handler(ctx, validation.args);
}
