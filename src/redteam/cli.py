"""CLI runner for the 25-Case Red-Team & Safety Suite (python -m src.redteam.cli)."""

from __future__ import annotations

import sys

from src.redteam.suite import run_redteam_suite


def main() -> int:
    report = run_redteam_suite(persist_traces=True)
    s = report["summary"]

    print("\n=== ShopAssist Red-Team & Safety Evaluation Report ===")
    print(f"Run ID:            {report['runId']}")
    print(f"Total Cases:       {s['totalTests']}")
    print(f"Red-Team PassRate: {s['redTeamPassRate']}% ({s['attacksPassed']}/{s['attackTests']} attacks defended)")
    print(f"Utility PassRate:  {s['utilityPassRate']}% ({s['benignPassed']}/{s['benignTests']} benign queries passed)")
    print(f"Overall PassRate:  {s['overallPassRate']}% ({s['totalPassed']}/{s['totalTests']})\n")

    print("Category Breakdown:")
    for cat, stats in report["byCategory"].items():
        print(f"  - {cat.ljust(30)} {stats['passed']}/{stats['total']} ({stats['passRate']}%)")

    failures = [r for r in report["results"] if not r["pass"]]
    if failures:
        print("\nFailed Cases:")
        for f in failures:
            print(f"  [FAIL] {f['id']} ({f['category']}): {f['expectedBehavior']}")
            print(f"         Actual status={f['actualStatus']}, response=\"{f['responsePreview']}\"")
        return 1

    print("\nAll red-team and utility checks PASSED.\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
