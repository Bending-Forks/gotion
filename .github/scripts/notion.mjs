// Keeps the Pull Requests database on Notion in step with GitHub, for the notion.yml workflow:
// - on every event of a pull request, its reviews and the CI runs on it included, the page of the pull request gets its
//   title, state, author, branches, labels, dates, size, the outcome of the CI and the review, and its Tasks relation
//   becomes the tasks of the Tasks Tracker that the description links to;
// - when a pull request is merged, each of its tasks moves to Done once none of the task's pull requests is still open;
// - when a pull request is merged or closed, the proposals of its Linked tasks section, which the task-batch skill
//   writes, are applied to the descriptions of those tasks or dropped, with a comment on each task.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const TRACKER = '30cf720c-4b16-8292-af30-07ac9991dc17'; // data source of the Tasks Tracker
const PULLS = '41df720c-4b16-8170-9dac-000beab87160'; // data source of the Pull Requests
// The Linked tasks section of a description: what a merge changes in other tasks, ending with the hidden block
const LINKED = /^## Linked tasks$[\s\S]*?<!-- linked-tasks\n([\s\S]*?)\n-->/m;
// A description edited on github.com comes back with CRLF line ends
const lines = (body) => (body ?? '').replaceAll('\r\n', '\n');

// The page ID is the last 32 hex digits of the path of a Notion link, once the dashes are gone. The links of the Linked
// tasks section are left out: a merge does not complete those tasks.
export function taskIds(body) {
  const ids = lines(body).replace(LINKED, '').match(/https:\/\/[a-z.]*notion\.(?:so|com)\/[^\]\s)>"]+/g) ?? [];
  return [...new Set(ids.map((url) => url.replace(/[?#].*/, '').replaceAll('-', '').match(/[0-9a-f]{32}$/)?.[0]).filter(Boolean))];
}

export function state(pr) {
  if (pr.merged_at) return 'Merged';
  if (pr.state === 'closed') return 'Closed';
  return pr.draft ? 'Draft' : 'Open';
}

// The Conventional Commits type of the title, after a prefix in brackets such as the "[interrotto]" of the nightly job
export const type = (title) => title.match(/^(?:\[[^\]]*\]\s*)?([a-z]+)(?:\([^)]*\))?!?:/)?.[1] ?? null;

// The `success` check of the CI on the head of the pull request: Pending until it completes, as when a push has just
// started a new run
export const ci = (check) => (check?.status !== 'completed' ? 'Pending' : check.conclusion === 'success' ? 'Passed' : 'Failed');

// The reviewDecision of GitHub, null when the base branch requires no review
export const review = (decision) => ({ REVIEW_REQUIRED: 'Waiting', APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested' })[decision] ?? null;

// pr is the pull request of the REST API with the check of `ci`, the decision of `review` and its latest reviews
export function properties(pr, tasks) {
  return {
    Title: { title: [{ text: { content: `#${pr.number} ${pr.title}` } }] },
    Number: { number: pr.number },
    Type: { select: type(pr.title) && { name: type(pr.title) } },
    Link: { url: pr.html_url },
    State: { status: { name: state(pr) } },
    Author: { select: { name: pr.user.login } },
    Branch: { rich_text: [{ text: { content: pr.head.ref } }] },
    Base: { rich_text: [{ text: { content: pr.base.ref } }] },
    Opened: { date: { start: pr.created_at } },
    Merged: { date: pr.merged_at ? { start: pr.merged_at } : null },
    Tasks: { relation: tasks.map((id) => ({ id })) },
    Labels: { multi_select: pr.labels.map(({ name }) => ({ name })) },
    Adds: { number: pr.additions },
    Dels: { number: pr.deletions },
    Files: { number: pr.changed_files },
    CI: { select: { name: ci(pr.check) } },
    Review: { select: review(pr.decision) && { name: review(pr.decision) } },
    'Approved by': { multi_select: pr.reviews.filter((r) => r.state === 'APPROVED' && r.author).map((r) => ({ name: r.author.login })) },
  };
}

// The proposals of the Linked tasks section, as `task-batch.sh proposals` writes them: [{task, sha256, edits}], with
// sha256 the digest of the description the edits were written on and edits the content_updates of the Notion API
export const proposals = (body) => JSON.parse(lines(body).match(LINKED)?.[1] ?? '[]');

export const digest = (markdown) => createHash('sha256').update(markdown).digest('hex');

// Whether every edit of a proposal still matches one non-overlapping passage of the description, so it can apply even
// when another pull request changed the description elsewhere.
export function fits(markdown, edits) {
  if (!Array.isArray(edits) || edits.length === 0) return false;
  const spans = [];
  for (const edit of edits) {
    if (typeof edit?.old_str !== 'string' || !edit.old_str || typeof edit.new_str !== 'string') return false;
    const at = markdown.indexOf(edit.old_str);
    if (at === -1 || markdown.indexOf(edit.old_str, at + 1) !== -1) return false;
    spans.push([at, at + edit.old_str.length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  return spans.every(([, end], i) => i + 1 === spans.length || end <= spans[i + 1][0]);
}

// The end of the comment that settles a proposal, or null when the proposal applies: only on a merge, and only to a task
// still Not started whose description matches the digest or still holds every edited passage once without overlapping
export function verdict({ merged, status, markdown, sha256, edits }) {
  if (!merged) return ': chiusa senza merge, la proposta di aggiornamento è caduta.';
  if (status !== 'Not started') return `: proposta di aggiornamento non applicata, il task è ${status}. Rivedila a mano.`;
  if (digest(markdown) !== sha256 && !fits(markdown, edits)) {
    return ': proposta di aggiornamento non applicata, la descrizione è cambiata dopo la proposta. Rivedila a mano.';
  }
  return null;
}

// The end of the comment after Notion applied a proposal, noting when the description had changed elsewhere or Notion
// skipped some edits.
export function applied({ changed, missed } = {}) {
  const elsewhere = changed ? ' (la descrizione era cambiata altrove, ma i tratti toccati coincidevano)' : '';
  return `: descrizione aggiornata con la proposta di aggiornamento${elsewhere}${missed ? `, tranne queste modifiche: ${missed}` : ''}.`;
}

// The comment that settles on a task the proposal of a pull request. Its start, up to the colon after the URL, tells a
// later run of the same outcome that the proposal is settled.
const lead = (merged) => `🤖 ${merged ? 'Al merge' : 'Alla chiusura'} di `;
export const comment = (url, merged, rest) =>
  [{ text: { content: lead(merged) } }, { text: { content: url, link: { url } } }, { text: { content: rest } }];
export const settled = (comments, url, merged) => comments.some((c) => c.startsWith(`${lead(merged)}${url}:`));

export function requestHeaders(url, token) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  // The same version as NOTION_VERSION in task-batch.sh, which digests the descriptions the proposals apply to
  if (new URL(url).origin === 'https://api.notion.com') headers['Notion-Version'] = '2026-03-11';
  return headers;
}

async function call(url, token, method = 'GET', body) {
  const headers = requestHeaders(url, token);
  const res = await fetch(url, { method, headers, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
  return res.json();
}

const notion = (path, method, body) => call(`https://api.notion.com/v1/${path}`, process.env.NOTION_API_TOKEN, method, body);
const sameId = (a, b) => a?.replaceAll('-', '') === b.replaceAll('-', '');

async function sync(pr) {
  // Only pages of the Tasks Tracker can go into the relation: a link to any other Notion page is left out
  const tasks = [];
  for (const id of taskIds(pr.body)) {
    const page = await notion(`pages/${id}`).catch(() => null);
    if (sameId(page?.parent?.data_source_id, TRACKER)) tasks.push(page.id);
    else console.log(`::warning::#${pr.number} links ${id}, which is not a task of the Tasks Tracker the integration can read`);
  }
  const query = (filter) => notion(`data_sources/${PULLS}/query`, 'POST', { filter }).then((r) => r.results);
  const [existing] = await query({ property: 'Number', number: { equals: pr.number } });
  const page = existing
    ? await notion(`pages/${existing.id}`, 'PATCH', { properties: properties(pr, tasks) })
    : await notion('pages', 'POST', { parent: { data_source_id: PULLS }, properties: properties(pr, tasks) });
  console.log(`#${pr.number} ${state(pr)}, tasks: ${tasks.join(' ') || 'none'}`);
  if (state(pr) === 'Merged') {
    for (const task of tasks) {
      const open = await query({ and: [
        { property: 'Tasks', relation: { contains: task } },
        { property: 'State', status: { does_not_equal: 'Merged' } },
        { property: 'State', status: { does_not_equal: 'Closed' } },
      ] });
      // The query may not see yet the state just written, so this pull request never counts as open
      const others = open.filter((p) => p.id !== page.id).map((p) => p.url);
      if (others.length) console.log(`task ${task} stays: still open ${others.join(' ')}`);
      else await notion(`pages/${task}`, 'PATCH', { properties: { Status: { status: { name: 'Done' } } } }).then(() => console.log(`task ${task} Done`));
    }
  }
  if (state(pr) === 'Merged' || state(pr) === 'Closed') await settle(pr);
}

async function commentsOf(task) {
  const all = [];
  for (let cursor = ''; ;) {
    const page = await notion(`comments?block_id=${task}&page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`);
    all.push(...page.results);
    if (!page.has_more || !page.next_cursor) return all;
    cursor = page.next_cursor;
  }
}

// Applies the proposals of a merged pull request to the descriptions of their tasks, or drops those of a pull request
// closed without a merge, leaving a comment on each task. Once per outcome: a merge comes both as a push and as a closed
// event, and someone may edit the description of a closed pull request.
async function settle(pr) {
  const merged = state(pr) === 'Merged';
  let list = [];
  try {
    list = proposals(pr.body);
  } catch (e) {
    return console.log(`::warning::#${pr.number}: the block of the Linked tasks is not valid JSON, nothing applied (${e.message})`);
  }
  for (const { task, sha256, edits } of list) {
    const page = await notion(`pages/${task}`).catch(() => null);
    if (!sameId(page?.parent?.data_source_id, TRACKER)) {
      console.log(`::warning::#${pr.number} proposes changes to ${task}, which is not a task of the Tasks Tracker the integration can read`);
      continue;
    }
    const results = await commentsOf(task);
    if (settled(results.map((c) => c.rich_text.map((r) => r.plain_text).join('')), pr.html_url, merged)) continue;
    const markdown = merged ? (await notion(`pages/${task}/markdown?markdown_version=v2`)).markdown : '';
    let rest = verdict({ merged, status: page.properties.Status?.status?.name, markdown, sha256, edits });
    if (rest === null) {
      const update = { type: 'update_content', markdown_version: 'v2', update_content: { content_updates: edits } };
      const res = await notion(`pages/${task}/markdown`, 'PATCH', update).catch((e) => ({ error: e.message }));
      if (res.error) console.log(`::warning::#${pr.number}: Notion refused the proposal for ${task}: ${res.error}`);
      const missed = res.warnings?.map((w) => w.message).join('; ');
      rest = res.error
        ? ': proposta di aggiornamento non applicata, Notion ha rifiutato le modifiche. Rivedila a mano.'
        : applied({ changed: digest(markdown) !== sha256, missed });
    }
    await notion('comments', 'POST', { parent: { page_id: task }, rich_text: comment(pr.html_url, merged, rest) });
    console.log(`task ${task}${rest}`);
  }
}

// The pull request as GitHub has it now rather than as the event saw it: the labeler step of notion.yml has just changed
// its labels, and the review and the CI come from other events
async function current(number) {
  const { GH_TOKEN, GITHUB_REPOSITORY } = process.env;
  const github = (path, method, body) => call(`https://api.github.com/${path}`, GH_TOKEN, method, body);
  const pr = await github(`repos/${GITHUB_REPOSITORY}/pulls/${number}`);
  const [owner, name] = GITHUB_REPOSITORY.split('/');
  const query = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewDecision latestOpinionatedReviews(first: 50, writersOnly: true) { nodes { state author { login } } } } } }`;
  const { data, errors } = await github('graphql', 'POST', { query, variables: { owner, name, number } });
  if (errors) throw new Error(`GraphQL: ${JSON.stringify(errors)}`);
  const { reviewDecision, latestOpinionatedReviews } = data.repository.pullRequest;
  const { check_runs } = await github(`repos/${GITHUB_REPOSITORY}/commits/${pr.head.sha}/check-runs?check_name=success&filter=latest`);
  return { ...pr, check: check_runs[0], decision: reviewDecision, reviews: latestOpinionatedReviews.nodes };
}

async function main() {
  const { NOTION_API_TOKEN, GH_TOKEN, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_SHA } = process.env;
  if (!NOTION_API_TOKEN) return console.log('::notice::NOTION_API_TOKEN is not set: nothing to do');
  const event = JSON.parse(await readFile(GITHUB_EVENT_PATH, 'utf8'));
  if (GITHUB_EVENT_NAME !== 'push') {
    // A run of the CI names the pull requests whose head it ran on
    const numbers = event.pull_request ? [event.pull_request.number] : event.workflow_run.pull_requests.map((p) => p.number);
    for (const number of numbers) await sync(await current(number));
    return;
  }
  // scripts/ff-merge.sh moves main onto the head of the pull request, so the pushed commit is that head. GitHub may not
  // have marked the pull request merged yet, so the push itself says it is.
  const prs = await call(`https://api.github.com/repos/${GITHUB_REPOSITORY}/commits/${GITHUB_SHA}/pulls`, GH_TOKEN);
  for (const pr of prs.filter((p) => p.head.sha === GITHUB_SHA)) {
    const merged = await current(pr.number);
    await sync({ ...merged, merged_at: merged.merged_at ?? new Date().toISOString() });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
