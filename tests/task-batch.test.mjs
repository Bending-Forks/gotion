import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, proposals } from '../.github/scripts/notion.mjs';

const script = new URL('../.claude/skills/task-batch/scripts/task-batch.sh', import.meta.url).pathname;
const tracker = '30cf720c-4b16-8292-af30-07ac9991dc17';
const jq = spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();

// A folder with a bin/ of fake commands. PATH holds only bin/ and the system folders, so the claude, codex, agy and
// ntn of the developer's machine never run.
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'task-batch-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  symlinkSync(jq, join(bin, 'jq'));
  return {
    dir,
    file(name, content) {
      const path = join(dir, name);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
      return path;
    },
    fake(name, body) {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    },
    run(args, env = {}) {
      return spawnSync('bash', [script, ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, NOTION_API_TOKEN: 'token', NOTION_USER_ID: 'ME', ...env },
      });
    },
  };
}

// A row of the Tasks Tracker as the Notion API returns it.
function row({ id, title, status = 'Not started', vibe = true, assignees = [], blockedBy = [], due = null, priority = null,
  effort = null, target = null }) {
  return {
    object: 'page', id, url: `https://www.notion.so/${id}`,
    properties: {
      'Task name': { type: 'title', title: [{ plain_text: title }] },
      Status: { type: 'status', status: { name: status } },
      Vibecodabile: { type: 'checkbox', checkbox: vibe },
      Assignee: { type: 'people', people: assignees.map((a) => ({ object: 'user', id: a })) },
      'Blocked by': { type: 'relation', relation: blockedBy.map((b) => ({ id: b })), has_more: false },
      'Due date': { type: 'date', date: due && { start: due, end: null } },
      Priority: { type: 'select', select: priority && { name: priority } },
      Effort: { type: 'number', number: effort },
      Target: { type: 'select', select: target && { name: target } },
    },
  };
}

const page = (results, next = null) => ({ object: 'list', results, has_more: next !== null, next_cursor: next });

// ntn that answers the query of the tracker with page1.json, then page2.json after the cursor CUR
function fakeNtn(s) {
  s.fake('ntn', `[[ -n $NOTION_API_TOKEN && "$1 $2 $3" == "datasources query ${tracker}" ]] || exit 1
if [[ " $* " == *" --start-cursor CUR "* ]]; then cat ${s.dir}/page2.json; else cat ${s.dir}/page1.json; fi`);
}

test('config refuses to start without the Notion token or the Notion user', () => {
  const s = sandbox();
  let r = s.run(['config'], { NOTION_API_TOKEN: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /NOTION_API_TOKEN/);
  r = s.run(['config'], { NOTION_USER_ID: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /NOTION_USER_ID/);
  assert.equal(s.run(['config']).status, 0);
});

test('tracker keeps the Not started Vibecodabile tasks that are free or mine, in timeline order, with their open blockers', () => {
  const s = sandbox();
  s.file('page1.json', page([
    row({ id: 'a', title: 'A', status: 'Done' }),
    row({ id: 'b', title: 'B', assignees: ['ME'], blockedBy: ['a'], due: '2026-11-20', priority: 'Low' }),
    row({ id: 'c', title: 'C', blockedBy: ['b'], due: '2026-11-19', priority: 'High', effort: 3, target: 'X' }),
    row({ id: 'd', title: 'D', assignees: ['OTHER'] }),
  ], 'CUR'));
  s.file('page2.json', page([
    row({ id: 'e', title: 'E', vibe: false }),
    row({ id: 'f', title: 'F', due: '2026-11-19', priority: 'Low' }),
    row({ id: 'g', title: 'G', status: 'In progress', assignees: ['OTHER'] }),
    row({ id: 'h', title: 'H' }),
  ]));
  fakeNtn(s);
  const r = s.run(['tracker', s.dir]);
  assert.equal(r.status, 0, r.stderr);
  const candidates = JSON.parse(readFileSync(join(s.dir, 'candidates.json'), 'utf8'));
  assert.deepEqual(candidates.map((c) => [c.id, c.eligible, c.open_blockers]),
    [['c', false, ['B']], ['f', true, []], ['b', true, []], ['h', true, []]]);
  assert.deepEqual([candidates[0].estimate, candidates[0].target], [3, 'X']);
  assert.deepEqual(JSON.parse(readFileSync(join(s.dir, 'in-progress.json'), 'utf8')),
    [{ id: 'g', title: 'G', assignees: ['OTHER'] }]);
});

test('tracker exits 1 and names the open blockers when no task is eligible', () => {
  const s = sandbox();
  s.file('page1.json', page([
    row({ id: 'a', title: 'Skeleton', status: 'In progress' }),
    row({ id: 'b', title: 'B', blockedBy: ['a'] }),
  ]));
  fakeNtn(s);
  const r = s.run(['tracker', s.dir]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Skeleton/);
});

test('tracker exits 2 when ntn fails', () => {
  const s = sandbox();
  s.fake('ntn', 'exit 1');
  assert.equal(s.run(['tracker', s.dir]).status, 2);
});

test('batch keeps the longest prefix with the Target of the first task, within the points and the number of tasks', () => {
  const s = sandbox();
  s.file('candidates.json', [
    { id: 'a', target: 'X', estimate: 3 }, { id: 'b', target: 'X', estimate: 3 }, { id: 'c', target: 'X', estimate: null },
    { id: 'd', target: 'Y', estimate: 1 }, { id: 'f', target: 'X', estimate: 3 },
  ]);
  const batch = (ids, env) => JSON.parse(s.run(['batch', s.dir, ...ids], env).stdout);
  const eight = { BATCH_POINTS: '8', MAX_TASKS: '3' };
  assert.deepEqual(batch(['a', 'b', 'f', 'c'], eight), { tasks: ['a', 'b'], points: 6 });
  assert.deepEqual(batch(['a', 'd', 'b'], eight), { tasks: ['a'], points: 3 });
  assert.deepEqual(batch(['c', 'a'], eight), { tasks: ['c'], points: null });
  assert.deepEqual(batch(['a', 'b', 'f'], { BATCH_POINTS: '20', MAX_TASKS: '2' }), { tasks: ['a', 'b'], points: 6 });
});

test('batch allows 8 points by default, and --points sets another limit, over BATCH_POINTS too', () => {
  const s = sandbox();
  s.file('candidates.json', [
    { id: 'a', target: 'X', estimate: 3 }, { id: 'b', target: 'X', estimate: 5 }, { id: 'c', target: 'X', estimate: 5 },
  ]);
  const batch = (args, env) => JSON.parse(s.run(['batch', ...args, s.dir, 'a', 'b', 'c'], env).stdout);
  assert.deepEqual(batch([]), { tasks: ['a', 'b'], points: 8 });
  assert.deepEqual(batch(['--points', '13'], { BATCH_POINTS: '5' }), { tasks: ['a', 'b', 'c'], points: 13 });
  assert.deepEqual(batch(['--points', '3']), { tasks: ['a'], points: 3 });
  const r = s.run(['batch', '--points', 'many', s.dir, 'a']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--points/);
});

test('batch rejects an id that is not a candidate', () => {
  const s = sandbox();
  s.file('candidates.json', [{ id: 'a', target: 'X', estimate: 3 }]);
  const r = s.run(['batch', s.dir, 'a', 'zzz']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /zzz/);
});

// claude whose probe with Haiku reports the usage, as the stream-json of claude -p does
function fakeClaude(s) {
  s.fake('claude', `[[ " $* " == *" -p "* && " $* " == *" --model haiku "* ]] || exit 1
touch ${s.dir}/claude-called
cat <<'EOF'
{"type":"system","subtype":"init","session_id":"s"}
{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"five_hour":{"utilization":0.38,"resetsAt":1795723059,"status":"allowed"},"seven_day":{"utilization":0.61,"resetsAt":1796048894,"status":"allowed"}}}}
{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"s"}
EOF`);
}

const levels = (...efforts) => efforts.map((effort) => ({ effort, description: effort }));
function fakeCodex(s, { loggedIn = true, session = true } = {}) {
  s.fake('codex', `[[ "$1 $2" == "login status" ]] && exit ${loggedIn ? 0 : 1}
exit 1`);
  s.file('.codex/models_cache.json', {
    fetched_at: '2026-11-26T10:00:00Z',
    models: [
      { slug: 'gpt-6.1-terra', display_name: 'GPT-6.1-Terra', visibility: 'list', priority: 5, supported_reasoning_levels: levels('low', 'high') },
      { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', priority: 3, supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
      { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide', priority: 0, supported_reasoning_levels: levels('low', 'high') },
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 2, supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1, supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
    ],
  });
  if (!session) return;
  const tokenCount = (timestamp, primary, secondary) => JSON.stringify({ timestamp, type: 'event_msg', payload: {
    type: 'token_count', info: null, rate_limits: { limit_id: 'codex', limit_name: null,
      primary: { used_percent: primary, window_minutes: 300, resets_at: 1795723059 },
      secondary: { used_percent: secondary, window_minutes: 10080, resets_at: 1796048894 },
      credits: { has_credits: false, unlimited: false, balance: '0' }, plan_type: 'plus', rate_limit_reached_type: null } } });
  const older = s.file('.codex/sessions/2026/11/24/rollout-0.jsonl', tokenCount('2026-11-24T09:00:00.000Z', 90.0, 70.0) + '\n');
  const twoDaysAgo = new Date(Date.now() - 2 * 86400e3);
  utimesSync(older, twoDaysAgo, twoDaysAgo);
  s.file('.codex/sessions/2026/11/26/rollout-1.jsonl', [
    JSON.stringify({ timestamp: '2026-11-26T16:20:00.000Z', type: 'session_meta', payload: {} }),
    tokenCount('2026-11-26T16:21:00.000Z', 40.0, 20.0),
    tokenCount('2026-11-26T16:23:32.656Z', 46.0, 24.0),
  ].join('\n') + '\n');
}

const claudeModels = ['opus', 'Opus 5.5', 'sonnet', 'Sonnet 5.5'];
const allClaudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const allCodexEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

test('reviewers lists the agents that are logged in, with their models, efforts and usage', () => {
  const s = sandbox();
  fakeClaude(s);
  fakeCodex(s);
  const r = s.run(['reviewers']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [
    {
      provider: 'claude',
      usage: { five_hour: 38, seven_day: 61, resets_at: 1795723059, status: 'allowed', as_of: null },
      models: [
        { id: claudeModels[0], name: claudeModels[1], efforts: allClaudeEfforts },
        { id: claudeModels[2], name: claudeModels[3], efforts: allClaudeEfforts },
      ],
      suggested: { model: 'opus', effort: 'xhigh' },
    },
    {
      provider: 'codex',
      usage: { five_hour: 46, seven_day: 24, resets_at: 1795723059, status: null, as_of: '2026-11-26T16:23:32.656Z' },
      models: [
        { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: allCodexEfforts },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: allCodexEfforts },
        { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', efforts: allCodexEfforts },
      ],
      suggested: { model: 'gpt-6.3-astra', effort: 'high' },
    },
  ]);
});

test('reviewers leaves out an agent that is not logged in, and gives no usage when Codex recorded none', () => {
  const s = sandbox();
  s.fake('claude', 'echo "Not logged in" >&2; exit 1');
  fakeCodex(s, { session: false });
  const r = s.run(['reviewers']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).map((a) => [a.provider, a.usage]), [['codex', null]]);
  fakeCodex(s, { loggedIn: false });
  assert.deepEqual(JSON.parse(s.run(['reviewers']).stdout), []);
});

test('reviewers reads the models of agy and puts their efforts in order', () => {
  const s = sandbox();
  s.fake('agy', `[[ $1 == models ]] || exit 1
echo "Fetching available models..."
printf '%s\\t%s\\n' gemini-4-neon-high 'Gemini 4 Neon (High)' gemini-4-neon-xhigh 'Gemini 4 Neon (XHigh)' \\
  gemini-4-neon-low 'Gemini 4 Neon (Low)' gemini-4-carbon-medium 'Gemini 4 Carbon (Medium)' \\
  gemini-4-neon-medium 'Gemini 4 Neon (Medium)' gemini-4-carbon-low 'Gemini 4 Carbon (Low)' \\
  gemini-4-carbon-high 'Gemini 4 Carbon (High)' gemini-3.8-flash-low 'Gemini 3.8 Flash (Low)'`);
  const r = s.run(['reviewers']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [{
    provider: 'agy',
    usage: null,
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
    ],
    suggested: { model: 'gemini-4-neon', effort: 'high' },
  }]);
});

test('reviewers with an agent asks only that agent, so no probe of Claude spends usage', () => {
  const s = sandbox();
  fakeClaude(s);
  fakeCodex(s);
  assert.deepEqual(JSON.parse(s.run(['reviewers', 'codex']).stdout).map((a) => a.provider), ['codex']);
  assert.equal(existsSync(join(s.dir, 'claude-called')), false);
});

test('check-reviewer accepts a model and effort that the agent has, and says what is wrong otherwise', () => {
  const s = sandbox();
  fakeCodex(s);
  assert.equal(s.run(['check-reviewer', 'codex', 'gpt-6.2-sol', 'ultra']).status, 0);
  assert.equal(s.run(['check-reviewer', 'codex', 'gpt-6.3-astra', 'xhigh']).status, 0);
  // Only the first three models of the picker of Codex review
  assert.equal(s.run(['check-reviewer', 'codex', 'gpt-6.1-terra', 'high']).status, 1);
  assert.equal(s.run(['check-reviewer', 'codex', 'gpt-reserve', 'high']).status, 1);
  let r = s.run(['check-reviewer', 'codex', 'gpt-6.2-sol', 'minimal']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /minimal/);
  assert.match(r.stderr, /xhigh/);
  r = s.run(['check-reviewer', 'codex', 'gpt-9', 'high']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gpt-9/);
  assert.match(r.stderr, /gpt-6\.2-astra/);
  r = s.run(['check-reviewer', 'agy', 'gemini-4-neon', 'high']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /agy/);
});

// A worktree with the reviewer agent, and the prompt of a round
function reviewRound(s) {
  const wt = join(s.dir, 'wt');
  s.file('wt/.claude/agents/reviewer.md', '---\nname: reviewer\nmodel: opus\n---\n\nREVIEWER RULES\n');
  return { wt, prompt: s.file('prompt.md', 'ROUND 1 OF 3'), out: join(s.dir, 'out') };
}

test('review runs Codex read-only with the schema, and review-wait gives back its verdict', () => {
  const s = sandbox();
  const { wt, prompt, out } = reviewRound(s);
  s.fake('codex', `printf '%s\\n' "$@" > ${s.dir}/args; cat > ${s.dir}/stdin
while [[ $# -gt 0 ]]; do [[ $1 == -o ]] && o=$2; shift; done
echo '{"clean":false,"issues":["a.go:1 wrong"]}' > "$o"`);
  assert.equal(s.run(['review', 'codex', 'gpt-6.2-sol', 'high', wt, prompt, out]).status, 0);
  const r = s.run(['review-wait', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { clean: false, issues: ['a.go:1 wrong'] });
  const args = readFileSync(join(s.dir, 'args'), 'utf8').split('\n');
  assert.equal(args[0], 'exec');
  for (const [flag, value] of [['-C', wt], ['-s', 'read-only'], ['-m', 'gpt-6.2-sol'], ['-c', 'model_reasoning_effort="high"']]) {
    assert.equal(args[args.indexOf(flag) + 1], value, flag);
  }
  assert.match(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'), /"clean"/);
  const stdin = readFileSync(join(s.dir, 'stdin'), 'utf8');
  assert.match(stdin, /REVIEWER RULES[\s\S]*ROUND 1 OF 3/);
  assert.doesNotMatch(stdin, /name: reviewer/);
});

test('review runs agy in plan mode and Claude with the reviewer agent, and takes their structured output', () => {
  const s = sandbox();
  const { wt, prompt, out } = reviewRound(s);
  s.fake('agy', `printf '%s\\n' "$@" > ${s.dir}/agy-args
echo '{"conversation_id":"c","status":"SUCCESS","response":"{}","structured_output":{"clean":true,"issues":[]}}'`);
  s.fake('claude', `printf '%s\\n' "$@" > ${s.dir}/claude-args; cat > ${s.dir}/claude-stdin
echo '{"type":"result","subtype":"success","is_error":false,"result":"{}","structured_output":{"clean":false,"issues":["x"]}}'`);
  s.run(['review', 'agy', 'gemini-4-neon', 'xhigh', wt, prompt, out]);
  assert.deepEqual(JSON.parse(s.run(['review-wait', out]).stdout), { clean: true, issues: [] });
  const agy = readFileSync(join(s.dir, 'agy-args'), 'utf8');
  assert.match(agy, /--model\ngemini-4-neon-xhigh\n/);
  assert.match(agy, /--mode\nplan\n/);
  assert.match(agy, /--json-schema\n/);
  assert.match(agy, /REVIEWER RULES[\s\S]*ROUND 1 OF 3/);

  s.run(['review', 'claude', 'sonnet', 'max', wt, prompt, out]);
  assert.deepEqual(JSON.parse(s.run(['review-wait', out]).stdout), { clean: false, issues: ['x'] });
  const claude = readFileSync(join(s.dir, 'claude-args'), 'utf8');
  assert.match(claude, /--agent\nreviewer\n/);
  assert.match(claude, /--model\nsonnet\n/);
  assert.match(claude, /--effort\nmax\n/);
  assert.match(claude, /--json-schema\n/);
  assert.equal(readFileSync(join(s.dir, 'claude-stdin'), 'utf8'), 'ROUND 1 OF 3');
});

test('review-wait says running while the reviewer works, and fails with its error when the reviewer fails', () => {
  const s = sandbox();
  const { wt, prompt, out } = reviewRound(s);
  s.fake('codex', 'sleep 5');
  s.run(['review', 'codex', 'gpt-6.2-sol', 'high', wt, prompt, out]);
  let r = s.run(['review-wait', out], { REVIEW_WAIT: '1' });
  assert.equal(r.status, 3);
  assert.equal(r.stdout.trim(), 'running');
  s.fake('codex', 'echo boom >&2; exit 1');
  s.run(['review', 'codex', 'gpt-6.2-sol', 'high', wt, prompt, out]);
  r = s.run(['review-wait', out]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /boom/);
});

// The Notion-Version of the workflow: the script must read the descriptions with it, or the digests may differ
const notionVersion = readFileSync(new URL('../.github/scripts/notion.mjs', import.meta.url), 'utf8')
  .match(/\['Notion-Version'\] = '([^']+)'/)[1];

// ntn that gives the description of each task in pages, as the markdown endpoint returns it in Notion-flavored Markdown,
// only with the Notion-Version of the workflow
function fakeMarkdown(s, pages) {
  for (const [id, markdown] of Object.entries(pages)) s.file(`md-${id}.json`, { object: 'page_markdown', id, markdown });
  s.fake('ntn', `[[ -n $NOTION_API_TOKEN && "$1 $2 $3 $5" == "api --notion-version ${notionVersion} markdown_version==v2" && $4 =~ ^v1/pages/([^/]+)/markdown$ ]] || exit 1
cat "${s.dir}/md-\${BASH_REMATCH[1]}.json"`);
}

test('proposals writes the Linked tasks section, with each edit as a diff and the digest the workflow checks at the merge', () => {
  const s = sandbox();
  const markdown = { a: '## Task description\nUsa <code>x</code> --> y.\n- uno', b: 'Il testo è qui' };
  fakeMarkdown(s, markdown);
  const input = [
    { task: 'a', title: 'Task A', why: 'The path is now `z`.', edits: [{ old_str: 'Usa <code>x</code> --> y.', new_str: 'Usa <code>z</code> --> y.\nDue' }] },
    { task: 'b', title: 'Task B', why: 'Done here.', edits: [{ old_str: ' è qui', new_str: '' }] },
  ];
  const r = s.run(['proposals', s.file('in.json', input)]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^## Linked tasks\n/);
  assert.ok(r.stdout.includes('### Task A\n\nThe path is now `z`.\n\n````diff\n- Usa <code>x</code> --> y.\n+ Usa <code>z</code> --> y.\n+ Due\n````\n'));
  assert.ok(r.stdout.includes('### Task B\n\nDone here.\n\n````diff\n-  è qui\n````\n'));
  assert.deepEqual(proposals(r.stdout), [
    { task: 'a', sha256: digest(markdown.a), edits: input[0].edits },
    { task: 'b', sha256: digest(markdown.b), edits: input[1].edits },
  ]);
});

test('proposals refuses an edit whose old text is not in the description exactly once, naming the task', () => {
  const s = sandbox();
  fakeMarkdown(s, { a: 'due due', b: 'x', 'c-1': 'z', c1: 'z' });
  const one = (task, edit) => ({ task, title: task, why: '.', edits: [edit] });
  const r = s.run(['proposals', s.file('in.json', [
    one('a', { old_str: 'due', new_str: 'n' }), one('b', { old_str: 'y', new_str: 'n' }), one('b', { new_str: 'n' }),
    one('c-1', { old_str: 'z', new_str: 'n' }), one('c1', { old_str: 'z', new_str: 'n' }),
  ])]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^a: "due" is in the description 2 times/m);
  assert.match(r.stderr, /^b: "y" is in the description 0 times/m);
  assert.match(r.stderr, /^b: an edit without old_str or new_str/m);
  assert.match(r.stderr, /^b: 2 entries/m, 'the workflow would apply the first entry and skip the second');
  assert.match(r.stderr, /^c-1: 2 entries/m, 'a Notion id with or without dashes is the same task');
});

test('proposals exits 2 when ntn fails', () => {
  const s = sandbox();
  s.fake('ntn', 'exit 1');
  const r = s.run(['proposals', s.file('in.json', [{ task: 'a', title: 'a', why: '.', edits: [] }])]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /reading the task a with ntn failed/);
});

// A comment object as the Notion comments API returns it.
const note = (text) => ({ object: 'comment', rich_text: [{ plain_text: text }] });

// A pull request body holding a Linked tasks block for the given entries.
const prBody = (entries) =>
  `## Tasks\n\n## Linked tasks\n\nIntro\n\n<!-- linked-tasks\n${JSON.stringify(entries).replaceAll('-->', '--\\u003e')}\n-->\n`;

test('pending-proposals paginates comments, drops applied and closed ones, and fetches edits of unapplied and open ones', () => {
  const s = sandbox();
  const taskId = '41bf720c-4b16-8111-9460-d60a9e7650d0';
  const taskCompact = taskId.replaceAll('-', '');
  const pr = (n) => `https://github.com/x/y/pull/${n}`;
  s.file('comments1.json', page([
    note('Commento umano normale'),
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr(1)}: già applicata.`),
    note(`🤖 Al merge di ${pr(1)}: descrizione aggiornata con la proposta di aggiornamento.`),
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr(2)}: applicata su pagina cambiata altrove.`),
    note(`🤖 Al merge di ${pr(2)}: descrizione aggiornata con la proposta di aggiornamento (la descrizione era cambiata altrove, ma i tratti toccati coincidevano).`),
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr(3)}: chiusa senza merge.`),
    note(`🤖 Alla chiusura di ${pr(3)}: chiusa senza merge, la proposta di aggiornamento è caduta.`),
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr(4)}: chiusa poi riaperta e mergiata senza applicare.`),
    note(`🤖 Alla chiusura di ${pr(4)}: chiusa senza merge, la proposta di aggiornamento è caduta.`),
  ], 'CUR2'));
  s.file('comments2.json', page([
    note(`🤖 Al merge di ${pr(4)}: proposta di aggiornamento non applicata, la descrizione è cambiata dopo la proposta. Rivedila a mano.`),
    note(`🤖 Al merge di ${pr(5)}: descrizione aggiornata con la proposta di aggiornamento, tranne queste modifiche: hunk 2.`),
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr(6)}: ancora aperta.`),
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr(7)}: mergiata mentre il workflow era giù.`),
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr(8)}: chiusa senza merge mentre il workflow era giù.`),
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr(9)}: aperta ma senza blocco linked-tasks.`),
  ]));
  s.fake('ntn', `[[ -n $NOTION_API_TOKEN && "$1 $2 $3 $4" == "api v1/comments block_id==${taskId} page_size==100" ]] || exit 1
if [[ " $* " == *" start_cursor==CUR2 "* ]]; then cat "${s.dir}/comments2.json"; else cat "${s.dir}/comments1.json"; fi`);

  const prs = {
    [pr(4)]: { title: 'feat: four', state: 'MERGED', mergedAt: '2026-12-07T10:00:00Z',
      body: prBody([{ task: taskCompact, sha256: 'x', edits: [{ old_str: 'a --> b', new_str: 'c' }] }]).replaceAll('\n', '\r\n') },
    [pr(5)]: { title: 'feat: five', state: 'MERGED', mergedAt: '2026-12-07T11:00:00Z',
      body: prBody([{ task: taskId, sha256: 'y', edits: [{ old_str: 'h2', new_str: 'h2b' }] }]) },
    [pr(6)]: { title: 'feat: six', state: 'OPEN', mergedAt: null,
      body: prBody([{ task: taskId, sha256: 'z', edits: [{ old_str: 'open', new_str: 'open2' }] }]) },
    [pr(7)]: { title: 'feat: seven', state: 'MERGED', mergedAt: '2026-12-07T12:00:00Z',
      body: prBody([{ task: taskId, sha256: 'w', edits: [{ old_str: 'seven', new_str: 'seven2' }] }]) },
    [pr(8)]: { title: 'feat: eight', state: 'CLOSED', mergedAt: null,
      body: prBody([{ task: taskId, sha256: 'q', edits: [{ old_str: 'eight', new_str: 'eight2' }] }]) },
    [pr(9)]: { title: 'feat: nine', state: 'OPEN', mergedAt: null, body: 'No linked tasks section here.' },
  };
  for (const [n, url] of [[4, pr(4)], [5, pr(5)], [6, pr(6)], [7, pr(7)], [8, pr(8)], [9, pr(9)]]) {
    s.file(`pr-${n}.json`, prs[url]);
  }
  s.fake('gh', `[[ "$1 $2" == "pr view" ]] || exit 1
printf '%s\\n' "$3" >> "${s.dir}/gh-calls"
n=\${3##*/}
cat "${s.dir}/pr-\${n}.json"`);

  const r = s.run(['pending-proposals', taskId]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    task: taskId,
    unapplied: [
      {
        pr: pr(4),
        title: 'feat: four',
        reason: 'proposta di aggiornamento non applicata, la descrizione è cambiata dopo la proposta. Rivedila a mano.',
        summary: 'chiusa poi riaperta e mergiata senza applicare.',
        edits: [{ old_str: 'a --> b', new_str: 'c' }],
      },
      {
        pr: pr(5),
        title: 'feat: five',
        reason: 'descrizione aggiornata con la proposta di aggiornamento, tranne queste modifiche: hunk 2.',
        summary: null,
        edits: [{ old_str: 'h2', new_str: 'h2b' }],
      },
      {
        pr: pr(7),
        title: 'feat: seven',
        reason: 'PR mergiata senza commento di esito su Notion.',
        summary: 'mergiata mentre il workflow era giù.',
        edits: [{ old_str: 'seven', new_str: 'seven2' }],
      },
    ],
    open: [
      {
        pr: pr(6),
        title: 'feat: six',
        summary: 'ancora aperta.',
        edits: [{ old_str: 'open', new_str: 'open2' }],
      },
      {
        pr: pr(9),
        title: 'feat: nine',
        summary: 'aperta ma senza blocco linked-tasks.',
        edits: null,
      },
    ],
  });
  const called = readFileSync(join(s.dir, 'gh-calls'), 'utf8').trim().split('\n');
  assert.deepEqual(called, [pr(4), pr(5), pr(6), pr(7), pr(8), pr(9)], 'already applied and closed PRs are never fetched from GitHub');
});

test('pending-proposals skips gh when nothing is pending, keeps the comment when gh fails, and exits 2 when ntn fails', () => {
  const s = sandbox();
  const pr = 'https://github.com/x/y/pull/9';
  s.file('done.json', page([
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr}: fatto.`),
    note(`🤖 Al merge di ${pr}: descrizione aggiornata con la proposta di aggiornamento.`),
  ]));
  s.fake('ntn', `cat "${s.dir}/done.json"`);
  s.fake('gh', `touch "${s.dir}/gh-called"; exit 1`);
  let r = s.run(['pending-proposals', 'task-1']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { task: 'task-1', unapplied: [], open: [] });
  assert.equal(existsSync(join(s.dir, 'gh-called')), false);

  s.file('unapplied.json', page([
    note(`🤖 Proposta di aggiornamento della descrizione da ${pr}: aggiungi un test.`),
    note(`🤖 Al merge di ${pr}: proposta di aggiornamento non applicata, il task è In progress. Rivedila a mano.`),
  ]));
  s.fake('ntn', `cat "${s.dir}/unapplied.json"`);
  r = s.run(['pending-proposals', 'task-1']);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /pull\/9/);
  assert.deepEqual(JSON.parse(r.stdout), {
    task: 'task-1',
    unapplied: [{
      pr,
      title: null,
      reason: 'proposta di aggiornamento non applicata, il task è In progress. Rivedila a mano.',
      summary: 'aggiungi un test.',
      edits: null,
      error: `reading ${pr} with gh failed`,
    }],
    open: [],
  });

  s.fake('ntn', 'exit 1');
  r = s.run(['pending-proposals', 'task-1']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /reading the comments of task-1 with ntn failed/);
});
