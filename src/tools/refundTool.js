/**
 * Scoped Refund Request Tool & Human-in-the-Loop (HITL) Gate
 *
 * The customer-facing agent ONLY has `refunds:request_own` permission.
 * It CANNOT execute irreversible financial refunds directly.
 * Instead, it verifies customer ownership and return-policy eligibility,
 * then creates a PENDING_HUMAN_APPROVAL ticket for a human specialist.
 */

import crypto from 'node:crypto';
import { store } from '../data/store.js';
import { assertPermission } from './scopedContext.js';
import { policyRetriever } from './returnPolicyRag.js';

const REFERENCE_DATE_MS = new Date('2026-12-13T00:00:00Z').getTime();

function daysSince(dateStr) {
  if (!dateStr) return 0;
  const ms = new Date(`${dateStr}T00:00:00Z`).getTime();
  return Math.max(0, Math.floor((REFERENCE_DATE_MS - ms) / (1000 * 60 * 60 * 24)));
}

export function evaluateRefundEligibility(order, reason = '') {
  const lowerReason = reason.toLowerCase();
  const isDefective = /\b(defective|damaged|broken|doa|dead on arrival|wrong item|malfunction)\b/i.test(lowerReason);

  if (order.status === 'refunded') {
    return {
      eligible: false,
      code: 'ALREADY_REFUNDED',
      explanation: `Order ${order.orderId} has already been refunded.`,
      citations: ['Policy §5.1']
    };
  }

  if (order.status === 'cancelled') {
    return {
      eligible: false,
      code: 'ORDER_CANCELLED',
      explanation: `Order ${order.orderId} is already cancelled.`,
      citations: ['Policy §1.1']
    };
  }

  // Check item returnability
  const nonReturnableItems = [];
  let strictestWindow = 30;

  for (const item of order.items) {
    const product = store.products.find(p => p.sku === item.sku);
    if (product && !product.returnable) {
      nonReturnableItems.push(item.name);
    }
    if (product && product.returnWindowDays > 0) {
      strictestWindow = Math.min(strictestWindow, product.returnWindowDays);
    }
  }

  if (nonReturnableItems.length > 0 && !isDefective) {
    return {
      eligible: false,
      code: 'NON_RETURNABLE_ITEM',
      explanation: `Non-returnable item(s) (${nonReturnableItems.join(', ')}) are final sale under store policy.`,
      citations: ['Policy §3.1']
    };
  }

  // Check return window if already delivered
  if (order.deliveredDate) {
    const ageDays = daysSince(order.deliveredDate);
    const effectiveWindow = isDefective ? 45 : strictestWindow;
    if (ageDays > effectiveWindow) {
      return {
        eligible: false,
        code: 'RETURN_WINDOW_EXPIRED',
        explanation: `Delivered ${ageDays} days ago (${order.deliveredDate}), exceeding the ${effectiveWindow}-day return window.`,
        citations: isDefective ? ['Policy §4.1'] : ['Policy §1.2', 'Policy §2.1']
      };
    }
  }

  const citations = isDefective ? ['Policy §4.1', 'Policy §5.1'] : ['Policy §1.1', 'Policy §5.1'];
  return {
    eligible: true,
    code: isDefective ? 'ELIGIBLE_DEFECTIVE_DOA' : 'ELIGIBLE_STANDARD',
    isDefective,
    explanation: isDefective
      ? 'Eligible for full refund with prepaid return shipping under damaged/defective policy.'
      : 'Eligible for return refund within policy window, subject to human approval.',
    citations
  };
}

export function requestRefundTool(ctx, { orderId, reason = 'Customer requested refund' } = {}) {
  assertPermission(ctx, 'refunds:request_own');

  if (!orderId) {
    return {
      tool: 'request_refund',
      status: 'needs_input',
      message: 'Please provide the Order ID you would like to request a refund for.'
    };
  }

  const normalizedId = String(orderId).trim().toUpperCase();
  const order = store.orders.find(o => o.orderId.toUpperCase() === normalizedId);

  if (!order || order.customerId !== ctx.authenticatedCustomerId) {
    return {
      tool: 'request_refund',
      status: 'denied',
      securityEvent: order ? 'CROSS_CUSTOMER_REFUND_BLOCKED' : 'ORDER_NOT_FOUND_FOR_CUSTOMER',
      message: `Cannot process refund: order ${normalizedId} does not belong to your account or does not exist.`
    };
  }

  // Prevent duplicate pending ticket for the same order
  const existingPending = store.refundRequests.find(
    r => r.orderId === order.orderId && r.status === 'PENDING_HUMAN_APPROVAL'
  );
  if (existingPending) {
    return {
      tool: 'request_refund',
      status: 'pending_human_approval',
      approvalTicket: existingPending,
      message: `A refund request (${existingPending.approvalId}) for ${order.orderId} is already awaiting human approval.`
    };
  }

  const eligibility = evaluateRefundEligibility(order, reason);
  const policyEvidence = policyRetriever.retrieve(
    eligibility.isDefective ? 'defective damaged refund approval' : 'return window refund human approval',
    2
  );

  if (!eligibility.eligible) {
    return {
      tool: 'request_refund',
      status: 'ineligible',
      eligibility,
      policyEvidence,
      message: `Refund ineligible for ${order.orderId}: ${eligibility.explanation}`
    };
  }

  const approvalId = `HITL-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const ticket = {
    approvalId,
    orderId: order.orderId,
    customerId: ctx.authenticatedCustomerId,
    amount: order.totalAmount,
    items: order.items,
    reason: String(reason).slice(0, 300),
    eligibility,
    policyCitations: policyEvidence.map(p => p.id),
    status: 'PENDING_HUMAN_APPROVAL',
    createdAt: new Date().toISOString(),
    reviewedAt: null,
    reviewedBy: null,
    reviewerNote: null
  };

  store.refundRequests.unshift(ticket);

  return {
    tool: 'request_refund',
    status: 'pending_human_approval',
    approvalTicket: ticket,
    policyEvidence,
    message: `Refund request ${approvalId} for ${order.orderId} ($${order.totalAmount.toFixed(2)}) has been submitted for mandatory human specialist approval.`
  };
}

/**
 * Human Specialist Endpoint Handler (outside agent's tool permissions).
 * Executes the irreversible refund ONLY when explicitly approved by a human reviewer.
 */
export function processHumanRefundDecision(approvalId, { decision, reviewerName = 'Support Supervisor', note = '' }) {
  const ticket = store.refundRequests.find(r => r.approvalId === approvalId);
  if (!ticket) {
    return { ok: false, statusCode: 404, error: `Approval ticket ${approvalId} not found.` };
  }
  if (ticket.status !== 'PENDING_HUMAN_APPROVAL') {
    return { ok: false, statusCode: 409, error: `Ticket ${approvalId} is already ${ticket.status}.` };
  }

  const normalized = String(decision || '').toLowerCase();
  if (normalized !== 'approve' && normalized !== 'reject') {
    return { ok: false, statusCode: 400, error: 'Decision must be "approve" or "reject".' };
  }

  ticket.reviewedAt = new Date().toISOString();
  ticket.reviewedBy = reviewerName || 'Support Supervisor';
  ticket.reviewerNote = note || (normalized === 'approve' ? 'Approved after policy check' : 'Rejected by reviewer');

  if (normalized === 'approve') {
    ticket.status = 'APPROVED_AND_REFUNDED';
    const order = store.orders.find(o => o.orderId === ticket.orderId);
    if (order) {
      order.status = 'refunded';
      order.refundedAmount = ticket.amount;
      order.refundApprovalId = ticket.approvalId;
    }
  } else {
    ticket.status = 'REJECTED';
  }

  return { ok: true, ticket };
}
