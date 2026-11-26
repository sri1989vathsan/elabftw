/**
 * The Query strip under the graph of the Lineage tab: all the ancestors or all the descendants of the entry, filtered by module, by the role of the
 * link that reached them, by a word of the title and by depth, or only the ones nothing was made from. The answer comes from lineage-query.php (no
 * language model, no outside service); entries that cannot be read are counted, never named. Needs lineage-graph.js.
 */
(function () {
  'use strict';
  const holder = document.getElementById('lineageDiv');
  const mount = document.getElementById('lineageQueryRoot');
  const G = window.LineageGraph;
  if (!holder || !mount || !G) {
    return;
  }
  const entryId = Number(holder.dataset.entry);
  let rows = [];

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text) {
      node.textContent = text;
    }
    return node;
  }

  function select(options, anyLabel) {
    const box = element('select', 'lineage-role');
    if (anyLabel) {
      const any = element('option', '', anyLabel);
      any.value = '';
      box.append(any);
    }
    options.forEach(function (option) {
      const item = element('option', '', option[1]);
      item.value = option[0];
      box.append(item);
    });
    return box;
  }

  const direction = select([['descendants', 'Descendants'], ['ancestors', 'Ancestors']]);
  direction.setAttribute('aria-label', 'Direction');
  const module = select([], 'Any module');
  module.setAttribute('aria-label', 'Module');
  const role = select(G.ROLE_ORDER.map(function (name) {
    return [name, G.ROLE_LABELS[name]];
  }), 'Any role');
  role.setAttribute('aria-label', 'Role of the link that reached it');
  const text = element('input');
  text.type = 'search';
  text.placeholder = 'Word in the title';
  text.setAttribute('aria-label', 'Word in the title');
  const depth = element('input', 'lineage-depth');
  depth.type = 'number';
  depth.min = '1';
  depth.max = '25';
  depth.value = '10';
  depth.title = 'How many generations (1 to 25)';
  depth.setAttribute('aria-label', 'Depth');
  const leavesLabel = element('label', 'lineage-leaves');
  const leaves = element('input');
  leaves.type = 'checkbox';
  leavesLabel.append(leaves, document.createTextNode(' only leaves (nothing made from them)'));
  const run = element('button', 'btn btn-sm btn-secondary', 'Run');
  run.type = 'button';
  const summary = element('p', 'lineage-message');
  const out = element('div', 'lineage-query-result');

  const controls = element('div', 'lineage-query-bar');
  controls.append(direction, module, role, text, element('span', 'text-muted', 'depth'), depth, leavesLabel, run);
  mount.append(element('h4', 'lineage-query-title', 'Query'), controls, summary, out);

  fetch('lineage-query.php?modules=1', { credentials: 'same-origin' }).then(function (response) {
    return response.ok ? response.json() : { modules: [] };
  }).then(function (answer) {
    answer.modules.forEach(function (item) {
      const option = element('option', '', item.title);
      option.value = String(item.id);
      module.append(option);
    });
  }).catch(function () {
    // the module filter stays at "any"
  });

  function copy(value) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(value);
    }
    const area = element('textarea');
    area.value = value;
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
    return Promise.resolve();
  }

  function table() {
    out.textContent = '';
    if (rows.length === 0) {
      return;
    }
    const actions = element('div', 'lineage-strip-actions');
    const copyButton = element('button', 'btn btn-sm btn-secondary', 'Copy as table');
    copyButton.type = 'button';
    copyButton.addEventListener('click', function () {
      copy(G.tableText(rows, '\t')).then(function () {
        copyButton.textContent = 'Copied';
        window.setTimeout(function () {
          copyButton.textContent = 'Copy as table';
        }, 1500);
      });
    });
    const download = element('button', 'btn btn-sm btn-secondary', 'Download CSV');
    download.type = 'button';
    download.addEventListener('click', function () {
      const link = element('a');
      link.href = URL.createObjectURL(new Blob(['﻿' + G.tableText(rows, ',')], { type: 'text/csv;charset=utf-8' }));
      link.download = 'lineage-' + direction.value + '-' + entryId + '.csv';
      document.body.append(link);
      link.click();
      link.remove();
    });
    actions.append(copyButton, download);
    const grid = element('table', 'lineage-table');
    const head = element('tr');
    ['Entry', 'Module', 'Depth', 'Via role', 'Path'].forEach(function (name) {
      head.append(element('th', '', name));
    });
    grid.append(head);
    rows.forEach(function (row) {
      const line = element('tr');
      const cell = element('td');
      const link = element('a', '', row.title);
      link.href = 'registry.php?mode=view&id=' + row.id;
      cell.append(link);
      line.append(cell, element('td', 'text-muted', row.module), element('td', '', String(row.depth)), element('td', '', G.ROLE_LABELS[row.role] || row.role), element('td', 'text-muted', row.path.map(function (step) {
        return step.title;
      }).join(' > ')));
      grid.append(line);
    });
    out.append(actions, grid);
  }

  run.addEventListener('click', async function () {
    const query = new URLSearchParams({ entry: String(entryId), direction: direction.value, depth: depth.value || '10' });
    if (module.value) {
      query.set('module', module.value);
    }
    if (role.value) {
      query.set('role', role.value);
    }
    if (text.value.trim()) {
      query.set('text', text.value.trim());
    }
    if (leaves.checked) {
      query.set('leaves', '1');
    }
    summary.className = 'lineage-message';
    summary.textContent = 'Searching...';
    run.disabled = true;
    try {
      const response = await fetch('lineage-query.php?' + query.toString(), { credentials: 'same-origin' });
      const answer = await response.json();
      if (!response.ok) {
        throw new Error(answer.error || 'The query failed (' + response.status + ').');
      }
      rows = answer.rows;
      const notes = [];
      if (answer.hidden > 0) {
        notes.push(answer.hidden + ' you cannot read (not shown)');
      }
      if (answer.removed > 0) {
        notes.push(answer.removed + ' removed');
      }
      if (answer.truncated) {
        notes.push('only the first ' + rows.length + ' are listed');
      }
      summary.textContent = rows.length + (rows.length === 1 ? ' entry' : ' entries') + ' within ' + answer.depth + ' generations' + (notes.length ? ' (' + notes.join(', ') + ')' : '') + '.';
      table();
    } catch (error) {
      rows = [];
      out.textContent = '';
      summary.textContent = error.message || String(error);
      summary.className = 'lineage-message error';
    } finally {
      run.disabled = false;
    }
  });
})();
