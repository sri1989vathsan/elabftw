/**
 * The Lineage tab of an entry of the database: a graph with its parents on the left (each with the role it plays: backbone, insert, primers, template,
 * derived from, other), the entry in the middle and what was made from it on the right; a strip with the type, the places and the notes of the box
 * that was clicked; Add parent / Remove parent; and the list of all the descendants. The data and the changes are in lineage.php, the layout and the
 * loop check in lineage-graph.js, the query under the graph in lineage-query.js.
 */
(function () {
  'use strict';
  const holder = document.getElementById('lineageDiv');
  const root = document.getElementById('lineageRoot');
  const G = window.LineageGraph;
  if (!holder || !root || !G) {
    return;
  }
  const entryId = Number(holder.dataset.entry);
  const csrf = holder.dataset.csrf || '';
  // the Database (default), or experiments / items (resources): their parents are plain "derived from" links, with no role, and they are found
  // and opened on their own pages
  const kind = holder.dataset.kind || 'inventory';
  const withRoles = kind === 'inventory';
  const kinds = { inventory: { page: 'registry.php', api: 'inventory' }, experiments: { page: 'experiments.php', api: 'experiments' }, items: { page: 'database.php', api: 'items' } };
  const kindQuery = withRoles ? '' : '&kind=' + kind;
  const svgNs = 'http://www.w3.org/2000/svg';
  let data = null;
  let selected = entryId;
  let listOpen = false;
  const detailsCache = {};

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

  function svg(tag, attributes) {
    const node = document.createElementNS(svgNs, tag);
    Object.keys(attributes || {}).forEach(function (name) {
      node.setAttribute(name, attributes[name]);
    });
    return node;
  }

  const viewUrl = function (id) {
    return kinds[kind].page + '?mode=view&id=' + id;
  };

  async function load() {
    const response = await fetch('lineage.php?entry=' + entryId + kindQuery, { credentials: 'same-origin' });
    if (!response.ok) {
      throw new Error('The lineage could not be loaded (' + response.status + ').');
    }
    data = await response.json();
    render();
  }

  async function change(action, child, parent, role) {
    const response = await fetch('lineage.php' + (withRoles ? '' : '?kind=' + kind), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ action: action, entry: child, parent: parent, role: role || undefined }),
    });
    if (!response.ok) {
      let message = 'This could not be done (' + response.status + ').';
      try {
        message = (await response.json()).error || message;
      } catch (error) {
        // the message stays generic
      }
      say(message, true);
      return false;
    }
    await load();
    return true;
  }

  function say(text, isError) {
    const box = root.querySelector('.lineage-message');
    if (box) {
      box.textContent = text;
      box.className = 'lineage-message' + (isError ? ' error' : '');
    }
  }

  function roleSelect(value) {
    const select = element('select', 'lineage-role');
    select.setAttribute('aria-label', 'Role');
    G.ROLE_ORDER.forEach(function (role) {
      const option = element('option', '', G.ROLE_LABELS[role]);
      option.value = role;
      select.append(option);
    });
    select.value = value || 'derived';
    return select;
  }

  // a search of the entries of the database, then a role and a button; a loop is not offered
  function adder(label, makesLoop, onPick) {
    const wrap = element('div', 'lineage-add-form');
    const input = element('input');
    input.type = 'search';
    input.placeholder = 'Search the entry...';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', label);
    const results = element('div', 'lineage-results');
    results.hidden = true;
    const role = roleSelect('derived');
    role.hidden = !withRoles;
    let timer = 0;
    input.addEventListener('input', function () {
      window.clearTimeout(timer);
      const term = input.value.trim();
      if (term === '') {
        results.hidden = true;
        return;
      }
      timer = window.setTimeout(async function () {
        let entries = [];
        if (kind === 'inventory') {
          // registry-links.php finds the entries of the lab Database and the ones of the user that are not registered yet (my entries), which the list API hides
          const response = await fetch('registry-links.php?search=' + encodeURIComponent(term), { credentials: 'same-origin' });
          entries = response.ok ? ((await response.json()).entries || []).map(function (entry) {
            return { id: Number(entry.id), title: entry.title, category_title: entry.module };
          }) : [];
        } else {
          const response = await fetch('api/v2/' + kinds[kind].api + '?limit=10&q=' + encodeURIComponent(term), { credentials: 'same-origin' });
          entries = response.ok ? await response.json() : [];
        }
        results.textContent = '';
        entries.filter(function (entry) {
          return !makesLoop(entry.id);
        }).forEach(function (entry) {
          const button = element('button', '', '#' + entry.id + ' ' + entry.title + (entry.category_title ? ' (' + entry.category_title + ')' : ''));
          button.type = 'button';
          button.addEventListener('click', function () {
            results.hidden = true;
            input.value = '';
            onPick(entry, role.value);
          });
          results.append(button);
        });
        if (results.children.length === 0) {
          results.append(element('div', 'p-2 text-muted', 'Nothing found (an entry cannot come from its own descendant).'));
        }
        results.hidden = false;
      }, 250);
    });
    wrap.append(element('span', 'text-muted', label), input);
    if (withRoles) {
      wrap.append(element('span', 'text-muted', 'as'), role);
    }
    wrap.append(results);
    return wrap;
  }

  async function detailsOf(id) {
    if (!detailsCache[id]) {
      const response = await fetch('lineage.php?details=' + id + kindQuery, { credentials: 'same-origin' });
      detailsCache[id] = response.ok ? await response.json() : null;
    }
    return detailsCache[id];
  }

  function strip() {
    const box = element('div', 'lineage-strip');
    const node = data.nodes.find(function (candidate) {
      return candidate.id === selected;
    }) || data.entry;
    if (node.state !== 'ok') {
      box.append(element('strong', '', node.title));
      box.append(element('span', 'text-muted', node.state === 'removed' ? ' This entry was deleted; the link is still there.' : ' You have no access to this entry.'));
    } else {
      const head = element('div', 'lineage-strip-head');
      const link = element('a', '', node.title);
      link.href = viewUrl(node.id);
      link.className = 'lineage-strip-title';
      head.append(link, element('span', 'text-muted', ' click the title or double click the box to open it'));
      box.append(head);
      const body = element('div', 'lineage-strip-body text-muted', 'Loading...');
      box.append(body);
      detailsOf(node.id).then(function (details) {
        body.textContent = '';
        if (!details) {
          body.textContent = 'The details could not be loaded.';
          return;
        }
        [['Type', details.type || '-']].concat(withRoles ? [['Location', details.places.length ? details.places.join('; ') : 'not stored']] : [], [['Notes', details.notes || '-']]).forEach(function (pair) {
          const line = element('div');
          line.append(element('span', 'lineage-strip-key', pair[0]), document.createTextNode(pair[1]));
          body.append(line);
        });
      });
    }
    const direct = data.parents.find(function (parent) {
      return parent.id === node.id;
    });
    const daughter = data.daughters.find(function (item) {
      return item.id === node.id;
    });
    const actions = element('div', 'lineage-strip-actions');
    if (direct && data.entry.canWrite) {
      const role = roleSelect(direct.role);
      role.addEventListener('change', function () {
        change('add', entryId, direct.id, role.value);
      });
      const remove = element('button', 'btn btn-sm btn-secondary', 'Remove parent');
      remove.type = 'button';
      remove.addEventListener('click', function () {
        selected = entryId;
        change('remove', entryId, direct.id);
      });
      if (withRoles) {
        actions.append(element('span', 'text-muted', 'Role'), role);
      }
      actions.append(remove);
    } else if (daughter && (daughter.canWrite || daughter.state !== 'ok')) {
      const remove = element('button', 'btn btn-sm btn-secondary', 'Remove this link');
      remove.type = 'button';
      remove.addEventListener('click', function () {
        selected = entryId;
        change('remove', daughter.id, entryId);
      });
      actions.append(remove);
    }
    box.append(actions);
    return box;
  }

  function graph() {
    const picture = G.layout(data.nodes, data.links, data.roles || {}, entryId, withRoles ? undefined : { showRoles: false });
    const scroller = element('div', 'lineage-graph');
    const canvas = svg('svg', { width: picture.width, height: picture.height, viewBox: '0 0 ' + picture.width + ' ' + picture.height, role: 'img', 'aria-label': 'Lineage graph' });
    canvas.setAttribute('class', 'lineage-svg');
    const defs = svg('defs');
    const marker = svg('marker', { id: 'lineageArrow', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' });
    marker.append(svg('path', { d: 'M0,0 L10,5 L0,10 z', class: 'lineage-arrow-head' }));
    defs.append(marker);
    canvas.append(defs);
    picture.edges.forEach(function (edge) {
      const middle = (edge.x1 + edge.x2) / 2;
      canvas.append(svg('path', { d: 'M' + edge.x1 + ',' + edge.y1 + ' C' + middle + ',' + edge.y1 + ' ' + middle + ',' + edge.y2 + ' ' + edge.x2 + ',' + edge.y2, class: 'lineage-edge', 'marker-end': 'url(#lineageArrow)' }));
    });
    picture.boxes.forEach(function (box) {
      const kind = box.id === entryId ? 'current' : box.node.state !== 'ok' ? box.node.state : box.level < 0 ? 'parent' : 'daughter';
      const group = svg('g', { class: 'lineage-box ' + kind + (box.id === selected ? ' selected' : ''), tabindex: '0', role: 'button', transform: 'translate(' + box.x + ',' + box.y + ')' });
      group.append(svg('title'));
      group.firstChild.textContent = box.node.title + (box.subtitle ? ' (' + box.subtitle + ')' : '') + ' - double click to open';
      group.append(svg('rect', { width: box.w, height: box.h, rx: 6 }));
      const title = svg('text', { x: 10, y: 20, class: 'lineage-box-title' });
      title.textContent = box.node.title.length > 22 ? box.node.title.slice(0, 21) + '…' : box.node.title;
      const sub = svg('text', { x: 10, y: 36, class: 'lineage-box-sub' });
      sub.textContent = (box.subtitle || '').length > 26 ? box.subtitle.slice(0, 25) + '…' : box.subtitle;
      group.append(title, sub);
      const choose = function () {
        selected = box.id;
        render();
      };
      group.addEventListener('click', choose);
      group.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          choose();
        }
      });
      group.addEventListener('dblclick', function () {
        if (box.node.state === 'ok') {
          window.location.href = viewUrl(box.id);
        }
      });
      canvas.append(group);
    });
    scroller.append(canvas);
    return scroller;
  }

  function descendantsList() {
    const wrap = element('div', 'lineage-list');
    if (data.descendants.length === 0) {
      wrap.append(element('p', 'text-muted mb-1', 'Nothing was made from this entry.'));
      return wrap;
    }
    const table = element('table', 'lineage-table');
    const head = element('tr');
    ['Generation', 'Entry', withRoles ? 'Module' : 'Category'].forEach(function (name) {
      head.append(element('th', '', name));
    });
    table.append(head);
    data.descendants.forEach(function (item) {
      const row = element('tr', item.state === 'ok' ? '' : 'lineage-gone');
      row.append(element('td', '', String(item.depth)));
      const cell = element('td');
      cell.style.paddingLeft = 0.5 + (item.depth - 1) * 1.1 + 'rem';
      if (item.state === 'ok') {
        const link = element('a', '', item.title);
        link.href = viewUrl(item.id);
        cell.append(link);
      } else {
        cell.append(document.createTextNode(item.title));
      }
      row.append(cell, element('td', 'text-muted', item.category));
      table.append(row);
    });
    wrap.append(table);
    if (data.descendantsTruncated) {
      wrap.append(element('p', 'text-muted mb-1', 'Only the first ' + data.descendants.length + ' are listed.'));
    }
    return wrap;
  }

  function render() {
    root.textContent = '';
    const canWrite = data.entry.canWrite;
    const bar = element('div', 'lineage-bar');
    const form = element('div', 'lineage-form');
    const open = function (label, makesLoop, child) {
      form.textContent = '';
      form.append(adder(label, makesLoop, function (entry, role) {
        const done = child ? change('add', entry.id, entryId, role) : change('add', entryId, entry.id, role);
        return done;
      }));
    };
    if (canWrite) {
      const add = element('button', 'btn btn-sm btn-secondary', 'Add parent');
      add.type = 'button';
      add.addEventListener('click', function () {
        open('Parent:', function (id) {
          return id === entryId || G.wouldCycle(data.links, entryId, id);
        }, false);
      });
      bar.append(add);
    }
    // a daughter is edited, not this entry: the server checks that the requester can edit it
    const addChild = element('button', 'btn btn-sm btn-secondary', 'Add daughter');
    addChild.type = 'button';
    addChild.addEventListener('click', function () {
      open('Daughter:', function (id) {
        return id === entryId || G.wouldCycle(data.links, id, entryId);
      }, true);
    });
    const list = element('button', 'btn btn-sm btn-secondary', listOpen ? 'Hide the list' : 'All descendants as a list');
    list.type = 'button';
    list.addEventListener('click', function () {
      listOpen = !listOpen;
      render();
    });
    bar.append(addChild, list);
    const message = element('p', 'lineage-message');
    root.append(graph(), strip(), bar, form, message);
    if (data.parents.length === 0) {
      root.append(element('p', 'text-muted mb-1', withRoles ? 'No parent yet: use Add parent to say what this entry was made from.' : 'No parent yet: use Add parent to say what this entry repeats, follows up or was made from.'));
    }
    if (listOpen) {
      root.append(descendantsList());
    }
  }

  load().catch(function (error) {
    root.textContent = error.message || String(error);
  });
})();
