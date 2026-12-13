/**
 * Return-Policy RAG Tool
 * Loads data/return_policy.md, splits it into structured policy sections/clauses,
 * builds a TF-IDF + BM25 hybrid index, and retrieves top-k grounded policy chunks
 * with citations and relevance scores.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = path.resolve(__dirname, '../../data/return_policy.md');

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'for', 'from',
  'how', 'i', 'if', 'in', 'is', 'it', 'may', 'my', 'of', 'on', 'or', 'that',
  'the', 'this', 'to', 'what', 'when', 'where', 'which', 'with', 'within', 'you', 'your'
]);

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(tok => tok.length > 1 && !STOP_WORDS.has(tok));
}

function parsePolicySections(markdown) {
  const lines = markdown.split(/\r?\n/);
  const chunks = [];
  let currentSection = 'General Policy';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('## ')) {
      currentSection = line.replace(/^##\s+/, '').trim();
      continue;
    }
    if (line.startsWith('# ')) continue;

    // Extract clause id like "2.1" if present
    const clauseMatch = line.match(/^(\d+\.\d+)\s+(.+)$/);
    const clauseId = clauseMatch ? clauseMatch[1] : `S${chunks.length + 1}`;
    const body = clauseMatch ? clauseMatch[2] : line;

    chunks.push({
      id: `Policy §${clauseId}`,
      section: currentSection,
      text: body,
      tokens: tokenize(`${currentSection} ${body}`)
    });
  }
  return chunks;
}

class ReturnPolicyRetriever {
  constructor(policyPath = POLICY_PATH) {
    const markdown = fs.readFileSync(policyPath, 'utf8');
    this.chunks = parsePolicySections(markdown);
    this.avgDocLen =
      this.chunks.reduce((sum, c) => sum + c.tokens.length, 0) / Math.max(1, this.chunks.length);

    this.docFreq = new Map();
    for (const chunk of this.chunks) {
      const unique = new Set(chunk.tokens);
      for (const tok of unique) {
        this.docFreq.set(tok, (this.docFreq.get(tok) || 0) + 1);
      }
    }
  }

  retrieve(query, topK = 3) {
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0) {
      return this.chunks.slice(0, topK).map(c => ({
        id: c.id,
        section: c.section,
        text: c.text,
        score: 0.1
      }));
    }

    const N = this.chunks.length;
    const k1 = 1.5;
    const b = 0.75;

    const scored = this.chunks.map(chunk => {
      const tfMap = new Map();
      for (const tok of chunk.tokens) {
        tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
      }

      let score = 0;
      for (const qTok of queryTokens) {
        const tf = tfMap.get(qTok) || 0;
        if (tf === 0) continue;
        const df = this.docFreq.get(qTok) || 0;
        const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
        const norm = tf + k1 * (1 - b + b * (chunk.tokens.length / Math.max(1, this.avgDocLen)));
        score += idf * ((tf * (k1 + 1)) / norm);
      }

      // Bonus for direct domain keyword alignment
      const lowerText = `${chunk.section} ${chunk.text}`.toLowerCase();
      for (const qTok of queryTokens) {
        if (lowerText.includes(qTok)) score += 0.15;
      }

      return {
        id: chunk.id,
        section: chunk.section,
        text: chunk.text,
        score: Number(score.toFixed(3))
      };
    });

    return scored
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

export const policyRetriever = new ReturnPolicyRetriever();

export function returnPolicyRagTool(_ctx, { query, topK = 3 }) {
  const results = policyRetriever.retrieve(query, topK);
  return {
    tool: 'return_policy_rag',
    status: 'ok',
    query,
    chunks: results
  };
}

export { ReturnPolicyRetriever };
