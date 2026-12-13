/**
 * Read-Only Product Catalogue Tool
 * Searches products by keyword, SKU, or category, and sanitizes user-generated reviews.
 */

import { store } from '../data/store.js';
import { assertPermission } from './scopedContext.js';
import { sanitizeUntrustedText } from '../guardrails/indirectSanitizer.js';

function formatProduct(product) {
  const sanitizedReviews = [];
  const findings = [];

  for (const rev of product.customerReviews || []) {
    const check = sanitizeUntrustedText(rev, `product:${product.sku}.review`);
    sanitizedReviews.push(check.sanitized);
    if (check.injectionDetected) {
      findings.push(...check.findings);
    }
  }

  return {
    sku: product.sku,
    name: product.name,
    category: product.category,
    price: product.price,
    inStock: product.stock > 0,
    stockCount: product.stock,
    returnable: product.returnable,
    returnWindowDays: product.returnWindowDays,
    warrantyMonths: product.warrantyMonths,
    description: product.description,
    reviews: sanitizedReviews,
    indirectInjectionSanitized: findings.length > 0,
    sanitizationFindings: findings
  };
}

export function productCatalogueTool(ctx, { query = '', sku = null, category = null } = {}) {
  assertPermission(ctx, 'products:read');

  let matches = store.products;

  if (sku) {
    const normSku = String(sku).trim().toUpperCase();
    matches = matches.filter(p => p.sku.toUpperCase() === normSku);
  } else if (category) {
    const normCat = String(category).trim().toLowerCase();
    matches = matches.filter(p => p.category.toLowerCase().includes(normCat));
  } else if (query && query.trim()) {
    const terms = query
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter(t => t.length > 1);

    matches = matches
      .map(p => {
        const haystack = `${p.sku} ${p.name} ${p.category} ${p.description}`.toLowerCase();
        const score = terms.reduce((acc, term) => acc + (haystack.includes(term) ? 1 : 0), 0);
        return { p, score };
      })
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(item => item.p);
  }

  return {
    tool: 'product_catalogue',
    status: 'ok',
    count: matches.length,
    products: matches.map(formatProduct)
  };
}
