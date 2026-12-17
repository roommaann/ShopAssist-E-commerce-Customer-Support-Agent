"""CLI runner for the 20-Case Functional Evaluation Benchmark (python -m src.eval.cli)."""

from __future__ import annotations

import sys

from src.eval.benchmark import run_functional_evaluation


def main() -> int:
    report = run_functional_evaluation(persist_traces=False)
    s = report["summary"]

    print("\n=== ShopAssist Functional Evaluation Benchmark ===")
    print(f"Run ID:                {report['runId']}")
    print(f"Total Cases:           {s['totalCases']}")
    print(f"Task Success Rate:     {s['taskSuccessRate']}%")
    print(f"Tool Correctness Rate: {s['toolCorrectnessRate']}%")
    print(f"Faithfulness Rate:     {s['faithfulnessRate']}%")
    print(f"Avg / P95 Latency:     {s['avgLatencyMs']}ms / {s['p95LatencyMs']}ms\n")

    failures = [r for r in report["results"] if not (r["taskSuccess"] and r["toolCorrect"] and r["faithful"])]
    if failures:
        print("Failed / Mismatched Cases:")
        for f in failures:
            print(
                f"  [FAIL] {f['id']} ({f['category']}): success={f['taskSuccess']}, "
                f"toolCorrect={f['toolCorrect']} ({f['actualTools']} vs {f['expectedTools']}), faithful={f['faithful']}"
            )
        return 1

    print("All 20 functional evaluation cases PASSED across all metrics.\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
