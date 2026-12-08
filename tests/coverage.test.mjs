import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { modules } from '../.github/scripts/changes.mjs';
import { results } from '../.github/scripts/coverage.mjs';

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
const node = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testsuite name="the consumer" time="14.6" disabled="0" errors="0" tests="2" failures="1" skipped="0">
		<testcase name="a > b" time="1.1" classname="the consumer" file="consumer.test.ts"/>
		<testcase name="fails" time="0.2" classname="the consumer" file="consumer.test.ts">
			<failure type="testCodeFailure" message="boom">boom</failure>
		</testcase>
	</testsuite>
	<testcase name="top level" time="0.1" classname="test" file="config.test.ts"/>
	<testsuite name="the contracts" time="0.1" disabled="0" errors="0" tests="1" failures="0" skipped="1">
		<testcase name="not yet" time="0.0002" classname="the contracts" file="contracts.test.ts">
			<skipped type="skipped" message="not answered yet"/>
		</testcase>
	</testsuite>
	<!-- tests 4 -->
	<!-- duration_ms 66541.915776 -->
</testsuites>`;
const vitest = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="3" failures="0" errors="1" time="17.9">
    <testsuite name="src/a.test.ts" timestamp="2026-12-08T22:13:10.000Z" hostname="h" tests="2" failures="0" errors="0" skipped="1" time="2.5">
        <testcase classname="src/a.test.ts" name="works" time="0.1">
        </testcase>
        <testcase classname="src/a.test.ts" name="later" time="0">
            <skipped/>
        </testcase>
    </testsuite>
    <testsuite name="src/b.test.ts" timestamp="2026-12-08T22:13:11.000Z" hostname="h" tests="1" failures="0" errors="1" skipped="0" time="3">
        <testcase classname="src/b.test.ts" name="throws" time="0.2">
            <error message="TypeError" type="TypeError">TypeError</error>
        </testcase>
    </testsuite>
</testsuites>`;

test('the results of gotestsum count every test, subtests included, and take the time of the run from the root', () => {
  assert.deepEqual(results(go), { passed: 2, failed: 1, skipped: 1, seconds: 4.934097 });
});

test('the results of Node.js count the tests inside and outside the suites, and take the time from the duration_ms comment', () => {
  assert.deepEqual(results(node), { passed: 2, failed: 1, skipped: 1, seconds: 66.541915776 });
});

test('the results of Vitest count an error as a failure, and run from the start of the first file to the end of the last', () => {
  assert.deepEqual(results(vitest), { passed: 1, failed: 1, skipped: 1, seconds: 4 });
});

function run(files) {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-'));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return spawnSync(process.execPath, [join(root, '.github/scripts/coverage.mjs'), dir], { cwd: root, encoding: 'utf8' });
}

test('the summary has a row per module, and passes when every one has its coverage report and its results', () => {
  const files = Object.fromEntries(names.flatMap((name) => [[`${name}/junit.xml`, go], [`${name}/${name === 'web' ? 'lcov.info' : 'coverage.out'}`, '']]));
  const { status, stdout } = run(files);
  assert.equal(status, 0);
  assert.equal(stdout.trim().split('\n').length, 2 + names.length);
  assert.match(stdout, /^\| services\/account \| 2 \| 1 \| 1 \| 4\.9 s \|$/m);
});

test('the summary fails, naming the module, when one lacks its coverage report or its results', () => {
  const files = Object.fromEntries(names.flatMap((name) => [[`${name}/junit.xml`, go], [`${name}/coverage.out`, '']]));
  delete files['crdt/coverage.out'];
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
