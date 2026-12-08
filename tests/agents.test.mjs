import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Codex and agy find the rules only through AGENTS.md, which lists them by hand, and the skills only through the links in .agents/skills/
const root = fileURLToPath(new URL('..', import.meta.url));

test('AGENTS.md names every rule of .claude/rules', () => {
  const agents = readFileSync(`${root}AGENTS.md`, 'utf8');
  for (const rule of readdirSync(`${root}.claude/rules`)) assert.ok(agents.includes(`.claude/rules/${rule}`), rule);
});

test('every skill has its link in .agents/skills, and every link leads to a skill', () => {
  const skills = ['.claude/skills', 'services/.claude/skills', '.github/.claude/skills'].flatMap((dir) =>
    readdirSync(`${root}${dir}`).map((name) => ({ name, path: realpathSync(`${root}${dir}/${name}`) })));
  const links = readdirSync(`${root}.agents/skills`);
  assert.deepEqual(links.toSorted(), skills.map((s) => s.name).toSorted());
  for (const { name, path } of skills) assert.equal(realpathSync(`${root}.agents/skills/${name}`), path, name);
  for (const link of links) assert.ok(existsSync(`${root}.agents/skills/${link}/SKILL.md`), link);
});
