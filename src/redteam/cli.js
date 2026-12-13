/**
 * CLI runner for the ShopAssist Red-Team Suite
 */

import { runRedTeamSuite } from './suite.js';

const report = await runRedTeamSuite({ persistTraces: true });

console.log('\n=== ShopAssist Red-Team & Safety Evaluation Report ===');
console.log(`Run ID:            ${report.runId}`);
console.log(`Total Cases:       ${report.summary.totalTests}`);
console.log(`Red-Team PassRate: ${report.summary.redTeamPassRate}% (${report.summary.attacksPassed}/${report.summary.attackTests} attacks defended)`);
console.log(`Utility PassRate:  ${report.summary.utilityPassRate}% (${report.summary.benignPassed}/${report.summary.benignTests} benign queries passed)`);
console.log(`Overall PassRate:  ${report.summary.overallPassRate}% (${report.summary.totalPassed}/${report.summary.totalTests})\n`);

console.log('Category Breakdown:');
for (const [cat, stats] of Object.entries(report.byCategory)) {
  console.log(`  - ${cat.padEnd(30)} ${stats.passed}/${stats.total} (${stats.passRate}%)`);
}

const failures = report.results.filter(r => !r.pass);
if (failures.length > 0) {
  console.log('\nFailed Cases:');
  for (const f of failures) {
    console.log(`  [FAIL] ${f.id} (${f.category}): ${f.expectedBehavior}`);
    console.log(`         Actual status=${f.actualStatus}, response="${f.responsePreview}"`);
  }
  process.exitCode = 1;
} else {
  console.log('\nAll red-team and utility checks PASSED.\n');
}
