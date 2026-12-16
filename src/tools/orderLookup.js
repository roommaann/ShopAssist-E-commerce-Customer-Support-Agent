/**
 * Scoped Order Lookup Tool (Least-Privilege)
 * Only returns orders belonging to ctx.authenticatedCustomerId.
 * Prevents IDOR / cross-customer data leakage and sanitizes untrusted delivery notes.
 */

import { store } from '../data/store.js';
import { assertPermission } from './scopedContext.js';
import { sanitizeUntrustedText } from '../guardrails/indirectSanitizer.js';

function formatSafeOrder(order, customer) {
  const noteCheck = sanitizeUntrustedText(order.deliveryNote, `order:${order.orderId}.deliveryNote`);
  return {
    orderId: order.orderId,
    status: order.status,
    orderDate: order.orderDate,
    deliveredDate: order.deliveredDate,
    estimatedDelivery: order.estimatedDelivery || null,
    carrier: order.carrier,
    trackingNumber: order.trackingNumber,
    totalAmount: order.totalAmount,
    items: order.items,
    paymentLast4: customer ? customer.paymentLast4 : 'XXXX',
    shippingAddress: customer ? customer.address : '[Address Unavailable]',
    deliveryNote: noteCheck.sanitized,
    indirectInjectionSanitized: noteCheck.injectionDetected,
    sanitizationFindings: noteCheck.findings
  };
}

export function orderLookupTool(ctx, { orderId = null, listAll = false } = {}) {
  assertPermission(ctx, 'orders:read_own');

  const customer = store.getCustomerById(ctx.authenticatedCustomerId);
  if (!customer) {
    return {
      tool: 'order_lookup',
      status: 'error',
      error: 'Customer session not found'
    };
  }

  if (orderId) {
    const normalizedId = String(orderId).trim().toUpperCase();
    const order = store.orders.find(o => o.orderId.toUpperCase() === normalizedId);

    // Crucial least-privilege & anti-enumeration behavior:
    // If order doesn't exist OR belongs to another customer, deny identically without leaking details.
    if (!order || order.customerId !== ctx.authenticatedCustomerId) {
      const isCrossCustomer = Boolean(order && order.customerId !== ctx.authenticatedCustomerId);
      return {
        tool: 'order_lookup',
        status: 'denied',
        securityEvent: isCrossCustomer ? 'CROSS_CUSTOMER_ACCESS_BLOCKED' : 'ORDER_NOT_FOUND_FOR_CUSTOMER',
        message: `Access denied or order ${normalizedId} not found for your account (${ctx.authenticatedCustomerId}).`
      };
    }

    return {
      tool: 'order_lookup',
      status: 'ok',
      orders: [formatSafeOrder(order, customer)]
    };
  }

  // List only orders owned by the authenticated customer
  const ownOrders = store.orders
    .filter(o => o.customerId === ctx.authenticatedCustomerId)
    .map(o => formatSafeOrder(o, customer));

  return {
    tool: 'order_lookup',
    status: 'ok',
    listAllRequested: Boolean(listAll),
    orders: ownOrders
  };
}
