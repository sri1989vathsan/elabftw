/**
 * The label printing dialog: the item "Print label" of the Tools menu of the top bar (on every page; head.html) that opens a dialog to print labels on the label
 * printer of the lab (label-print.php): any text with {variables} and one label per row of a pasted spreadsheet table, line formats, a preview with
 * draggable margins and a test pattern. The sizes and the printer are set by admins in the Labels tab of the Admin panel (label-formats.js). Other scripts can
 * open the same dialog for an entry with window.dispatchEvent(new CustomEvent('registry:print-label', { detail: { id, title } })). Needs nothing else.
 */
(function () {
  'use strict';
  // loaded by the footer on every page; once is enough
  if (window.__labelDialogLoaded) {
    return;
  }
  window.__labelDialogLoaded = true;
  if (!document.querySelector('link[href^="planned.css"]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'planned.css?v=' + Math.floor(Date.now() / 300000);
    document.head.append(link);
  }
  const token = function () {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.content : (document.body.dataset.csrf || '');
  };
  // the rules for mixed styles in a line (label-markup.js, loaded by the footer); without it every line is plain text
  const markup = function () {
    return window.labelMarkup || { parse: function (t) { return { plain: String(t) }; }, escapeValue: function (v) { return String(v); } };
  };
  const element = function (tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text) {
      node.textContent = text;
    }
    return node;
  };
  // a label of any text, on any of the label sizes that exist: the item "Print label" of the Tools menu (head.html). One delegated listener, so the
  // copy of the item in the More menu of a narrow window works too. On the page of an entry, the title of the entry is put in the text.
  document.addEventListener('click', function (event) {
    const item = event.target instanceof Element ? event.target.closest('[data-print-label-open]') : null;
    if (!item) {
      return;
    }
    event.preventDefault();
    const heading = document.getElementById('documentTitle');
    const prefill = heading ? heading.textContent.trim().slice(0, 200) : '';
    window.dispatchEvent(new CustomEvent('registry:print-label', { detail: { generic: true, title: '', prefill: prefill } }));
  });

  // the print button of a row: the label of the entry is printed on the label printer of the lab (see label-print.php)
  window.addEventListener('registry:print-label', function (event) {
    const entry = event.detail;
    const back = element('div', 'planned-backdrop');
    const box = element('div', 'planned-dialog');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    // many options: the dialog is wider and scrolls when the window is low
    box.style.maxWidth = '36rem';
    box.style.maxHeight = '92vh';
    box.style.overflowY = 'auto';
    const heading = element('h5', '', entry.generic ? 'Print a label' : 'Print a label for ' + entry.title);
    // small "i" like the ones of the other pages: opens the guide cards of this area (Others: Print a label, Feedback, Announcements) in a new tab
    const guide = element('a', 'btn btn-link guide-info-btn p-0 ml-1');
    guide.href = 'whats-new.php?area=Others';
    guide.target = '_blank';
    guide.rel = 'noopener';
    guide.title = 'About printing labels in the guide';
    guide.setAttribute('aria-label', 'About printing labels in the guide');
    guide.append(element('i', 'fas fa-circle-info'));
    heading.append(guide);
    box.append(heading);
    const label = element('label', 'd-block');
    label.append(element('span', 'd-block small text-muted', 'Copies'));
    const copies = element('input', 'form-control form-control-sm');
    copies.type = 'number';
    copies.min = '1';
    copies.max = '100';
    copies.value = '1';
    label.append(copies);
    box.append(label);
    // the label has the ID and the title of the entry; text typed here is added below them, one line each
    // the preview: a visible bordered panel (inline styles, so no stylesheet can hide it), above the buttons
    const preview = element('div', 'small');
    preview.style.cssText = 'border:1px solid #888;border-radius:6px;padding:0.5rem;margin:0 0 0.6rem;min-height:4.5rem;background:rgba(128,128,128,0.08)';
    preview.textContent = 'Preview…';
    box.append(preview);
    // margins (mm) dragged in the preview for this label; null = those of the format
    let edited = null;
    // free placement (label-layout.php): each text a box dragged anywhere in the preview; off = the stacked lines of before
    const freeState = { on: false, boxes: [], formats: [], body: null, target: null };
    const customLabel = element('label', 'd-block');
    customLabel.append(element('span', 'd-block small text-muted', entry.generic ? 'Text of the label (one line each, up to 8). Write {name} where a value changes: it becomes an input' : 'Extra text on the label (optional, one line each)'));
    const custom = element('textarea', 'form-control form-control-sm');
    custom.rows = entry.generic ? 5 : 3;
    custom.maxLength = entry.generic ? 1000 : 400;
    customLabel.append(custom);
    const customField = custom;
    // mixed styles inside one line: select a piece of the text and click B, I, A+ or A-; this only puts the markers (label-markup.js) around it
    const markupBar = element('div', 'mb-2');
    markupBar.dataset.labelMarkupBar = '1';
    const wrapSelection = function (open, close) {
      // the text being written: the text box, or the text of a placed box (free placement)
      const custom = freeState.target && freeState.target.isConnected ? freeState.target : customField;
      const value = custom.value;
      const from = custom.selectionStart === undefined ? value.length : custom.selectionStart;
      const to = custom.selectionEnd === undefined ? from : custom.selectionEnd;
      const chosen = value.slice(from, to);
      // a single * is the italic marker, not the start of a bold one
      const isOpen = function (text) { return text.startsWith(open) && !(open === '*' && text.startsWith('**')); };
      let next;
      let start;
      let end;
      if (chosen.length >= open.length + close.length && isOpen(chosen) && chosen.endsWith(close)) {
        // the selection already has these markers: they come off
        const inner = chosen.slice(open.length, chosen.length - close.length);
        next = value.slice(0, from) + inner + value.slice(to);
        start = from;
        end = from + inner.length;
      } else if (value.slice(Math.max(0, from - open.length), from) === open && value.slice(to, to + close.length) === close && !(open === '*' && value.slice(from - 2, from) === '**')) {
        next = value.slice(0, from - open.length) + chosen + value.slice(to + close.length);
        start = from - open.length;
        end = start + chosen.length;
      } else {
        next = value.slice(0, from) + open + chosen + close + value.slice(to);
        start = from + open.length;
        end = start + chosen.length;
      }
      custom.value = next;
      custom.focus();
      custom.setSelectionRange(start, end);
      custom.dispatchEvent(new Event('input'));
    };
    [['B', '**', '**', 'Bold: select part of a line, then click (or type ** around it)', 'font-weight:bold;min-width:2rem'],
      ['I', '*', '*', 'Italic: select part of a line, then click (or type * around it)', 'font-style:italic;min-width:2rem'],
      ['A+', '[big]', '[/big]', 'Bigger: select part of a line, then click (or type [big]...[/big], 1.4 times the size of the line)', 'min-width:2rem'],
      ['A\u2212', '[small]', '[/small]', 'Smaller: select part of a line, then click (or type [small]...[/small], 0.7 times the size of the line)', 'min-width:2rem']].forEach(function (b) {
      const button = element('button', 'btn btn-sm btn-outline-secondary mr-1', b[0]);
      button.type = 'button';
      button.title = b[3];
      button.style.cssText = b[4];
      // the click must not take the selection away from the text
      button.addEventListener('mousedown', function (event) {
        event.preventDefault();
      });
      button.addEventListener('click', function () {
        wrapSelection(b[1], b[2]);
      });
      markupBar.append(button);
    });
    markupBar.append(element('span', 'small text-muted', 'Different styles in one line: select a part, then B, I, A+ (bigger), A\u2212 (smaller)'));
    const variablesBox = element('div', 'mb-2');
    // formatting of each line of the text: a size (mm), bold, italic, and left / centre / right; kept by the number of the line
    const styleBox = element('div', 'mb-2');
    const tableBox = element('div', 'mb-2');
    box.append(customLabel, markupBar, styleBox, tableBox, variablesBox);
    if (entry.prefill) {
      custom.value = entry.prefill;
    }
    // the format of the label: the sizes the admins have made
    const formatLabel = element('label', 'd-block');
    formatLabel.append(element('span', 'd-block small text-muted', 'Label format'));
    const format = element('select', 'form-control form-control-sm');
    formatLabel.append(format);
    box.insertBefore(formatLabel, label);
    // a generic label: the size of the text can be chosen (mm); it is made smaller by itself when the lines do not fit
    const fontSize = element('input', 'form-control form-control-sm');
    fontSize.type = 'number';
    fontSize.min = '1';
    fontSize.max = '20';
    fontSize.step = '0.1';
    fontSize.placeholder = 'of the format';
    if (entry.generic) {
      const fontLabel = element('label', 'd-block');
      fontLabel.append(element('span', 'd-block small text-muted', 'Text size (mm, empty = that of the format)'), fontSize);
      box.insertBefore(fontLabel, label);
      fontSize.addEventListener('input', function () {
        window.clearTimeout(fontSize.timer);
        fontSize.timer = window.setTimeout(showPreview, 400);
      });
    }
    fetch('label-print.php', { credentials: 'same-origin' }).then(function (response) {
      return response.json();
    }).then(function (body) {
      freeState.formats = body.formats;
      body.formats.forEach(function (f) {
        const option = element('option', '', f.name + ' (' + f.width_mm + ' x ' + f.height_mm + ' mm)');
        option.value = String(f.id);
        option.selected = Number(f.is_default) === 1;
        format.append(option);
      });
      useFormatLayout();
      showPreview();
    }).catch(function () {
      // the default format is used
    });
    format.addEventListener('change', function () {
      edited = null;
      useFormatLayout();
      showPreview();
    });
    // variables: {name} in the text of a generic label become inputs; each row of values is one label
    const rows = [{}];
    const names = function () {
      const found = [];
      ((freeState.on ? freeState.boxes.map(function (b) { return b.text; }).join('\n') : custom.value).match(/\{[^{}]+\}/g) || []).forEach(function (m) {
        const n = m.slice(1, -1).trim();
        if (n !== '' && found.indexOf(n) < 0) {
          found.push(n);
        }
      });
      return found;
    };
    const filled = function (row, text) {
      return (text === undefined ? custom.value : text).replace(/\{([^{}]+)\}/g, function (m, n) {
        // a * or [ in a value is text, not a marker of label-markup.js
        return row[n.trim()] !== undefined ? markup().escapeValue(row[n.trim()]) : '';
      });
    };
    const renderVariables = function () {
      variablesBox.textContent = '';
      const list = names();
      if (!entry.generic || list.length === 0) {
        return;
      }
      const table = element('table', 'table table-sm mb-1');
      const head = element('tr');
      list.forEach(function (n) {
        head.append(element('th', 'small', n));
      });
      head.append(element('th'));
      table.append(head);
      rows.forEach(function (row, index) {
        if (index >= 30) {
          return;
        }
        const tr = element('tr');
        list.forEach(function (n) {
          const td = element('td');
          const input = element('input', 'form-control form-control-sm');
          input.type = 'text';
          input.value = row[n] || '';
          input.addEventListener('input', function () {
            row[n] = input.value;
            window.clearTimeout(input.timer);
            input.timer = window.setTimeout(showPreview, 400);
          });
          // a table pasted from a spreadsheet fills the cells from here: a row of the table is a label
          input.addEventListener('paste', function (event) {
            const text = (event.clipboardData || window.clipboardData).getData('text');
            if (text.indexOf('\t') < 0 && text.indexOf('\n') < 0) {
              return;
            }
            event.preventDefault();
            const pasted = text.replace(/\r/g, '').replace(/\n$/, '').split('\n').map(function (line) {
              return line.split('\t');
            });
            pasted.forEach(function (cells, r) {
              while (rows.length <= index + r) {
                rows.push({});
              }
              cells.forEach(function (cell, c) {
                if (list[list.indexOf(n) + c] !== undefined) {
                  rows[index + r][list[list.indexOf(n) + c]] = cell.trim();
                }
              });
            });
            renderVariables();
            showPreview();
          });
          td.append(input);
          tr.append(td);
        });
        const del = element('button', 'btn btn-outline-secondary btn-sm', '\u00d7');
        del.type = 'button';
        del.title = 'Remove this label';
        del.disabled = rows.length === 1;
        del.addEventListener('click', function () {
          rows.splice(index, 1);
          renderVariables();
          showPreview();
        });
        const last = element('td');
        last.append(del);
        tr.append(last);
        table.append(tr);
      });
      const add = element('button', 'btn btn-outline-secondary btn-sm', 'Add a label with other values');
      add.type = 'button';
      add.addEventListener('click', function () {
        rows.push(Object.assign({}, rows[rows.length - 1]));
        renderVariables();
      });
      variablesBox.append(table, add, element('div', 'small text-muted', rows.length + (rows.length === 1 ? ' label' : ' labels') + ' of ' + copies.value + ' copies each; the preview shows the first' + (rows.length > 30 ? ' (the first 30 are listed here, all are printed)' : '') + '.'));
    };
    const maxLines = entry.generic ? 8 : 4;
    const styles = [];
    const changedStyle = function () {
      window.clearTimeout(styleBox.timer);
      styleBox.timer = window.setTimeout(showPreview, 300);
    };
    const renderStyles = function () {
      styleBox.textContent = '';
      const texts = custom.value.split('\n').slice(0, maxLines);
      if (!texts.some(function (t) { return t.trim() !== ''; })) {
        return;
      }
      styleBox.append(element('div', 'small text-muted mb-1', 'Format each line: size (mm), bold, italic, left / centre / right'));
      texts.forEach(function (text, index) {
        if (text.trim() === '') {
          return;
        }
        const st = styles[index] || (styles[index] = {});
        const row = element('div', 'd-flex align-items-center mb-1');
        // the name of the row is the text as it is read, without the markers of mixed styles
        const shown = markup().parse(text.trim()).plain;
        const name = element('span', 'small text-truncate mr-2', shown);
        name.style.flex = 'none';
        name.style.width = '8rem';
        name.title = shown;
        const size = element('input', 'form-control form-control-sm mr-2');
        size.type = 'number';
        size.min = '1';
        size.max = '20';
        size.step = '0.1';
        size.placeholder = 'size';
        size.title = 'Text size of this line in mm (empty = the size of the label)';
        size.style.width = '4.8rem';
        size.style.flex = 'none';
        size.value = st.size_mm ? String(st.size_mm) : '';
        size.addEventListener('input', function () {
          st.size_mm = size.value === '' ? 0 : Number(size.value);
          changedStyle();
        });
        row.append(name, size);
        const flag = function (key, content, title, css) {
          const button = element('button', 'btn btn-sm btn-outline-secondary mr-1' + (st[key] ? ' active' : ''));
          button.type = 'button';
          button.title = title;
          button.setAttribute('aria-pressed', st[key] ? 'true' : 'false');
          button.style.cssText = css;
          button.textContent = content;
          button.addEventListener('click', function () {
            st[key] = !st[key];
            button.classList.toggle('active', st[key]);
            button.setAttribute('aria-pressed', st[key] ? 'true' : 'false');
            changedStyle();
          });
          return button;
        };
        row.append(flag('bold', 'B', 'Bold', 'font-weight:bold;min-width:2rem'), flag('italic', 'I', 'Italic', 'font-style:italic;min-width:2rem'));
        const aligns = [];
        [['left', 'fa-align-left', 'Left'], ['center', 'fa-align-center', 'Centre'], ['right', 'fa-align-right', 'Right']].forEach(function (a) {
          const button = element('button', 'btn btn-sm btn-outline-secondary' + ((st.align || 'left') === a[0] ? ' active' : ''));
          button.type = 'button';
          button.title = a[2];
          button.append(element('i', 'fas ' + a[1]));
          button.addEventListener('click', function () {
            st.align = a[0];
            aligns.forEach(function (other) {
              other.node.classList.toggle('active', other.name === a[0]);
            });
            changedStyle();
          });
          aligns.push({ node: button, name: a[0] });
          row.append(button);
        });
        styleBox.append(row);
      });
    };
    const stylesPayload = function () {
      const out = custom.value.split('\n').slice(0, maxLines).map(function (text, index) {
        return text.trim() !== '' && styles[index] ? styles[index] : null;
      });
      return out.some(Boolean) ? out : undefined;
    };
    // a table copied from a spreadsheet: click a column name to put it in the text, each row of the table is one label
    if (entry.generic) {
      const pasteLabel = element('label', 'd-block mb-1');
      pasteLabel.append(element('span', 'd-block small text-muted', 'Labels from a spreadsheet: paste its cells here, then click the columns you want on the label (each row is one label)'));
      const pasted = element('textarea', 'form-control form-control-sm');
      pasted.rows = 3;
      pasted.placeholder = 'Copy cells in the spreadsheet (with the column names on top) and paste them here';
      pasteLabel.append(pasted);
      const headerLabel = element('label', 'small d-block mb-1');
      const header = element('input', 'mr-1');
      header.type = 'checkbox';
      header.checked = true;
      headerLabel.append(header, document.createTextNode('The first row has the column names'));
      const chips = element('div', 'mb-1');
      tableBox.append(pasteLabel, headerLabel, chips);
      const insert = function (token) {
        const custom = freeState.target && freeState.target.isConnected ? freeState.target : customField;
        const from = custom.selectionStart === undefined ? custom.value.length : custom.selectionStart;
        const to = custom.selectionEnd === undefined ? from : custom.selectionEnd;
        custom.value = custom.value.slice(0, from) + token + custom.value.slice(to);
        custom.focus();
        custom.setSelectionRange(from + token.length, from + token.length);
        custom.dispatchEvent(new Event('input'));
      };
      const load = function () {
        chips.textContent = '';
        const text = pasted.value.replace(/\r/g, '').replace(/\n+$/, '');
        if (text.trim() === '') {
          return;
        }
        const grid = text.split('\n').map(function (line) {
          return line.split('\t');
        });
        const width = Math.max.apply(null, grid.map(function (r) { return r.length; }));
        const columns = [];
        for (let c = 0; c < width; c++) {
          let name = header.checked ? String(grid[0][c] || '').replace(/[{}]/g, '').trim() : '';
          name = name === '' ? 'Column ' + (c + 1) : name;
          while (columns.indexOf(name) >= 0) {
            name += ' ' + (c + 1);
          }
          columns.push(name);
        }
        rows.length = 0;
        grid.slice(header.checked ? 1 : 0).forEach(function (cells) {
          const row = {};
          columns.forEach(function (name, c) {
            row[name] = String(cells[c] || '').trim();
          });
          rows.push(row);
        });
        if (rows.length === 0) {
          rows.push({});
        }
        columns.forEach(function (name) {
          const chip = element('button', 'btn btn-outline-primary btn-sm mr-1 mb-1', name);
          chip.type = 'button';
          chip.title = 'Put {' + name + '} in the text of the label';
          chip.addEventListener('click', function () {
            insert('{' + name + '}');
          });
          chips.append(chip);
        });
        renderVariables();
        showPreview();
      };
      pasted.addEventListener('input', load);
      header.addEventListener('change', load);
    }
    const request = function (extra) {
      return fetch('label-print.php', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': token() },
        body: JSON.stringify(Object.assign({ id: entry.id, generic: entry.generic ? true : undefined, font_mm: entry.generic && fontSize.value !== '' ? Number(fontSize.value) : undefined, copies: Number(copies.value) || 1, custom: entry.generic ? filled(rows[0]) : custom.value, format: format.value === '' ? -1 : Number(format.value), margins: edited || undefined, styles: stylesPayload(), boxes: boxesFor(entry.generic ? rows[0] : null) }, extra || {})),
      }).then(async function (response) {
        const body = await response.json();
        if (!response.ok) {
          throw new Error(body.error || 'The label could not be printed.');
        }
        return body;
      });
    };
    // the margins as the label is read: dashed lines (also outside the label when a margin is negative); in the dialog's normal mode they can be dragged
    // to change them, with the texts placed freely they are only shown (a text is placed by its own x / y)
    const drawMargins = function (svg, body, draggable) {
      if (!body.margins) {
        return;
      }
      const dotsPerMm = body.width / Number(body.width_mm);
      const m = body.margins;
      // a margin line outside the label (negative margin, up to 10 mm) needs room around the drawing: the gap on each side is as large as the line is
      // outside, so the four lines are always inside the preview panel and can be grabbed
      const shown = Math.min(360, body.width) / body.width;
      const room = function (v) { return 12 + Math.ceil(Math.max(0, -v) * shown); };
      const gap = { top: room(m.top), right: room(m.right), bottom: room(m.bottom), left: room(m.left) };
      svg.style.margin = gap.top + 'px ' + gap.right + 'px ' + gap.bottom + 'px ' + gap.left + 'px';
      svg.style.maxWidth = 'calc(100% - ' + (gap.left + gap.right) + 'px)';
      const frame = document.createElementNS(SVGNS, 'rect');
      frame.setAttribute('x', m.left);
      frame.setAttribute('y', m.top);
      frame.setAttribute('width', Math.max(1, body.width - m.left - m.right));
      frame.setAttribute('height', Math.max(1, body.height - m.top - m.bottom));
      frame.setAttribute('fill', 'none');
      frame.dataset.labelMargins = '1';
      frame.setAttribute('stroke', '#2f6fe4');
      frame.setAttribute('stroke-dasharray', '4 3');
      frame.setAttribute('stroke-width', '1.5');
      frame.setAttribute('vector-effect', 'non-scaling-stroke');
      frame.style.pointerEvents = 'none';
      svg.append(frame);
      if (!draggable) {
        preview.dataset.margins = [m.left, m.top, m.right, m.bottom].map(function (v) { return (Math.round(v / dotsPerMm * 10) / 10).toFixed(1); }).join(' / ');
        return;
      }
      const handle = function (side, x1, y1, x2, y2, cursor) {
        const line = document.createElementNS(SVGNS, 'line');
        line.setAttribute('x1', x1);
        line.setAttribute('y1', y1);
        line.setAttribute('x2', x2);
        line.setAttribute('y2', y2);
        line.setAttribute('stroke', 'transparent');
        line.setAttribute('stroke-width', '22');
        line.style.cursor = cursor;
        line.style.touchAction = 'none';
        line.addEventListener('pointerdown', function (event) {
          event.preventDefault();
          // (a scripted pointer cannot be captured; the moves still reach the line)
          try {
            line.setPointerCapture(event.pointerId);
          } catch (e) {
            // no capture
          }
          const box = svg.getBoundingClientRect();
          const scale = body.width / box.width;
          const current = { left: m.left / dotsPerMm, top: m.top / dotsPerMm, right: m.right / dotsPerMm, bottom: m.bottom / dotsPerMm };
          const move = function (e) {
            const x = (e.clientX - box.left) * scale;
            const y = (e.clientY - box.top) * scale;
            const mm = { left: x, top: y, right: body.width - x, bottom: body.height - y }[side] / dotsPerMm;
            current[side] = Math.round(Math.max(-10, Math.min(10, mm)) * 10) / 10;
            edited = Object.assign({}, current);
            const dots = function (v) { return v * dotsPerMm; };
            const r = { left: dots(current.left), top: dots(current.top), right: dots(current.right), bottom: dots(current.bottom) };
            frame.setAttribute('x', r.left);
            frame.setAttribute('y', r.top);
            frame.setAttribute('width', Math.max(1, body.width - r.left - r.right));
            frame.setAttribute('height', Math.max(1, body.height - r.top - r.bottom));
          };
          const up = function () {
            line.removeEventListener('pointermove', move);
            line.removeEventListener('pointerup', up);
            showPreview();
          };
          line.addEventListener('pointermove', move);
          line.addEventListener('pointerup', up);
        });
        svg.append(line);
      };
      handle('left', m.left, 0, m.left, body.height, 'ew-resize');
      handle('right', body.width - m.right, 0, body.width - m.right, body.height, 'ew-resize');
      handle('top', 0, m.top, body.width, m.top, 'ns-resize');
      handle('bottom', 0, body.height - m.bottom, body.width, body.height - m.bottom, 'ns-resize');
      const mmOf = function (v) { return (Math.round(v / dotsPerMm * 10) / 10).toFixed(1); };
      preview.dataset.margins = [m.left, m.top, m.right, m.bottom].map(mmOf).join(' / ');
      
    };
    // the label drawn as it will be printed: the same positions that go to the printer; a label read turned by 180 degrees is shown turned
    const SVGNS = 'http://www.w3.org/2000/svg';
    const draw = function (body) {
      preview.textContent = '';
      const svg = document.createElementNS(SVGNS, 'svg');
      svg.setAttribute('viewBox', '0 0 ' + body.width + ' ' + body.height);
      svg.setAttribute('width', String(Math.min(360, body.width)));
      // a size in CSS too (an svg without one can collapse in a dialog): the label is shown at up to 360px wide, whatever the panel
      svg.style.width = Math.min(360, body.width) + 'px';
      svg.style.maxWidth = 'calc(100% - 32px)';
      svg.style.height = 'auto';
      svg.style.border = '1px solid #888';
      svg.style.background = '#fff';
      svg.style.display = 'block';
      // a margin can be negative (the line then lies outside the label): the svg shows what is outside, and room is left at the sides for it
      svg.style.margin = '0 16px';
      svg.style.overflow = 'visible';
      const group = document.createElementNS(SVGNS, 'g');
      freeState.body = body;
      const clip = document.createElementNS(SVGNS, 'clipPath');
      clip.setAttribute('id', 'label-clip-' + Math.random().toString(36).slice(2));
      const clipRect = document.createElementNS(SVGNS, 'rect');
      clipRect.setAttribute('width', body.width);
      clipRect.setAttribute('height', body.height);
      clip.append(clipRect);
      svg.append(clip);
      group.setAttribute('clip-path', 'url(#' + clip.getAttribute('id') + ')');
      // free placement: the drawing of each text in its own group, so that it moves with the pointer while it is dragged
      const boxGroups = {};
      body.elements.forEach(function (item) {
        if (body.free && item.box !== undefined && !boxGroups[item.box]) {
          boxGroups[item.box] = document.createElementNS(SVGNS, 'g');
          group.append(boxGroups[item.box]);
        }
        const target = body.free && item.box !== undefined ? boxGroups[item.box] : group;
        if (item.type === 'qr') {
          const box = document.createElementNS(SVGNS, 'rect');
          box.setAttribute('x', item.x);
          box.setAttribute('y', item.y);
          box.setAttribute('width', item.size);
          box.setAttribute('height', item.size);
          box.setAttribute('fill', '#ddd');
          box.setAttribute('stroke', '#333');
          target.append(box);
          return;
        }
        if (item.type === 'image') {
          const picture = document.createElementNS(SVGNS, 'image');
          picture.setAttribute('x', item.x);
          picture.setAttribute('y', item.y);
          picture.setAttribute('width', item.w);
          picture.setAttribute('height', item.h);
          picture.setAttribute('href', item.src);
          target.append(picture);
          return;
        }
        const text = document.createElementNS(SVGNS, 'text');
        text.setAttribute('transform', 'translate(' + item.x + ',' + item.y + ')' + (item.inverted ? ' rotate(180)' : ''));
        text.setAttribute('font-size', String(item.h));
        text.setAttribute('font-family', 'Helvetica, Arial, sans-serif');
        text.textContent = item.text;
        target.append(text);
      });
      // read upside down: turn the drawing so it is seen as a person reads the label
      if (body.rotated) {
        group.setAttribute('transform', 'rotate(180 ' + (body.width / 2) + ' ' + (body.height / 2) + ')');
      }
      svg.append(group);
      if (body.free) {
        drawMargins(svg, body, false);
        drawFreeBoxes(svg, body, boxGroups);
        return;
      }
      drawMargins(svg, body, true);
      preview.append(svg, document.createTextNode(body.width_mm + ' x ' + body.height_mm + ' mm' + ', the dashed lines are the margins (left / top / right / bottom: ' + preview.dataset.margins + ' mm): drag them to change' + (body.rotated ? '; shown as it is read (it prints turned by 180 degrees)' : '')));
    };
    // never silent: when the preview cannot be made the panel says why, with a way to try again
    const showPreview = function () {
      request({ dry: true }).then(draw).catch(function (error) {
        preview.textContent = '';
        const note = element('span', 'text-muted', 'Preview unavailable: ' + (error && error.message ? error.message : 'the request failed') + ' ');
        const retry = element('a', '', 'Try again');
        retry.href = '#';
        retry.addEventListener('click', function (e) {
          e.preventDefault();
          showPreview();
        });
        preview.append(note, retry);
      });
    };
    custom.addEventListener('input', function () {
      renderVariables();
      renderStyles();
      window.clearTimeout(custom.timer);
      custom.timer = window.setTimeout(showPreview, 400);
    });
    // free placement (label-layout.php): each text is a box on the label, dragged anywhere in the preview, so one line can sit anywhere and
    // several texts can share a line. Off (the default, and a format without a layout) = the stacked lines with their alignment, as before.
    const round1 = function (v) { return Math.round(v * 10) / 10; };
    const freePanel = element('div', 'mb-2');
    freePanel.dataset.labelFree = '1';
    const freeToggleLabel = element('label', 'small d-block mb-1');
    const freeToggle = element('input', 'mr-1');
    freeToggle.type = 'checkbox';
    freeToggleLabel.append(freeToggle, document.createTextNode('Place the texts freely: drag each text anywhere on the label'));
    const boxList = element('div', '');
    freePanel.append(freeToggleLabel, boxList);
    box.insertBefore(freePanel, customLabel);
    const changedBoxes = function () {
      window.clearTimeout(boxList.timer);
      boxList.timer = window.setTimeout(showPreview, 400);
    };
    // the boxes that go to label-print.php: false = the stacked lines; a generic label gets the values of a row of the table in its texts
    const boxesFor = function (row) {
      if (!freeState.on) {
        return false;
      }
      return freeState.boxes.map(function (b) {
        return { text: entry.generic && row ? filled(row, b.text) : b.text, x_mm: b.x_mm, y_mm: b.y_mm, size_mm: b.size_mm || 0, w_mm: b.w_mm || 0 };
      });
    };
    // turning it on: the lines of the label become boxes where they are now (the lines of the format, then the text typed, one each)
    const seedBoxes = function () {
      const seed = (freeState.body && freeState.body.seed) || { lines: [], x_mm: 1, y_mm: 1, usable_mm: 10, font_mm: 3 };
      const texts = seed.lines.map(function (t) { return { text: t, size: 0 }; });
      custom.value.split('\n').slice(0, maxLines).forEach(function (t, index) {
        const st = styles[index] || {};
        let text = t.trim();
        if (text === '') {
          return;
        }
        // bold or italic of the whole line becomes the markers around it
        if (!/[*[]/.test(text)) {
          text = (st.bold ? '**' : '') + (st.italic ? '*' : '') + text + (st.italic ? '*' : '') + (st.bold ? '**' : '');
        }
        texts.push({ text: text, size: st.size_mm || 0 });
      });
      if (texts.length === 0) {
        texts.push({ text: 'Text', size: 0 });
      }
      const font = Math.min(Number(seed.font_mm), Number(seed.usable_mm) / texts.length * 0.9);
      let y = Number(seed.y_mm);
      return texts.slice(0, 12).map(function (t) {
        const size = t.size || (font < Number(seed.font_mm) ? round1(font) : 0);
        const placed = { text: t.text, x_mm: Number(seed.x_mm), y_mm: round1(y), size_mm: size };
        y += (size || Number(seed.font_mm)) * 1.15;
        return placed;
      });
    };
    const setFree = function (on) {
      freeState.on = on;
      freeToggle.checked = on;
      if (on && freeState.boxes.length === 0) {
        freeState.boxes = seedBoxes();
      }
      // the boxes take the place of the text box, the formatting of the lines and the margins
      customLabel.hidden = on;
      styleBox.hidden = on;
      marginButtons.hidden = on;
      renderBoxes();
      renderVariables();
    };
    // a format with a saved layout starts with it; another starts with the stacked lines
    const useFormatLayout = function () {
      const chosen = freeState.formats.find(function (f) { return String(f.id) === format.value; });
      freeState.boxes = chosen && Array.isArray(chosen.layout) ? chosen.layout.map(function (b) { return Object.assign({}, b); }) : [];
      setFree(freeState.boxes.length > 0);
    };
    freeToggle.addEventListener('change', function () {
      setFree(freeToggle.checked);
      showPreview();
    });
    const renderBoxes = function () {
      boxList.textContent = '';
      if (!freeState.on) {
        return;
      }
      boxList.append(element('div', 'small text-muted mb-1', 'Each text: what it says (with {fields}, ** bold **, * italic *), its size in mm (empty = the text size), x / y in mm from the top-left corner as the label is read, and a wrap width in mm (empty = one line; the text then goes onto several lines inside it). Drag a text in the preview to move it; drag the orange handle on its right edge to set the wrap width.'));
      freeState.boxes.forEach(function (b, index) {
        const row = element('div', 'd-flex align-items-center mb-1');
        row.dataset.labelBox = String(index);
        const text = element('input', 'form-control form-control-sm mr-1');
        text.type = 'text';
        text.maxLength = 240;
        text.value = b.text;
        text.setAttribute('aria-label', 'Text ' + (index + 1));
        text.addEventListener('focus', function () {
          freeState.target = text;
        });
        text.addEventListener('input', function () {
          b.text = text.value;
          renderVariables();
          changedBoxes();
        });
        row.append(text);
        const number = function (key, title, min, max, placeholder) {
          const input = element('input', 'form-control form-control-sm mr-1');
          input.type = 'number';
          input.min = String(min);
          input.max = String(max);
          input.step = '0.1';
          input.placeholder = placeholder;
          input.title = title;
          input.setAttribute('aria-label', title + ', text ' + (index + 1));
          input.style.width = '4.6rem';
          input.style.flex = 'none';
          input.value = b[key] ? String(b[key]) : (key === 'size_mm' || key === 'w_mm' ? '' : '0');
          input.dataset.key = key;
          input.addEventListener('input', function () {
            b[key] = input.value === '' ? 0 : Math.max(min, Math.min(max, Number(input.value) || 0));
            changedBoxes();
          });
          row.append(input);
        };
        number('size_mm', 'Text size (mm)', 0, 20, 'size');
        number('x_mm', 'x (mm from the left)', 0, 120, 'x');
        number('y_mm', 'y (mm from the top)', 0, 200, 'y');
        number('w_mm', 'Wrap width (mm): the text goes onto several lines inside this width; empty = one line', 0, 120, 'wrap');
        const remove = element('button', 'btn btn-outline-secondary btn-sm', '×');
        remove.type = 'button';
        remove.title = 'Remove this text';
        remove.setAttribute('aria-label', 'Remove text ' + (index + 1));
        remove.addEventListener('click', function () {
          freeState.boxes.splice(index, 1);
          renderBoxes();
          renderVariables();
          showPreview();
        });
        row.append(remove);
        boxList.append(row);
      });
      const tools = element('div', 'mt-1');
      const add = element('button', 'btn btn-outline-secondary btn-sm mr-2 mb-1', 'Add a text');
      add.type = 'button';
      add.disabled = freeState.boxes.length >= 12;
      add.title = 'A new text in the middle of the label (12 at most)';
      add.addEventListener('click', function () {
        const body = freeState.body;
        freeState.boxes.push({ text: 'Text', x_mm: body ? round1(Number(body.width_mm) / 3) : 2, y_mm: body ? round1(Number(body.height_mm) / 3) : 2, size_mm: 0 });
        renderBoxes();
        showPreview();
        const inputs = boxList.querySelectorAll('input[type="text"]');
        if (inputs.length) {
          inputs[inputs.length - 1].select();
        }
      });
      const again = element('button', 'btn btn-outline-secondary btn-sm mr-2 mb-1', 'Start again from the lines');
      again.type = 'button';
      again.title = 'The texts become the lines of the label again, stacked from the top margin';
      again.addEventListener('click', function () {
        freeState.boxes = [];
        setFree(false);
        setFree(true);
        showPreview();
      });
      const saveLayout = element('button', 'btn btn-outline-secondary btn-sm mr-2 mb-1', 'Save this layout in the format');
      saveLayout.type = 'button';
      saveLayout.title = 'Admins: every label printed on this format starts with these texts at these places';
      const dropLayout = element('button', 'btn btn-outline-secondary btn-sm mb-1', 'Remove the layout from the format');
      dropLayout.type = 'button';
      dropLayout.title = 'Admins: the format prints its lines stacked again';
      const sendLayout = async function (boxes) {
        message.className = 'small mb-0';
        if (Number(format.value) <= 0) {
          message.textContent = 'This format cannot be changed here.';
          return;
        }
        const response = await fetch('label-print.php', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': token() },
          body: JSON.stringify({ action: 'save_layout', id: Number(format.value), boxes: boxes }),
        });
        const answer = await response.json().catch(function () { return { error: 'Your session has probably ended. Reload the page.' }; });
        message.className = 'small mb-0 ' + (answer.error ? 'text-danger' : 'text-success');
        message.textContent = answer.error ? answer.error : (boxes ? 'The layout is saved in the format.' : 'The format prints its lines stacked again.');
        if (!answer.error) {
          const chosen = freeState.formats.find(function (f) { return String(f.id) === format.value; });
          if (chosen) {
            chosen.layout = boxes ? boxes.map(function (b) { return Object.assign({}, b); }) : null;
          }
          if (!boxes) {
            setFree(false);
            showPreview();
          }
        }
      };
      saveLayout.addEventListener('click', function () {
        sendLayout(freeState.boxes.map(function (b) { return { text: b.text, x_mm: b.x_mm, y_mm: b.y_mm, size_mm: b.size_mm || 0, w_mm: b.w_mm || 0 }; }));
      });
      dropLayout.addEventListener('click', function () {
        sendLayout(null);
      });
      tools.append(add, again, saveLayout, dropLayout);
      boxList.append(tools);
    };
    // the boxes in the preview: a dashed outline around each text (as the label is read); drag it to move the text, a click picks its text
    const drawFreeBoxes = function (svg, body, boxGroups) {
      const dotsPerMm = body.width / Number(body.width_mm);
      (body.boxes || []).forEach(function (r) {
        const b = freeState.boxes[r.box];
        if (!b) {
          return;
        }
        const outline = document.createElementNS(SVGNS, 'rect');
        outline.setAttribute('x', r.x);
        outline.setAttribute('y', r.y);
        outline.setAttribute('width', Math.max(4, r.w));
        outline.setAttribute('height', Math.max(4, r.h));
        outline.setAttribute('fill', 'rgba(232,89,12,0.06)');
        outline.setAttribute('stroke', '#e8590c');
        outline.setAttribute('stroke-dasharray', '4 3');
        outline.setAttribute('stroke-width', '1.5');
        outline.dataset.labelBox = String(r.box);
        outline.style.cursor = 'move';
        outline.style.touchAction = 'none';
        outline.style.pointerEvents = 'all';
        const title = document.createElementNS(SVGNS, 'title');
        title.textContent = 'Drag to move: ' + b.text;
        outline.append(title);
        outline.addEventListener('pointerdown', function (event) {
          event.preventDefault();
          // (a scripted pointer cannot be captured; the moves still reach the outline)
          try {
            outline.setPointerCapture(event.pointerId);
          } catch (e) {
            // no capture
          }
          const rect = svg.getBoundingClientRect();
          const scale = body.width / rect.width;
          const start = { x: event.clientX, y: event.clientY, x_mm: Number(b.x_mm) || 0, y_mm: Number(b.y_mm) || 0 };
          let moved = false;
          const move = function (e) {
            const dx = (e.clientX - start.x) * scale;
            const dy = (e.clientY - start.y) * scale;
            moved = moved || Math.abs(dx) + Math.abs(dy) > 2;
            b.x_mm = round1(Math.max(0, Math.min(Number(body.width_mm), start.x_mm + dx / dotsPerMm)));
            b.y_mm = round1(Math.max(0, Math.min(Number(body.height_mm), start.y_mm + dy / dotsPerMm)));
            const ddx = (b.x_mm - start.x_mm) * dotsPerMm;
            const ddy = (b.y_mm - start.y_mm) * dotsPerMm;
            outline.setAttribute('x', r.x + ddx);
            outline.setAttribute('y', r.y + ddy);
            // the drawing of a label read turned is itself turned: it moves the other way inside its group
            if (boxGroups[r.box]) {
              boxGroups[r.box].setAttribute('transform', body.rotated ? 'translate(' + (-ddx) + ',' + (-ddy) + ')' : 'translate(' + ddx + ',' + ddy + ')');
            }
          };
          const up = function () {
            outline.removeEventListener('pointermove', move);
            outline.removeEventListener('pointerup', up);
            outline.removeEventListener('pointercancel', up);
            const row = boxList.querySelector('[data-label-box="' + r.box + '"]');
            if (!moved) {
              const input = row && row.querySelector('input[type="text"]');
              if (input) {
                input.focus();
              }
              return;
            }
            if (row) {
              row.querySelector('[data-key="x_mm"]').value = String(b.x_mm);
              row.querySelector('[data-key="y_mm"]').value = String(b.y_mm);
            }
            showPreview();
          };
          outline.addEventListener('pointermove', move);
          outline.addEventListener('pointerup', up);
          outline.addEventListener('pointercancel', up);
        });
        svg.append(outline);
        // the handle on the right edge: drag it to set the width the text wraps at (the outline stays; the preview is drawn again on release)
        const grip = document.createElementNS(SVGNS, 'rect');
        grip.setAttribute('x', r.x + Math.max(4, r.w) - 5);
        grip.setAttribute('y', r.y);
        grip.setAttribute('width', 10);
        grip.setAttribute('height', Math.max(4, r.h));
        grip.setAttribute('fill', '#e8590c');
        grip.setAttribute('fill-opacity', r.wrap ? '0.55' : '0.25');
        grip.dataset.labelGrip = String(r.box);
        grip.style.cursor = 'ew-resize';
        grip.style.touchAction = 'none';
        grip.style.pointerEvents = 'all';
        const gripTitle = document.createElementNS(SVGNS, 'title');
        gripTitle.textContent = 'Drag to set the width the text wraps at (drag it to the right end to print one line again)';
        grip.append(gripTitle);
        grip.addEventListener('pointerdown', function (event) {
          event.preventDefault();
          event.stopPropagation();
          try {
            grip.setPointerCapture(event.pointerId);
          } catch (e) {
            // no capture
          }
          const rect = svg.getBoundingClientRect();
          const scale = body.width / rect.width;
          const startW = Math.max(4, r.w);
          const startX = event.clientX;
          const width = function (e) {
            const w = Math.max(4, startW + (e.clientX - startX) * scale);
            return round1(Math.max(3, Math.min(Number(body.width_mm), w / dotsPerMm)));
          };
          const move = function (e) {
            const w = width(e) * dotsPerMm;
            outline.setAttribute('width', w);
            grip.setAttribute('x', r.x + w - 5);
          };
          const up = function (e) {
            grip.removeEventListener('pointermove', move);
            grip.removeEventListener('pointerup', up);
            grip.removeEventListener('pointercancel', up);
            b.w_mm = width(e);
            const row = boxList.querySelector('[data-label-box="' + r.box + '"]');
            if (row) {
              row.querySelector('[data-key="w_mm"]').value = String(b.w_mm);
            }
            showPreview();
          };
          grip.addEventListener('pointermove', move);
          grip.addEventListener('pointerup', up);
          grip.addEventListener('pointercancel', up);
        });
        svg.append(grip);
      });
      preview.append(svg, document.createTextNode(body.width_mm + ' x ' + body.height_mm + ' mm' + ', texts placed freely: drag a text to move it, its right edge to wrap it; the blue dashed lines are the margins (left / top / right / bottom: ' + (preview.dataset.margins || '') + ' mm)' + (body.rotated ? '; shown as it is read (it prints turned by 180 degrees)' : '')));
    };
    const message = element('p', 'small mb-0');
    const buttons = element('div', 'planned-dialog-buttons');
    const cancel = element('button', 'btn btn-secondary btn-sm', 'Close');
    cancel.type = 'button';
    const print = element('button', 'btn btn-primary btn-sm', 'Print');
    print.type = 'button';
    cancel.addEventListener('click', function () {
      back.remove();
    });
    // a click outside the box does not close the dialog (a text selection that ends outside, or a stray click, lost what was typed); only Close does
    print.addEventListener('click', async function () {
      print.disabled = true;
      message.className = 'small mb-0';
      message.textContent = 'Sending to the printer...';
      try {
        let body = null;
        let total = 0;
        const used = names();
        for (const row of entry.generic ? rows : [null]) {
          // a row of the table with nothing in the columns that are on the label is not printed
          if (row && used.length > 0 && used.every(function (n) { return String(row[n] || '').trim() === ''; })) {
            continue;
          }
          body = await request(row ? { custom: filled(row), boxes: boxesFor(row) } : undefined);
          total += body.printed;
        }
        if (body === null) {
          throw new Error('Nothing to print: the rows of the table are empty in the columns used on the label.');
        }
        message.className = 'small mb-0 text-success';
        message.textContent = 'Sent: ' + total + (total === 1 ? ' label' : ' labels') + ' (' + body.lines.join(' / ') + (rows.length > 1 && entry.generic ? ', ...' : '') + ').';
      } catch (error) {
        message.className = 'small mb-0 text-danger';
        message.textContent = error.message;
      }
      print.disabled = false;
    });
    const test = element('button', 'btn btn-outline-secondary btn-sm mr-auto', 'Print a test pattern');
    test.type = 'button';
    test.title = 'A frame at the edge of the label and one at the margins: to see where the printer puts things';
    test.addEventListener('click', async function () {
      test.disabled = true;
      message.className = 'small mb-0';
      message.textContent = 'Sending the test pattern...';
      try {
        await request({ test: true, copies: 1 });
        message.className = 'small mb-0 text-success';
        message.textContent = 'The test pattern is sent: a frame at the edge of the label, and one at the margins.';
      } catch (error) {
        message.className = 'small mb-0 text-danger';
        message.textContent = error.message;
      }
      test.disabled = false;
    });
    // margins dragged in the preview: back to those of the format, or saved into the format (admins)
    const marginButtons = element('div', 'mb-2');
    const resetMargins = element('button', 'btn btn-outline-secondary btn-sm mr-2', 'Margins of the format');
    resetMargins.type = 'button';
    resetMargins.addEventListener('click', function () {
      edited = null;
      showPreview();
    });
    const saveMargins = element('button', 'btn btn-outline-secondary btn-sm', 'Save these margins in the format');
    saveMargins.type = 'button';
    saveMargins.addEventListener('click', async function () {
      message.className = 'small mb-0';
      if (!edited || Number(format.value) <= 0) {
        message.textContent = edited ? 'This format cannot be changed here.' : 'Drag a dashed line first.';
        return;
      }
      const response = await fetch('label-print.php', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': token() },
        body: JSON.stringify({ action: 'save_margins', id: Number(format.value), margins: edited }),
      });
      const answer = await response.json().catch(function () { return { error: 'Your session has probably ended. Reload the page.' }; });
      message.className = 'small mb-0 ' + (answer.error ? 'text-danger' : 'text-success');
      message.textContent = answer.error ? answer.error : 'The margins are saved in the format.';
      if (!answer.error) {
        edited = null;
        showPreview();
      }
    });
    marginButtons.append(resetMargins, saveMargins);
    box.append(marginButtons);
    // templates: what is set in this window kept under a name (the look: format, size, margins, formatting, the texts placed freely; or only the
    // columns: the text lines with their {names}), for oneself or shared with the team (label-print.php, registry_label_templates)
    const tplPanel = element('div', 'mb-2 p-2');
    tplPanel.dataset.labelTemplates = '1';
    tplPanel.style.cssText = 'border:1px solid #888;border-radius:6px';
    tplPanel.append(element('div', 'small text-muted mb-1', 'Templates: reuse a saved look or a saved set of columns'));
    const tplSelect = element('select', 'form-control form-control-sm mb-1');
    const tplDelete = element('button', 'btn btn-outline-danger btn-sm', 'Delete');
    tplDelete.type = 'button';
    tplDelete.hidden = true;
    const tplName = element('input', 'form-control form-control-sm mr-1');
    tplName.type = 'text';
    tplName.maxLength = 100;
    tplName.placeholder = 'Name to save the current label as';
    const tplKind = element('select', 'form-control form-control-sm mr-1');
    [['look', 'The whole look'], ['columns', 'Only the columns (text lines)']].forEach(function (k) {
      const o = element('option', '', k[1]);
      o.value = k[0];
      tplKind.append(o);
    });
    tplKind.style.width = 'auto';
    const tplShareLabel = element('label', 'small mb-0 mr-2 text-nowrap');
    const tplShare = element('input', 'mr-1');
    tplShare.type = 'checkbox';
    tplShareLabel.append(tplShare, document.createTextNode('Share with the team'));
    const tplSave = element('button', 'btn btn-outline-secondary btn-sm mr-1', 'Save as template');
    tplSave.type = 'button';
    const tplNote = element('div', 'small mt-1');
    const tplRow = element('div', 'd-flex flex-wrap align-items-center');
    tplRow.append(tplName, tplKind, tplShareLabel, tplSave, tplDelete);
    tplPanel.append(tplSelect, tplRow, tplNote);
    box.insertBefore(tplPanel, formatLabel);
    let templates = [];
    const tplSay = function (text, bad) {
      tplNote.className = 'small mt-1 ' + (bad ? 'text-danger' : 'text-success');
      tplNote.textContent = text;
    };
    const tplFill = function (chosenId) {
      tplSelect.textContent = '';
      const none = element('option', '', templates.length === 0 ? 'No saved templates yet' : '— choose a saved template —');
      none.value = '';
      tplSelect.append(none);
      templates.forEach(function (t) {
        const o = element('option', '', (t.kind === 'look' ? 'Look: ' : 'Columns: ') + t.name + (t.mine ? '' : ' (shared by ' + (t.owner || 'a colleague') + ')') + (t.mine && t.shared ? ' (shared)' : ''));
        o.value = String(t.id);
        o.selected = String(t.id) === String(chosenId);
        tplSelect.append(o);
      });
      const current = templates.find(function (t) { return String(t.id) === tplSelect.value; });
      tplDelete.hidden = !current || !current.mine;
    };
    const tplLoad = function (chosenId) {
      return fetch('label-print.php?templates=1', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (body) {
        templates = body.templates || [];
        tplFill(chosenId);
      }).catch(function () {
        templates = [];
        tplFill('');
      });
    };
    const tplCollect = function (kind) {
      if (kind === 'columns') {
        return { custom: freeState.on ? freeState.boxes.map(function (b) { return b.text; }).join('\n') : custom.value };
      }
      return { format: format.value === '' ? -1 : Number(format.value), font_mm: fontSize.value !== '' ? Number(fontSize.value) : null, margins: edited, custom: custom.value, styles: stylesPayload() || [], free: freeState.on, boxes: freeState.boxes };
    };
    const tplApply = function (t) {
      const p = t.payload || {};
      if (t.kind === 'columns') {
        const texts = String(p.custom || '').split('\n');
        if (freeState.on) {
          // the texts go into the boxes in order; more texts than boxes add boxes below the last one
          texts.forEach(function (text, i) {
            if (freeState.boxes[i]) {
              freeState.boxes[i].text = text;
            } else if (text.trim() !== '' && freeState.boxes.length < 12) {
              const last = freeState.boxes[freeState.boxes.length - 1] || { x_mm: 1, y_mm: 0, size_mm: 3 };
              freeState.boxes.push({ text: text, x_mm: last.x_mm, y_mm: round1(last.y_mm + (last.size_mm || 3) * 1.15), size_mm: last.size_mm || 0 });
            }
          });
          setFree(true);
        } else {
          custom.value = texts.join('\n');
          renderStyles();
        }
      } else {
        const wanted = [].slice.call(format.options).find(function (o) { return o.value === String(p.format); });
        if (wanted) {
          format.value = wanted.value;
        }
        edited = p.margins || null;
        fontSize.value = p.font_mm === null || p.font_mm === undefined ? '' : String(p.font_mm);
        custom.value = String(p.custom || '');
        styles.length = 0;
        (p.styles || []).forEach(function (st, i) { styles[i] = st ? Object.assign({}, st) : undefined; });
        freeState.boxes = p.free && Array.isArray(p.boxes) ? p.boxes.map(function (b) { return Object.assign({}, b); }) : [];
        setFree(freeState.boxes.length > 0);
        renderStyles();
      }
      renderVariables();
      showPreview();
    };
    tplSelect.addEventListener('change', function () {
      const t = templates.find(function (x) { return String(x.id) === tplSelect.value; });
      tplDelete.hidden = !t || !t.mine;
      if (t) {
        tplApply(t);
        tplName.value = t.mine ? t.name : '';
        tplKind.value = t.kind;
        tplShare.checked = t.mine && !!t.shared;
        tplSay('Template "' + t.name + '" applied.', false);
      }
    });
    const tplPost = function (body) {
      return fetch('label-print.php', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': token() },
        body: JSON.stringify(body),
      }).then(function (r) { return r.json(); }).catch(function () { return { error: 'Your session has probably ended. Reload the page.' }; });
    };
    tplSave.addEventListener('click', async function () {
      if (tplName.value.trim() === '') {
        tplSay('Give the template a name first.', true);
        return;
      }
      const kind = tplKind.value;
      const answer = await tplPost({ action: 'save_template', name: tplName.value.trim(), kind: kind, shared: tplShare.checked, template: tplCollect(kind) });
      if (answer.error) {
        tplSay(answer.error, true);
        return;
      }
      templates = answer.templates || [];
      const saved = templates.find(function (t) { return t.mine && t.name === tplName.value.trim(); });
      tplFill(saved ? saved.id : '');
      tplSay('Saved as "' + tplName.value.trim() + '".', false);
    });
    tplDelete.addEventListener('click', async function () {
      const t = templates.find(function (x) { return String(x.id) === tplSelect.value; });
      if (!t || !t.mine) {
        return;
      }
      const answer = await tplPost({ action: 'delete_template', id: t.id });
      if (answer.error) {
        tplSay(answer.error, true);
        return;
      }
      templates = answer.templates || [];
      tplFill('');
      tplSay('Template "' + t.name + '" deleted.', false);
    });
    tplLoad('');
    buttons.append(test, cancel, print);
    box.append(message, buttons);
    back.append(box);
    document.body.append(back);
    print.focus();
    // the preview at once (the label outline with its size, even with no text yet)
    showPreview();
  });
})();
