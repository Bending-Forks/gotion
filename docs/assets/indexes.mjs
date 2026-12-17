function tableTitle(table, section) {
  const header = table.querySelector('th')?.textContent.trim();
  const before = (table.closest('.table-scroll') || table).previousElementSibling;
  const label = before?.querySelector('strong')?.textContent.trim();
  if (header === 'Part' && label?.startsWith('QA-')) return label;
  const names = {
    Story: 'Stories out of scope',
    Scenario: section === 'Out of scope for now' ? 'Quality scenarios out of scope' : section,
    'Test in services/account/': 'Sign-in throttling tests',
    Term: section + ' glossary',
    Command: section + ' commands',
    Aspect: section + ' service',
    Connector: 'Connectors and responsibilities',
    Pipe: 'Pipe capacity and backpressure',
    Alternative: 'Alternative service boundaries',
    Problem: 'Editor adapter',
    'Adapter or concern': 'Editing service libraries',
    'Race or failure': 'Access revocation and session closure',
    Boundary: 'Editing service tests',
    Case: label?.replace(/\.$/, ''),
    From: 'WebSocket messages',
    Code: 'WebSocket close codes',
    'Change in a pull request': 'Pipeline selection',
    'Pull request': 'Build matrix',
  };
  return table.caption?.textContent.trim() || table.getAttribute('aria-label') || names[header] || section;
}

// Use the same traversal for the live chapter and the inert HTML read by Overview.
export function indexChapter(root) {
  const entries = { figure: [], table: [], listing: [], adr: [] };
  function add(kind, element, title) {
    element.id ||= kind + '-' + (entries[kind].length + 1);
    entries[kind].push({ id: element.id, title });
  }

  let section = '';
  for (const item of root.querySelectorAll('main :is(h2, h3, h4, img, table, pre)')) {
    if (item.matches('h2, h3, h4')) {
      section = item.textContent.trim();
      if (item.id.startsWith('adr-')) add('adr', item, section);
    } else if (item.matches('img')) {
      add('figure', item, item.title || item.alt);
    } else if (item.matches('table')) {
      add('table', item, tableTitle(item, section));
    } else if (item.closest('div.language-mermaid') || item.querySelector('code.language-mermaid')) {
      add('figure', item.closest('figure.diagram') || item, section + ' class diagram');
    } else {
      const feature = item.textContent.match(/^Feature:\s*(.+)/);
      add('listing', item, feature?.[1] || section);
    }
  }
  return entries;
}

export function setupIndexes(indexes, entries, chapters, readChapter) {
  const status = indexes.querySelector('[role=status]');
  const groups = indexes.querySelectorAll('details');
  let loaded = false;

  async function loadIndexes() {
    if (loaded || !indexes.querySelector('details[open]')) return;
    loaded = true;
    status.textContent = 'Loading indexes…';
    try {
      const pages = await Promise.all([...chapters].map(async chapter => ({
        title: chapter.title,
        url: chapter.href,
        entries: indexChapter(await readChapter(chapter.href)),
      })));
      pages.unshift({ title: 'Overview', url: '', entries });
      for (const group of groups) {
        let count = 0;
        for (const page of pages) {
          const items = page.entries[group.dataset.kind];
          if (!items.length) continue;
          const heading = document.createElement('h3');
          heading.textContent = page.title;
          const list = document.createElement('ol');
          list.start = count + 1;
          for (const item of items) {
            const link = document.createElement('a');
            link.href = page.url + '#' + item.id;
            link.textContent = item.title;
            const row = document.createElement('li');
            row.append(link);
            list.append(row);
          }
          count += items.length;
          group.append(heading, list);
        }
        const total = document.createElement('span');
        total.textContent = count;
        group.querySelector('summary').append(total);
      }
      status.textContent = '';
    } catch {
      loaded = false;
      status.textContent = 'Could not load the indexes. Reopen an index to retry.';
    }
  }
  for (const group of groups) group.addEventListener('toggle', loadIndexes);
  loadIndexes();
}
