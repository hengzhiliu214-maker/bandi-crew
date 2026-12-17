import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const testsDirectory = join(repositoryRoot, "tests");
const testFiles = readdirSync(testsDirectory, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
  .map((entry) => relative(repositoryRoot, join(testsDirectory, entry.name)))
  .sort();

if (testFiles.length === 0) {
  throw new Error("No test files found in tests/*.test.ts");
}

const baselineAware = process.argv.includes("--baseline-aware");

if (!baselineAware) {
  const result = spawnSync(process.execPath, ["--test", "--import", "tsx", ...testFiles], {
    cwd: repositoryRoot,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else {
  // Baseline-aware gate for CI/Release: known failures registered in
  // scripts/test-baseline.json are reported but do not fail the gate;
  // any failure outside the baseline fails it. `npm run test` stays strict.
  const baseline = JSON.parse(
    readFileSync(join(repositoryRoot, "scripts", "test-baseline.json"), "utf8"),
  );
  const known = new Set(baseline.knownFailures ?? []);

  const result = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", "--import", "tsx", ...testFiles],
    { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");

  const failures = [];
  for (const line of (result.stdout ?? "").split("\n")) {
    const match = line.match(/^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/);
    if (match) failures.push(match[1].trim());
  }
  const uniqueFailures = [...new Set(failures)];

  const failSummary = (result.stdout ?? "").match(/^# fail (\d+)$/m);
  const incomplete =
    result.signal != null ||
    (result.status !== 0 && result.status !== 1) ||
    !failSummary ||
    Number(failSummary[1]) !== failures.length;
  if (incomplete) {
    console.error("Baseline gate: test run incomplete or TAP summary mismatch; failing gate.");
    process.exitCode = 1;
  } else {
    const unexpected = uniqueFailures.filter((name) => !known.has(name));
    const stillKnown = uniqueFailures.filter((name) => known.has(name));
    const fixed = [...known].filter((name) => !uniqueFailures.includes(name));
    if (stillKnown.length > 0) {
      console.log(`Baseline gate: ${stillKnown.length} known failure(s) waived:`);
      for (const name of stillKnown) console.log(`  - ${name}`);
    }
    if (fixed.length > 0) {
      console.log("Baseline gate: these registered failures now pass; remove them from scripts/test-baseline.json:");
      for (const name of fixed) console.log(`  - ${name}`);
    }
    if (unexpected.length > 0) {
      console.error(`Baseline gate: ${unexpected.length} NEW failure(s) not in baseline:`);
      for (const name of unexpected) console.error(`  - ${name}`);
      process.exitCode = 1;
    } else {
      console.log("Baseline gate: no new failures.");
      process.exitCode = 0;
    }
  }
}
