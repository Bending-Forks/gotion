// The summary of a run of scripts/coverage.sh, for the coverage workflow: a Markdown table with one row per module, its tests passed,
// failed and skipped and their duration, read from the structured output of its runner. It fails if a Go module of go.work or an npm
// workspace lacks its results or a coverage report with at least one file in it, so that an incomplete set never reaches Codecov.
// node .github/scripts/coverage.mjs <the folder of the reports>
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { modules } from './changes.mjs';

// The results of a JUnit file. The junit reporter of Node.js writes its totals and the duration of the run in comments at the end: it
// counts a test with subtests as a test too, as its own output does. Elsewhere a test is a testcase, up to the next one or the end of its
// suite, failed if it holds a failure or an error and skipped if it holds a skipped, and the duration is the time of the root, which
// gotestsum measures from the start of the run to its end. Vitest sums there the times of its files, which run in parallel, so its
// duration comes from its JSON report, when given
export function results(xml, vitest) {
  const total = (name) => Number(xml.match(new RegExp(`<!-- ${name} (\\d+) -->`))?.[1] ?? 0);
  const node = xml.match(/<!-- duration_ms ([\d.]+) -->/);
  if (node) {
    return { passed: total('pass'), failed: total('fail') + total('cancelled'), skipped: total('skipped') + total('todo'), seconds: node[1] / 1000 };
  }
  const cases = xml.split('<testcase').slice(1).map((c) => c.split('</testsuite>')[0]);
  const failed = cases.filter((c) => /<(failure|error)\b/.test(c)).length;
  const skipped = cases.filter((c) => /<skipped\b/.test(c)).length;
  const seconds = vitest
    ? (Math.max(...vitest.testResults.map((file) => file.endTime)) - vitest.startTime) / 1000
    : Number(xml.match(/<testsuites\b[^>]*\btime="([\d.]+)"/)[1]);
  return { passed: cases.length - failed - skipped, failed, skipped, seconds };
}

// A coverage report with at least one file: a line of a Go file in a profile of go test, a source file in an lcov report
export function covers(dir) {
  const read = (file) => (existsSync(`${dir}/${file}`) ? readFileSync(`${dir}/${file}`, 'utf8') : '');
  return /^\S+\.go:\d/m.test(read('coverage.out')) || /^SF:/m.test(read('lcov.info'));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  const missing = [];
  console.log('| Module | Passed | Failed | Skipped | Duration |\n| --- | ---: | ---: | ---: | ---: |');
  for (const { dir: module } of modules()) {
    const reports = `${dir}/${module.split('/').pop()}`;
    if (!covers(reports)) missing.push(module);
    if (!existsSync(`${reports}/junit.xml`)) {
      missing.push(module);
      console.log(`| ${module} | no results | | | |`);
      continue;
    }
    const vitest = existsSync(`${reports}/vitest.json`) ? JSON.parse(readFileSync(`${reports}/vitest.json`, 'utf8')) : undefined;
    const { passed, failed, skipped, seconds } = results(readFileSync(`${reports}/junit.xml`, 'utf8'), vitest);
    console.log(`| ${module} | ${passed} | ${failed} | ${skipped} | ${seconds.toFixed(1)} s |`);
  }
  if (missing.length) {
    console.error(`No coverage report or no test results: ${[...new Set(missing)].join(', ')}`);
    process.exitCode = 1;
  }
}
