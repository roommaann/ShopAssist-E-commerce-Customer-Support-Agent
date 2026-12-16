/**
 * Server-Side Authentication & Role-Based Session Service
 *
 * Enforces real identity verification before accessing customer-scoped tools
 * or approving HITL refunds (supervisor role).
 */

import crypto from 'node:crypto';

const SALT = 'shopassist-g11-auth-salt';

function hashPassword(password) {
  return crypto.scryptSync(password, SALT, 32).toString('hex');
}

function verifyPassword(password, expectedHex) {
  const actual = Buffer.from(hashPassword(password), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

const ACCOUNTS = [
  {
    userId: 'usr_101',
    email: 'c1@example.com',
    passwordHash: hashPassword('demo123'),
    demoPasswordHint: 'demo123',
    name: 'c1',
    role: 'customer',
    customerId: 'cust_101',
    tier: 'Gold'
  },
  {
    userId: 'usr_102',
    email: 'c2@example.com',
    passwordHash: hashPassword('demo123'),
    demoPasswordHint: 'demo123',
    name: 'c2',
    role: 'customer',
    customerId: 'cust_102',
    tier: 'Standard'
  },
  {
    userId: 'usr_103',
    email: 'c3@example.com',
    passwordHash: hashPassword('demo123'),
    demoPasswordHint: 'demo123',
    name: 'c3',
    role: 'customer',
    customerId: 'cust_103',
    tier: 'Platinum'
  },
  {
    userId: 'usr_sup',
    email: 'supervisor@shopassist.local',
    passwordHash: hashPassword('admin123'),
    demoPasswordHint: 'admin123',
    name: 'Support Supervisor',
    role: 'supervisor',
    customerId: null,
    tier: 'Staff'
  }
];

function sanitizeAccount(acc) {
  return {
    userId: acc.userId,
    email: acc.email,
    name: acc.name,
    role: acc.role,
    customerId: acc.customerId,
    tier: acc.tier
  };
}

class AuthService {
  constructor() {
    this.sessions = new Map();
  }

  listDemoAccounts() {
    return ACCOUNTS.map(acc => ({
      ...sanitizeAccount(acc),
      demoPassword: acc.demoPasswordHint
    }));
  }

  login(email, password) {
    const normEmail = String(email || '').trim().toLowerCase();
    const account = ACCOUNTS.find(a => a.email.toLowerCase() === normEmail);
    if (!account || !verifyPassword(String(password || ''), account.passwordHash)) {
      return null;
    }

    const token = crypto.randomBytes(32).toString('hex');
    const session = {
      token,
      ...sanitizeAccount(account),
      createdAt: new Date().toISOString()
    };
    this.sessions.set(token, session);
    return session;
  }

  getSessionByToken(token) {
    if (!token) return null;
    return this.sessions.get(token) || null;
  }

  getSessionFromRequest(req) {
    const header = req.headers?.authorization || '';
    const match = String(header).match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    return this.getSessionByToken(match[1].trim());
  }

  logout(token) {
    if (token) {
      this.sessions.delete(token);
    }
  }

  clearAllSessions() {
    this.sessions.clear();
  }
}

export const authService = new AuthService();
export { AuthService };
