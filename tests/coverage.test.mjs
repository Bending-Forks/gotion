import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { modules } from '../.github/scripts/changes.mjs';
import { covers, results } from '../.github/scripts/coverage.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const names = modules(root).map((m) => m.dir.split('/').pop()).toSorted();

// The shapes of the three runners, cut down: gotestsum, the junit reporter of Node.js, Vitest
const go = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites tests="4" failures="1" errors="0" time="4.934097">
	<testsuite tests="4" failures="1" time="4.934000" name="github.com/Bending-Forks/gotion/services/account" timestamp="2026-12-08T23:11:15+01:00">
		<testcase classname="github.com/Bending-Forks/gotion/services/account" name="TestA" time="0.010000"></testcase>
		<testcase classname="github.com/Bending-Forks/gotion/services/account" name="TestB/a_&gt;_b" time="0.010000">
			<failure message="Failed" type="">want 1, got 2</failure>
		</testcase>
		<testcase classname="github.com/Bending-Forks/gotion/services/account" name="TestC" time="0.000000">
			<skipped message="no database"></skipped>
		</testcase>
		<testcase classname="github.com/Bending-Forks/gotion/services/account" name="TestD" time="0.010000"></testcase>
	</testsuite>
</testsuites>`;
// A test with subtests is a suite in the JUnit of Node.js, though Node.js counts it among the tests in its totals
const node = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testsuite name="the consumer" time="14.6" disabled="0" errors="0" tests="2" failures="1" skipped="0">
		<testcase name="a > b" time="1.1" classname="the consumer" file="consumer.test.ts"/>
		<testcase name="fails" time="0.2" classname="the consumer" file="consumer.test.ts">
			<failure type="testCodeFailure" message="boom">boom</failure>
		</testcase>
	</testsuite>
	<testcase name="top level" time="0.1" classname="test" file="config.test.ts"/>
	<testsuite name="a test with subtests" time="0.1" disabled="0" errors="0" tests="2" failures="0" skipped="1">
		<testcase name="not yet" time="0.0002" classname="a test with subtests" file="contracts.test.ts">
			<skipped type="skipped" message="not answered yet"/>
		</testcase>
		<testcase name="later" time="0.0002" classname="a test with subtests" file="contracts.test.ts">
			<skipped type="todo" message="later"/>
		</testcase>
	</testsuite>
	<!-- tests 7 -->
	<!-- suites 1 -->
	<!-- pass 3 -->
	<!-- fail 1 -->
	<!-- cancelled 1 -->
	<!-- skipped 1 -->
	<!-- todo 1 -->
	<!-- duration_ms 66541.915776 -->
</testsuites>`;
// Vitest writes the timestamps of its files when it writes the report, at the end of the run
const vitest = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="3" failures="0" errors="1" time="17.9">
    <testsuite name="src/a.test.ts" timestamp="2026-12-08T22:13:10.068Z" hostname="h" tests="2" failures="0" errors="0" skipped="1" time="2.5">
        <testcase classname="src/a.test.ts" name="works" time="0.1">
        </testcase>
        <testcase classname="src/a.test.ts" name="later" time="0">
            <skipped/>
        </testcase>
    </testsuite>
    <testsuite name="src/b.test.ts" timestamp="2026-12-08T22:13:10.069Z" hostname="h" tests="1" failures="0" errors="1" skipped="0" time="3">
        <testcase classname="src/b.test.ts" name="throws" time="0.2">
            <error message="TypeError" type="TypeError">TypeError</error>
        </testcase>
    </testsuite>
</testsuites>`;
const vitestJson = { startTime: 1796767980000, testResults: [{ startTime: 1796767981000, endTime: 1796767985500 }, { startTime: 1796767982000, endTime: 1796767989990 }] };

test('the results of gotestsum count every test, subtests included, and take the time of the run from the root', () => {
  assert.deepEqual(results(go), { passed: 2, failed: 1, skipped: 1, seconds: 4.934097 });
});

test('the results of Node.js are the totals it writes at the end, a cancelled test failed and a todo skipped, with the duration of the run', () => {
  assert.deepEqual(results(node), { passed: 3, failed: 2, skipped: 2, seconds: 66.541915776 });
});

test('the results of Vitest count an error as a failure, and run from its start to the end of its last file, as its JSON report says', () => {
  assert.deepEqual(results(vitest, vitestJson), { passed: 1, failed: 1, skipped: 1, seconds: 9.99 });
});

test('a coverage report counts only with a file in it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-'));
  writeFileSync(join(dir, 'coverage.out'), 'mode: set\n');
  assert.equal(covers(dir), false);
  writeFileSync(join(dir, 'coverage.out'), 'mode: set\ngithub.com/Bending-Forks/gotion/services/account/main.go:36.13,38.2 1 0\n');
  assert.equal(covers(dir), true);
  const lcov = mkdtempSync(join(tmpdir(), 'coverage-'));
  writeFileSync(join(lcov, 'lcov.info'), '');
  assert.equal(covers(lcov), false);
  writeFileSync(join(lcov, 'lcov.info'), 'TN:\nSF:packages/crdt/src/keys.ts\nend_of_record\n');
  assert.equal(covers(lcov), true);
});

const profile = 'mode: set\ngithub.com/Bending-Forks/gotion/x.go:1.1,2.2 1 1\n';
const lcov = 'SF:x.ts\nend_of_record\n';

function run(files) {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-'));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return spawnSync(process.execPath, [join(root, '.github/scripts/coverage.mjs'), dir], { cwd: root, encoding: 'utf8' });
}

test('the summary has a row per module, and passes when every one has its coverage report and its results', () => {
  const files = Object.fromEntries(names.flatMap((name) => [[`${name}/junit.xml`, go], name === 'web' ? ['web/lcov.info', lcov] : [`${name}/coverage.out`, profile]]));
  const { status, stdout } = run(files);
  assert.equal(status, 0);
  assert.equal(stdout.trim().split('\n').length, 2 + names.length);
  assert.match(stdout, /^\| services\/account \| 2 \| 1 \| 1 \| 4\.9 s \|$/m);
});

test('the summary fails, naming the module, when one lacks its results or has a coverage report with no file', () => {
  const files = Object.fromEntries(names.flatMap((name) => [[`${name}/junit.xml`, go], [`${name}/coverage.out`, profile]]));
  files['crdt/coverage.out'] = 'mode: set\n';
  delete files['gateway/junit.xml'];
  const { status, stdout, stderr } = run(files);
  assert.equal(status, 1);
  assert.match(stdout, /^\| services\/gateway \| no results \|/m);
  assert.match(stderr, /packages\/crdt/);
  assert.match(stderr, /services\/gateway/);
});

test('Codecov has a component, and Test Analytics a flag, for every Go module and npm workspace', () => {
  const codecov = readFileSync(join(root, 'codecov.yml'), 'utf8');
  const components = [...codecov.matchAll(/component_id: (\S+)\n\s+paths: \[(\S+)\/\*\*\]/g)];
  assert.deepEqual(components.map(([, id, path]) => [id, path.split('/').pop()]).toSorted(), names.map((name) => [name, name]));
  assert.deepEqual(components.map(([, , path]) => path).toSorted(), modules(root).map((m) => m.dir).toSorted());
  const workflow = readFileSync(join(root, '.github/workflows/coverage.yml'), 'utf8');
  const [, list] = workflow.match(/^ {8}module: \[(.+)\]$/m);
  assert.deepEqual(list.split(',').map((name) => name.trim()).toSorted(), names);
});
