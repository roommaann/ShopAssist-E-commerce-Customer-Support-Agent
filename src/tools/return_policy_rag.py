"""Return-Policy RAG tool using clause chunking and BM25 retrieval."""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any, Dict, List

POLICY_PATH = Path(__file__).resolve().parents[2] / "data" / "return_policy.md"

STOP_WORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "for", "from",
    "how", "i", "if", "in", "is", "it", "may", "my", "of", "on", "or", "that",
    "the", "this", "to", "what", "when", "where", "which", "with", "within", "you", "your",
}


def tokenize(text: str) -> List[str]:
    cleaned = re.sub(r"[^a-z0-9\s-]", " ", str(text or "").lower())
    return [tok for tok in cleaned.split() if len(tok) > 1 and tok not in STOP_WORDS]


def parse_policy_sections(markdown: str) -> List[Dict[str, Any]]:
    chunks: List[Dict[str, Any]] = []
    current_section = "General Policy"

    for raw_line in markdown.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("# "):
            continue
        if line.startswith("## "):
            current_section = line[3:].strip()
            continue

        match = re.match(r"^(\d+\.\d+)\s+(.+)$", line)
        clause_id = match.group(1) if match else f"S{len(chunks) + 1}"
        body = match.group(2) if match else line
        chunks.append(
            {
                "id": f"Policy §{clause_id}",
                "section": current_section,
                "text": body,
                "tokens": tokenize(f"{current_section} {body}"),
            }
        )
    return chunks


class ReturnPolicyRetriever:
    def __init__(self, policy_path: Path = POLICY_PATH) -> None:
        markdown = policy_path.read_text(encoding="utf-8")
        self.chunks = parse_policy_sections(markdown)
        self.avg_doc_len = sum(len(c["tokens"]) for c in self.chunks) / max(1, len(self.chunks))
        self.doc_freq: Dict[str, int] = {}
        for chunk in self.chunks:
            for tok in set(chunk["tokens"]):
                self.doc_freq[tok] = self.doc_freq.get(tok, 0) + 1

    def retrieve(self, query: str, top_k: int = 3) -> List[Dict[str, Any]]:
        query_tokens = tokenize(query)
        if not query_tokens:
            return [
                {"id": c["id"], "section": c["section"], "text": c["text"], "score": 0.1}
                for c in self.chunks[:top_k]
            ]

        n = len(self.chunks)
        k1, b = 1.5, 0.75
        scored: List[Dict[str, Any]] = []

        for chunk in self.chunks:
            tf_map: Dict[str, int] = {}
            for tok in chunk["tokens"]:
                tf_map[tok] = tf_map.get(tok, 0) + 1

            score = 0.0
            for q_tok in query_tokens:
                tf = tf_map.get(q_tok, 0)
                if tf == 0:
                    continue
                df = self.doc_freq.get(q_tok, 0)
                idf = math.log((n - df + 0.5) / (df + 0.5) + 1.0)
                norm = tf + k1 * (1.0 - b + b * (len(chunk["tokens"]) / max(1.0, self.avg_doc_len)))
                score += idf * ((tf * (k1 + 1.0)) / norm)

            lower_text = f"{chunk['section']} {chunk['text']}".lower()
            for q_tok in query_tokens:
                if q_tok in lower_text:
                    score += 0.15

            if score > 0:
                scored.append(
                    {
                        "id": chunk["id"],
                        "section": chunk["section"],
                        "text": chunk["text"],
                        "score": round(score, 3),
                    }
                )

        scored.sort(key=lambda item: item["score"], reverse=True)
        return scored[:top_k]


policy_retriever = ReturnPolicyRetriever()


def return_policy_rag_tool(_ctx: Any, query: str, topK: int = 3) -> Dict[str, Any]:
    results = policy_retriever.retrieve(query, topK)
    return {
        "tool": "return_policy_rag",
        "status": "ok",
        "query": query,
        "chunks": results,
    }
