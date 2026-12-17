import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { indexChapter } from '../docs/assets/indexes.mjs';

test('index links target the same report items before and after table wrapping', () => {
  const doc = new JSDOM(`
    <nav><img alt="Logo"></nav>
    <main>
      <h2>Editing</h2>
      <img alt="A long description" title="Editor">
      <pre><code class="language-mermaid">classDiagram</code></pre>
      <div class="language-mermaid"><pre>classDiagram</pre></div>
      <p><strong>QA-01 — Latency</strong></p>
      <table><thead><tr><th>Part</th></tr></thead></table>
      <div class="language-gherkin"><pre>Feature: US-01 Sign up\nScenario: Register</pre></div>
      <h3 id="adr-01-existing">ADR-01: Editing</h3>
    </main>`).window.document;
  const entries = indexChapter(doc);
  assert.deepEqual(entries.figure.map(e => e.title), ['Editor', 'Editing class diagram', 'Editing class diagram']);
  assert.equal(entries.table[0].title, 'QA-01 — Latency');
  assert.equal(entries.listing[0].title, 'US-01 Sign up');
  assert.equal(entries.adr[0].id, 'adr-01-existing');
  const source = doc.querySelector('pre');
  const figure = doc.createElement('figure');
  figure.className = 'diagram';
  source.replaceWith(figure);
  source.removeAttribute('id');
  figure.append(source);
  const table = doc.querySelector('table');
  const wrapper = doc.createElement('div');
  wrapper.className = 'table-scroll';
  table.replaceWith(wrapper);
  wrapper.append(table);
  assert.deepEqual(indexChapter(doc), entries);
  figure.innerHTML = '<svg></svg>';
  assert.equal(doc.getElementById(entries.figure[1].id), figure);
  for (const { id } of Object.values(entries).flat()) assert.equal(doc.querySelectorAll('#' + id).length, 1);
});
