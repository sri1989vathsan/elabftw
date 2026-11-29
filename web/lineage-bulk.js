/**
 * Database list: "Lineage from a sheet" (a pasted table or CSV of names becomes parent links) and "Lineage…" in the Actions on selected menu (src/ts/entities-expandable.ts calls window.LineageBulk.open(ids)). Add or remove a parent (or a daughter) for every selected entry at once, with a preview of
 * what will happen before anything is saved, and an Undo for what was just done. Fork-only file; the work is done by lineage-bulk.php.
 * Links that the choice does not name are never touched.
 */
(function () {
  'use strict';
  if (window.location.pathname.split('/').pop() !== 'registry.php') {
    return;
  }
  const ROLES = [['derived', 'Derived from'], ['backbone', 'Backbone'], ['insert', 'Insert'], ['primers', 'Primers'], ['template', 'Template'], ['other', 'Other']];
  // the first choice sends no role: an existing link keeps its role, a new one is "derived from"
  const ROLE_CHOICES = [['', 'Role: keep, or derived for new links']].concat(ROLES);
  const ACTIONS = [
    ['add-parent', 'Add a parent to all selected', 'Parent to add'],
    ['add-daughter', 'Add a daughter to all selected', 'Daughter to add (it gets every selected entry as a parent)'],
    ['remove-parent', 'Remove a parent from all selected', 'Parent to remove'],
    ['remove-daughter', 'Remove a daughter from all selected', 'Daughter to remove (every selected entry stops being its parent)'],
  ];
  const STATES = {
    new: ['New link', 'success'],
    role: ['Role changes', 'info'],
    exists: ['Already linked', 'muted'],
    remove: ['Will be removed', 'danger'],
    'not-linked': ['Not linked', 'muted'],
    blocked: ['Blocked', 'warning'],
    unresolved: ['Not matched', 'warning'],
  };
  const REASONS = {
    self: 'an entry cannot come from itself',
    loop: 'it would make an entry come from its own descendant',
    'cannot-edit': 'you cannot edit the entry that gets the link',
    'parent-hidden': 'you cannot read the parent',
    gone: 'the entry was removed',
  };

  const element = function (tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  };
  const csrf = function () {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') || '' : '';
  };
  const post = async function (body, url) {
    const response = await fetch(url || 'lineage-bulk.php', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrf() },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(function () {
      return { error: 'The server did not answer.' };
    });
    if (!response.ok) {
      throw new Error(data.error || 'Something went wrong.');
    }
    return data;
  };

  const style = element('style');
  style.textContent = [
    '.lb-overlay{position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:5vh 1rem}',
    '.lb-card{background:var(--bg,#fff);color:inherit;border-radius:8px;max-width:46rem;width:100%;padding:1.25rem;box-shadow:0 8px 30px rgba(0,0,0,.3)}',
    '.lb-row{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap;margin-bottom:.75rem}',
    '.lb-results{border:1px solid var(--lf-line,#ccc);border-radius:6px;max-height:12rem;overflow:auto;margin-top:.25rem}',
    '.lb-results button{display:block;width:100%;text-align:left;border:0;background:transparent;padding:.35rem .6rem;color:inherit}',
    '.lb-results button:hover{background:rgba(127,127,127,.15)}',
    '.lb-table{width:100%;font-size:.85rem;border-collapse:collapse}',
    '.lb-table td{padding:.25rem .4rem;border-top:1px solid var(--lf-line,#ddd);vertical-align:top}',
    '.lb-badge{display:inline-block;padding:.05rem .45rem;border-radius:6px;font-size:.75rem;white-space:nowrap}',
    '.lb-success{background:rgba(40,167,69,.18)}.lb-info{background:rgba(23,162,184,.18)}.lb-danger{background:rgba(220,53,69,.18)}.lb-warning{background:rgba(255,193,7,.25)}.lb-muted{background:rgba(127,127,127,.18)}',
    '.lb-scroll{max-height:45vh;overflow:auto;margin-bottom:.75rem}',
  ].join('\n');
  document.head.append(style);

  const table = function (data) {
    const wrap = element('div', 'lb-scroll');
    const t = element('table', 'lb-table');
    data.results.forEach(function (r) {
      const tr = element('tr');
      const what = element('td');
      what.append(element('span', '', (r.state === 'unresolved' ? r.childName + ' ← ' + r.parentName : r.childTitle + ' ← ' + r.parentTitle)));
      if (r.state === 'unresolved') {
        const name = r.side === 'child' ? r.childName : r.parentName;
        what.append(element('div', 'text-muted', r.reason === 'ambiguous'
          ? 'several entries are called “' + name + '”: ' + (r.candidates || []).slice(0, 6).join(', ') + ' (write #id in the sheet to pick one)'
          : '“' + name + '” matches no entry you can read'));
      } else if (r.state === 'blocked') {
        what.append(element('div', 'text-muted', REASONS[r.reason] || 'blocked'));
      } else if (r.state === 'role') {
        what.append(element('div', 'text-muted', r.from + ' → ' + r.role));
      } else if (r.role && r.role !== 'derived' && (r.state === 'new' || r.state === 'remove')) {
        what.append(element('div', 'text-muted', r.role));
      }
      const st = STATES[r.state] || [r.state, 'muted'];
      const badge = element('td');
      badge.append(element('span', 'lb-badge lb-' + st[1], st[0]));
      tr.append(what, badge);
      t.append(tr);
    });
    wrap.append(t);
    return wrap;
  };
  const summary = function (counts) {
    return Object.keys(counts).map(function (key) {
      return counts[key] + ' ' + (key === 'new' && counts[key] !== 1 ? 'new links' : (STATES[key] ? STATES[key][0].toLowerCase() : key));
    }).join(' · ');
  };

  const open = function (given) {
    const ids = (Array.isArray(given) ? given : []).map(Number).filter(function (id) {
      return id > 0;
    });
    if (ids.length === 0) {
      return;
    }
    const overlay = element('div', 'lb-overlay');
    const card = element('div', 'lb-card');
    overlay.append(card);
    const close = function () {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = function (event) {
      if (event.key === 'Escape') {
        close();
      }
    };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('mousedown', function (event) {
      if (event.target === overlay) {
        close();
      }
    });
    card.append(element('h4', 'mb-3', 'Lineage for ' + ids.length + ' selected ' + (ids.length === 1 ? 'entry' : 'entries')));

    const actionRow = element('div', 'lb-row');
    const action = element('select', 'form-control w-auto');
    action.setAttribute('aria-label', 'What to do');
    ACTIONS.forEach(function (a) {
      const option = element('option', '', a[1]);
      option.value = a[0];
      action.append(option);
    });
    const role = element('select', 'form-control w-auto');
    role.setAttribute('aria-label', 'Role of the link');
    ROLE_CHOICES.forEach(function (r) {
      const option = element('option', '', r[1]);
      option.value = r[0];
      role.append(option);
    });
    actionRow.append(action, role);

    const pickLabel = element('div', 'mb-1');
    const search = element('input', 'form-control');
    search.type = 'search';
    search.placeholder = 'Search an entry by name…';
    search.autocomplete = 'off';
    const results = element('div', 'lb-results');
    results.hidden = true;
    const chosen = element('div', 'lb-row mt-2');
    let other = null;

    const out = element('div');
    const buttons = element('div', 'lb-row justify-content-end mt-3');
    const cancel = element('button', 'btn btn-secondary', 'Close');
    cancel.type = 'button';
    cancel.addEventListener('click', close);
    const previewButton = element('button', 'btn btn-primary', 'Preview');
    previewButton.type = 'button';
    buttons.append(cancel, previewButton);

    const syncAction = function () {
      const a = ACTIONS.find(function (x) {
        return x[0] === action.value;
      });
      pickLabel.textContent = a[2];
      role.hidden = !action.value.startsWith('add');
      out.textContent = '';
    };
    action.addEventListener('change', syncAction);
    role.addEventListener('change', function () {
      out.textContent = '';
    });
    syncAction();

    const setOther = function (entry) {
      other = entry;
      chosen.textContent = '';
      if (entry) {
        chosen.append(element('strong', '', '#' + entry.id + ' ' + entry.title));
        const clear = element('button', 'btn btn-sm btn-secondary', 'Change');
        clear.type = 'button';
        clear.addEventListener('click', function () {
          setOther(null);
          search.focus();
        });
        chosen.append(clear);
      }
      search.hidden = Boolean(entry);
      out.textContent = '';
    };
    let timer = 0;
    search.addEventListener('input', function () {
      window.clearTimeout(timer);
      const term = search.value.trim();
      if (term.length < 2) {
        results.hidden = true;
        return;
      }
      timer = window.setTimeout(async function () {
        const response = await fetch('registry-links.php?search=' + encodeURIComponent(term), { credentials: 'same-origin' });
        const entries = response.ok ? ((await response.json()).entries || []) : [];
        results.textContent = '';
        entries.slice(0, 15).forEach(function (entry) {
          const b = element('button', '', '#' + entry.id + ' ' + entry.title + (entry.module ? ' (' + entry.module + ')' : ''));
          b.type = 'button';
          b.addEventListener('click', function () {
            results.hidden = true;
            search.value = '';
            setOther({ id: Number(entry.id), title: entry.title });
          });
          results.append(b);
        });
        if (entries.length === 0) {
          results.append(element('div', 'p-2 text-muted', 'Nothing found.'));
        }
        results.hidden = false;
      }, 250);
    });

    const request = function (mode) {
      return {
        mode: mode,
        action: action.value,
        ids: ids,
        other: other ? other.id : 0,
        role: action.value.startsWith('add') ? role.value : '',
      };
    };
    const showError = function (message) {
      out.textContent = '';
      out.append(element('div', 'alert alert-danger', message));
    };

    previewButton.addEventListener('click', async function () {
      if (!other) {
        showError('Pick an entry first.');
        return;
      }
      previewButton.disabled = true;
      try {
        const data = await post(request('preview'));
        out.textContent = '';
        out.append(element('p', 'mb-2', 'Nothing is saved yet. ' + summary(data.counts) + '.'), table(data));
        const changes = (data.counts.new || 0) + (data.counts.role || 0) + (data.counts.remove || 0);
        const apply = element('button', 'btn btn-primary', changes === 0 ? 'Nothing to do' : 'Apply ' + changes + ' ' + (changes === 1 ? 'change' : 'changes'));
        apply.type = 'button';
        apply.disabled = changes === 0;
        apply.addEventListener('click', async function () {
          apply.disabled = true;
          try {
            const done = await post(request('apply'));
            out.textContent = '';
            out.append(element('p', 'mb-2', 'Done. ' + summary(done.counts) + '.'), table(done));
            const undo = element('button', 'btn btn-secondary', 'Undo');
            undo.type = 'button';
            undo.addEventListener('click', async function () {
              undo.disabled = true;
              try {
                const back = await post({ mode: 'undo', pairs: done.undo });
                out.textContent = '';
                out.append(element('p', 'mb-2', 'Undone. ' + summary(back.counts) + '.'));
              } catch (error) {
                showError(error.message);
              }
            });
            if (done.undo.length > 0) {
              buttons.insertBefore(undo, cancel);
            }
            previewButton.hidden = true;
          } catch (error) {
            showError(error.message);
          }
        });
        out.append(apply);
      } catch (error) {
        showError(error.message);
      } finally {
        previewButton.disabled = false;
      }
    });

    card.append(actionRow, pickLabel, search, results, chosen, out, buttons);
    document.body.append(overlay);
    search.focus();
  };

  // a pasted table or a CSV / TSV file as rows of cells (quotes, the separator found in the first line: tab, semicolon or comma)
  const parseTable = function (text) {
    const first = text.split(/\r?\n/).find(function (line) {
      return line.trim() !== '';
    }) || '';
    const sep = ['\t', ';', ','].map(function (c) {
      return [c, first.split(c).length];
    }).sort(function (a, b) {
      return b[1] - a[1];
    })[0][0];
    const rows = [];
    let row = [];
    let value = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') {
          value += '"';
          i++;
        } else if (ch === '"') {
          quoted = false;
        } else {
          value += ch;
        }
      } else if (ch === '"' && value === '') {
        quoted = true;
      } else if (ch === sep) {
        row.push(value);
        value = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') {
          i++;
        }
        row.push(value);
        rows.push(row);
        row = [];
        value = '';
      } else {
        value += ch;
      }
    }
    if (value !== '' || row.length > 0) {
      row.push(value);
      rows.push(row);
    }
    return rows.filter(function (r) {
      return r.some(function (v) {
        return v.trim() !== '';
      });
    });
  };

  const openSheet = function () {
    const overlay = element('div', 'lb-overlay');
    const card = element('div', 'lb-card');
    overlay.append(card);
    const close = function () {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = function (event) {
      if (event.key === 'Escape') {
        close();
      }
    };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('mousedown', function (event) {
      if (event.target === overlay) {
        close();
      }
    });
    card.append(element('h4', 'mb-2', 'Lineage from a sheet'));
    card.append(element('p', 'small text-muted', 'Paste a table from Excel, or choose a CSV file. One column names the entry, another what it comes from; several parents in a cell are separated by ; or ,. Entries are found by their title (write #123 to name one exactly). Entries that do not exist yet are not made here: import them first. Links the sheet does not mention are left alone.'));
    const paste = element('textarea', 'form-control mb-2');
    paste.rows = 5;
    paste.placeholder = 'Entry\tDerived from\npX330-sgGFP\tpX330\nHEK293-GFPko\tHEK293T; pX330-sgGFP';
    paste.setAttribute('aria-label', 'Paste the table here');
    const file = element('input', 'form-control-file mb-2');
    file.type = 'file';
    file.accept = '.csv,.tsv,.txt,text/csv,text/plain';
    const setup = element('div');
    const out = element('div');
    const buttons = element('div', 'lb-row justify-content-end mt-3');
    const cancel = element('button', 'btn btn-secondary', 'Close');
    cancel.type = 'button';
    cancel.addEventListener('click', close);
    const previewButton = element('button', 'btn btn-primary', 'Preview');
    previewButton.type = 'button';
    previewButton.hidden = true;
    buttons.append(cancel, previewButton);

    let table2 = [];
    let heading = null;
    const roles = [];
    let role = null;
    let moduleSelect = null;
    const showError = function (message) {
      out.textContent = '';
      out.append(element('div', 'alert alert-danger', message));
    };
    const build = function () {
      setup.textContent = '';
      out.textContent = '';
      table2 = parseTable(paste.value);
      previewButton.hidden = table2.length === 0;
      if (table2.length === 0) {
        return;
      }
      const width = Math.max.apply(null, table2.map(function (r) {
        return r.length;
      }));
      const looksLikeHeading = table2[0].some(function (c) {
        return /name|title|entry|parent|derived|from|origin/i.test(c);
      });
      heading = element('input');
      heading.type = 'checkbox';
      heading.checked = looksLikeHeading;
      const headingLabel = element('label', 'mr-3');
      headingLabel.append(heading, document.createTextNode(' The first row is a heading'));
      const options = element('div', 'lb-row');
      options.append(headingLabel);
      role = element('select', 'form-control w-auto');
      role.setAttribute('aria-label', 'Role of the links');
      ROLE_CHOICES.forEach(function (r) {
        const option = element('option', '', r[1]);
        option.value = r[0];
        role.append(option);
      });
      moduleSelect = element('select', 'form-control w-auto');
      moduleSelect.setAttribute('aria-label', 'Only entries of this module');
      const any = element('option', '', 'Entries of any module');
      any.value = '0';
      moduleSelect.append(any);
      fetch('registry-modules.php', { credentials: 'same-origin' }).then(function (r) {
        return r.json();
      }).then(function (d) {
        (d.modules || []).forEach(function (m) {
          const option = element('option', '', 'Only ' + m.title);
          option.value = String(m.id);
          moduleSelect.append(option);
        });
      }).catch(function () {
        // without the list every module is searched
      });
      options.append(role, moduleSelect);
      setup.append(options);
      const grid = element('table', 'lb-table mb-2');
      const head = element('tr');
      roles.length = 0;
      for (let c = 0; c < width; c++) {
        const th = element('td');
        const pick = element('select', 'form-control form-control-sm');
        pick.setAttribute('aria-label', 'What column ' + (c + 1) + ' is');
        [['entry', 'Entry'], ['parent', 'Parent'], ['ignore', 'Ignore']].forEach(function (x) {
          const option = element('option', '', x[1]);
          option.value = x[0];
          pick.append(option);
        });
        const label = looksLikeHeading ? String(table2[0][c] || '') : '';
        pick.value = c === 0 ? 'entry' : (/note|comment|descr|position|box|location/i.test(label) ? 'ignore' : 'parent');
        pick.addEventListener('change', function () {
          out.textContent = '';
        });
        roles.push(pick);
        th.append(pick);
        head.append(th);
      }
      grid.append(head);
      table2.slice(0, 5).forEach(function (r, i) {
        const tr = element('tr');
        for (let c = 0; c < width; c++) {
          tr.append(element('td', i === 0 && looksLikeHeading ? 'font-weight-bold' : '', String(r[c] || '')));
        }
        grid.append(tr);
      });
      const more = table2.length > 5 ? element('div', 'small text-muted', table2.length + ' rows in all') : null;
      const wrap = element('div', 'lb-scroll');
      wrap.append(grid);
      setup.append(wrap);
      if (more) {
        setup.append(more);
      }
    };
    paste.addEventListener('input', build);
    file.addEventListener('change', function () {
      const f = file.files && file.files[0];
      if (!f) {
        return;
      }
      f.text().then(function (text) {
        paste.value = text;
        build();
      });
    });

    const payload = function (mode) {
      const start = heading && heading.checked ? 1 : 0;
      const entryCol = roles.findIndex(function (r) {
        return r.value === 'entry';
      });
      const rows = table2.slice(start).map(function (r) {
        const parents = [];
        roles.forEach(function (pick, c) {
          if (pick.value === 'parent') {
            String(r[c] || '').split(/[;,|]/).forEach(function (name) {
              if (name.trim() !== '') {
                parents.push(name.trim());
              }
            });
          }
        });
        return { child: entryCol >= 0 ? String(r[entryCol] || '').trim() : '', parents: parents };
      });
      return { mode: mode, rows: rows, role: role.value, category: Number(moduleSelect.value) || 0 };
    };
    previewButton.addEventListener('click', async function () {
      if (!roles.some(function (r) {
        return r.value === 'entry';
      }) || !roles.some(function (r) {
        return r.value === 'parent';
      })) {
        showError('Mark one column as Entry and at least one as Parent.');
        return;
      }
      previewButton.disabled = true;
      try {
        const data = await post(payload('preview'), 'lineage-sheet.php');
        out.textContent = '';
        out.append(element('p', 'mb-2', 'Nothing is saved yet. ' + summary(data.counts) + '.'), table(data));
        const changes = (data.counts.new || 0) + (data.counts.role || 0);
        const apply = element('button', 'btn btn-primary', changes === 0 ? 'Nothing to do' : 'Apply ' + changes + ' ' + (changes === 1 ? 'change' : 'changes'));
        apply.type = 'button';
        apply.disabled = changes === 0;
        apply.addEventListener('click', async function () {
          apply.disabled = true;
          try {
            const done = await post(payload('apply'), 'lineage-sheet.php');
            out.textContent = '';
            out.append(element('p', 'mb-2', 'Done. ' + summary(done.counts) + '.'), table(done));
            if (done.undo.length > 0) {
              const undo = element('button', 'btn btn-secondary', 'Undo');
              undo.type = 'button';
              undo.addEventListener('click', async function () {
                undo.disabled = true;
                try {
                  const back = await post({ mode: 'undo', pairs: done.undo });
                  out.textContent = '';
                  out.append(element('p', 'mb-2', 'Undone. ' + summary(back.counts) + '.'));
                } catch (error) {
                  showError(error.message);
                }
              });
              buttons.insertBefore(undo, cancel);
            }
            previewButton.hidden = true;
          } catch (error) {
            showError(error.message);
          }
        });
        out.append(apply);
      } catch (error) {
        showError(error.message);
      } finally {
        previewButton.disabled = false;
      }
    });

    card.append(paste, file, setup, out, buttons);
    document.body.append(overlay);
    paste.focus();
  };

  window.LineageBulk = { open: open, openSheet: openSheet };

}());
