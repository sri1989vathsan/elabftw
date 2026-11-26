/**
 * The plain logic of the Lineage tab, no page and no network (checked without a stack by tests/manual/lineage-graph-check.js):
 * the generation of every entry of the family, the loop check, the place of the boxes and arrows, and the table text of a query result.
 * A link is [daughter, parent]; "roles" maps "daughter-parent" to the role of the parent (a link with none is "derived").
 */
(function (root) {
  'use strict';

  const ROLE_LABELS = { backbone: 'Backbone', insert: 'Insert', primers: 'Primers', template: 'Template', derived: 'Derived from', other: 'Other' };
  const ROLE_ORDER = ['backbone', 'insert', 'primers', 'template', 'derived', 'other'];

  // the generation of every entry reached from the selected one: parents above it are negative, daughters positive
  function levels(links, entryId) {
    const level = {};
    level[entryId] = 0;
    const queue = [entryId];
    while (queue.length > 0) {
      const current = queue.shift();
      links.forEach(function (link) {
        const daughter = link[0];
        const parent = link[1];
        if (daughter === current && level[parent] === undefined) {
          level[parent] = level[current] - 1;
          queue.push(parent);
        }
        if (parent === current && level[daughter] === undefined) {
          level[daughter] = level[current] + 1;
          queue.push(daughter);
        }
      });
    }
    return level;
  }

  // would "child comes from parent" make an entry its own ancestor (the server checks again, with all the data)
  function wouldCycle(links, child, parent) {
    if (child === parent) {
      return true;
    }
    const seen = {};
    seen[child] = true;
    const queue = [child];
    while (queue.length > 0) {
      const current = queue.shift();
      for (let i = 0; i < links.length; i++) {
        if (links[i][1] === current && !seen[links[i][0]]) {
          if (links[i][0] === parent) {
            return true;
          }
          seen[links[i][0]] = true;
          queue.push(links[i][0]);
        }
      }
    }
    return false;
  }

  /**
   * One column per generation, left to right from the oldest parents to the youngest daughters, the boxes of a column centred on the tallest one.
   * @returns {{width: number, height: number, boxes: object[], edges: object[]}} a box has id, x, y, w, h, level and subtitle; an edge goes from the right
   *          side of the parent to the left side of the daughter
   */
  function layout(nodes, links, roles, entryId, options) {
    const o = Object.assign({ boxWidth: 168, boxHeight: 46, gapX: 64, gapY: 14, pad: 6 }, options || {});
    const level = levels(links, entryId);
    const columns = {};
    nodes.forEach(function (node) {
      if (level[node.id] !== undefined) {
        (columns[level[node.id]] = columns[level[node.id]] || []).push(node);
      }
    });
    const keys = Object.keys(columns).map(Number).sort(function (a, b) {
      return a - b;
    });
    const roleOf = function (node) {
      // the role this entry plays for the one it is a parent of, on the way to the selected entry
      const link = links.find(function (l) {
        return l[1] === node.id && level[l[0]] === level[node.id] + 1;
      });
      return link ? (roles[link[0] + '-' + link[1]] || 'derived') : 'derived';
    };
    keys.forEach(function (key) {
      columns[key].sort(function (a, b) {
        if (key < 0) {
          return ROLE_ORDER.indexOf(roleOf(a)) - ROLE_ORDER.indexOf(roleOf(b)) || String(a.title).localeCompare(String(b.title));
        }
        return String(a.title).localeCompare(String(b.title)) || a.id - b.id;
      });
    });
    const tallest = Math.max.apply(null, keys.map(function (key) {
      return columns[key].length;
    }).concat([1]));
    const height = tallest * o.boxHeight + (tallest - 1) * o.gapY + o.pad * 2;
    const boxes = [];
    const byId = {};
    keys.forEach(function (key, index) {
      const count = columns[key].length;
      const top = o.pad + ((tallest - count) * (o.boxHeight + o.gapY)) / 2;
      columns[key].forEach(function (node, row) {
        const box = {
          id: node.id,
          node: node,
          level: key,
          x: o.pad + index * (o.boxWidth + o.gapX),
          y: top + row * (o.boxHeight + o.gapY),
          w: o.boxWidth,
          h: o.boxHeight,
          subtitle: key < 0 && o.showRoles !== false ? ROLE_LABELS[roleOf(node)] : (node.state === 'removed' ? 'removed' : node.state === 'hidden' ? 'no access' : node.category || ''),
        };
        boxes.push(box);
        byId[node.id] = box;
      });
    });
    const edges = [];
    links.forEach(function (link) {
      const daughter = byId[link[0]];
      const parent = byId[link[1]];
      if (daughter && parent) {
        edges.push({ from: parent.id, to: daughter.id, x1: parent.x + parent.w, y1: parent.y + parent.h / 2, x2: daughter.x, y2: daughter.y + daughter.h / 2 });
      }
    });
    return { width: keys.length * o.boxWidth + (keys.length - 1) * o.gapX + o.pad * 2, height: height, boxes: boxes, edges: edges };
  }

  // the rows of a query result as text a spreadsheet takes: tab separated (copy) or comma separated with quotes (CSV)
  function tableText(rows, separator) {
    const head = ['Title', 'Module', 'Depth', 'Via role', 'Path'];
    const cell = function (value) {
      const text = String(value === null || value === undefined ? '' : value);
      return separator === ',' ? '"' + text.replace(/"/g, '""') + '"' : text.replace(/[\t\r\n]+/g, ' ');
    };
    const lines = [head.map(cell).join(separator)];
    rows.forEach(function (row) {
      lines.push([row.title, row.module, row.depth, ROLE_LABELS[row.role] || row.role, row.path.map(function (step) {
        return step.title;
      }).join(' > ')].map(cell).join(separator));
    });
    return lines.join('\n');
  }

  const api = { ROLE_LABELS: ROLE_LABELS, ROLE_ORDER: ROLE_ORDER, levels: levels, wouldCycle: wouldCycle, layout: layout, tableText: tableText };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.LineageGraph = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
