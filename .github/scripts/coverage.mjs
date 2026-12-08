// The summary of a run of scripts/coverage.sh, for the coverage workflow: a Markdown table with one row per module, its tests passed,
// failed and skipped and their duration, read from the JUnit file of its runner. It fails if a Go module of go.work or an npm workspace
// lacks its coverage report or its results, so that an incomplete set never reaches Codecov.
// node .github/scripts/coverage.mjs <the folder of the reports>
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { modules } from './changes.mjs';

// A test is a testcase, up to the next one or the end of its suite: the junit reporter of Node.js nests the suites. It failed if it holds
// a failure or an error, and was skipped if it holds a skipped
export function results(xml) {
  const cases = xml.split('<testcase').slice(1).map((c) => c.split('</testsuite>')[0]);
  const failed = cases.filter((c) => /<(failure|error)\b/.test(c)).length;
  const skipped = cases.filter((c) => /<skipped\b/.test(c)).length;
  return { passed: cases.length - failed - skipped, failed, skipped, seconds: seconds(xml) };
}

// From the start of the run to its end: the duration_ms comment of Node.js, or the time of the root for gotestsum. Vitest sums there the
// times of its files, which run in parallel, so its time goes from the start of the first file to the end of the last
function seconds(xml) {
  const node = xml.match(/<!-- duration_ms ([\d.]+) -->/);
  if (node) return node[1] / 1000;
  if (/<testsuites name="vitest tests"/.test(xml)) {
    const files = [...xml.matchAll(/<testsuite\b[^>]*\btimestamp="([^"]+)"[^>]*\btime="([\d.]+)"/g)].map(([, at, time]) => [Date.parse(at), Date.parse(at) + time * 1000]);
    return (Math.max(...files.map(([, end]) => end)) - Math.min(...files.map(([start]) => start))) / 1000;
  }
  return Number(xml.match(/<testsuites\b[^>]*\btime="([\d.]+)"/)[1]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  const missing = [];
  console.log('| Module | Passed | Failed | Skipped | Duration |\n| --- | ---: | ---: | ---: | ---: |');
  for (const { dir: module } of modules()) {
    const reports = `${dir}/${module.split('/').pop()}`;
    if (!existsSync(`${reports}/coverage.out`) && !existsSync(`${reports}/lcov.info`)) missing.push(module);
    if (!existsSync(`${reports}/junit.xml`)) {
      missing.push(module);
      console.log(`| ${module} | no results | | | |`);
      continue;
    }
    const { passed, failed, skipped, seconds } = results(readFileSync(`${reports}/junit.xml`, 'utf8'));
    console.log(`| ${module} | ${passed} | ${failed} | ${skipped} | ${seconds.toFixed(1)} s |`);
  }
  if (missing.length) {
    console.error(`No coverage report or no test results: ${[...new Set(missing)].join(', ')}`);
    process.exitCode = 1;
  }
}
