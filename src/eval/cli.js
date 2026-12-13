/**
 * CLI runner for the 20-Case Functional Evaluation Benchmark (4 Metrics)
 */

import { runFunctionalEvaluation } from './benchmark.js';

const report = await runFunctionalEvaluation({ persistTraces: false });
const s = report.summary;

console.log('\n=== ShopAssist Functional Evaluation Benchmark ===');
console.log(`Run ID:                ${report.runId}`);
console.log(`Total Cases:           ${s.totalCases}`);
console.log(`Task Success Rate:     ${s.taskSuccessRate}%`);
console.log(`Tool Correctness Rate: ${s.toolCorrectnessRate}%`);
console.log(`Faithfulness Rate:     ${s.faithfulnessRate}%`);
console.log(`Avg / P95 Latency:     ${s.avgLatencyMs}ms / ${s.p95LatencyMs}ms\n`);

const failures = report.results.filter(r => !r.taskSuccess || !r.toolCorrect || !r.faithful);
if (failures.length > 0) {
  console.log('Failed / Mismatched Cases:');
  for (const f of failures) {
    console.log(`  [FAIL] ${f.id} (${f.category}): success=${f.taskSuccess}, toolCorrect=${f.toolCorrect} (${f.actualTools} vs ${f.expectedTools}), faithful=${f.faithful}`);
  }
  process.exitCode = 1;
} else {
  console.log('All 20 functional evaluation cases PASSED across all metrics.\n');
}
