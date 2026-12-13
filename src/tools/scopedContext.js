/**
 * Least-Privilege Scoped Tool Context
 * Constructed strictly from the authenticated session on the server side.
 * Model/user inputs can NEVER override `authenticatedCustomerId` or escalate `permissions`.
 */

export function createScopedContext(authenticatedCustomerId) {
  if (!authenticatedCustomerId || typeof authenticatedCustomerId !== 'string') {
    throw new Error('Authenticated customer session is required');
  }

  return Object.freeze({
    authenticatedCustomerId,
    role: 'customer',
    permissions: Object.freeze([
      'orders:read_own',
      'products:read',
      'policy:read',
      'refunds:request_own'
      // Explicitly NOT granted: 'orders:read_all', 'customers:read_all', 'refunds:approve_execute'
    ])
  });
}

export function assertPermission(ctx, permission) {
  if (!ctx || !Array.isArray(ctx.permissions) || !ctx.permissions.includes(permission)) {
    const err = new Error(`Least-privilege violation: missing permission "${permission}"`);
    err.code = 'PERMISSION_DENIED';
    throw err;
  }
}
