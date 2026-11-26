/**
 * Check that a table pasted into the editor gets the same cell padding, font size, row height and width fit as a spreadsheet
 * made with Insert spreadsheet, whatever shape the clipboard HTML has (Google Sheets, Excel, Word, plain web table with
 * inline padding:0 / border-collapse / mso styles, plain tab-separated text), in the edit-mode grid, the static table of the
 * saved edit page and the view page.
 *
 *   node tests/manual/paste-table-padding-check.js [base-url]   (default http://localhost:8973; inventory: http://inventory.localhost:8975)
 *
 * Needs the app, its dev proxy, headless Google Chrome and the test account of TEST-ACCOUNTS.md. Exit code 1 on any problem.
 */
const { startChrome, sleep } = require('./cdp-lib');
const base = process.argv.slice(2).find(a => /^https?:/.test(a)) || 'http://localhost:8973';
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: ok ? undefined : detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' -- ' + detail}`); };

const ROWS = ['20% EC encoding hybridization buffer (997 µL)', '20× SSC: 99.70 µL', 'Dextran sulfate: 199.40 µL', 'Subtract probe volume from water.'];
const shapes = {
  'plain web table': `<table border="1"><tbody>${ROWS.map(t => `<tr><td>${t}</td></tr>`).join('')}</tbody></table>`,
  'web table, inline padding 0, border-collapse': `<table style="border-collapse:collapse;width:300px"><tbody>${ROWS.map(t => `<tr><td style="padding:0;margin:0;line-height:1;font-size:11px;height:14px;width:120px">${t}</td></tr>`).join('')}</tbody></table>`,
  'Google Sheets': `<meta charset="utf-8"><google-sheets-html-origin><style type="text/css">td{border:1px solid #ccc;}br{mso-data-placement:same-cell;}</style><table xmlns="http://www.w3.org/1999/xhtml" cellspacing="0" cellpadding="0" dir="ltr" border="1" style="table-layout:fixed;font-size:10pt;font-family:Arial;width:0px;border-collapse:collapse;border:none"><colgroup><col width="100"></colgroup><tbody>${ROWS.map(t => `<tr style="height:21px"><td style="overflow:hidden;padding:2px 3px 2px 3px;vertical-align:bottom;">${t}</td></tr>`).join('')}</tbody></table>`,
  'Excel': `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta name=ProgId content=Excel.Sheet><style>td{padding-top:1px;padding-right:1px;padding-left:1px;mso-ignore:padding;color:black;font-size:11.0pt;font-family:Calibri,sans-serif;vertical-align:bottom;white-space:nowrap}</style></head><body><!--StartFragment--><table border=0 cellpadding=0 cellspacing=0 width=250 style="border-collapse:collapse;width:188pt"><col width=250 style="width:188pt">${ROWS.map(t => `<tr height=20 style="height:15.0pt"><td height=20 width=250 style="height:15.0pt;width:188pt">${t}</td></tr>`).join('')}</table><!--EndFragment--></body></html>`,
  'Word': `<html xmlns:w="urn:schemas-microsoft-com:office:word"><head><style>td{padding:0cm 5.4pt 0cm 5.4pt}</style></head><body><!--StartFragment--><table class=MsoTableGrid border=1 cellspacing=0 cellpadding=0 style="border-collapse:collapse;border:none;mso-border-alt:solid windowtext .5pt;mso-yfti-tbllook:1184"><tr>${''}<td width=312 valign=top style="width:233.8pt;border:solid windowtext 1.0pt;padding:0cm 5.4pt 0cm 5.4pt"><p class=MsoNormal style="margin-bottom:0cm;line-height:normal"><span style="font-size:10.0pt">${ROWS[0]}</span></p></td></tr>${ROWS.slice(1).map(t => `<tr><td width=312 valign=top style="width:233.8pt;border:solid windowtext 1.0pt;padding:0cm 5.4pt 0cm 5.4pt"><p class=MsoNormal style="margin-bottom:0cm"><span style="font-size:10.0pt">${t}</span></p></td></tr>`).join('')}</table><!--EndFragment--></body></html>`,
  'plain tab-separated text': null,
};

// the live grid in the overlay beside the editor: first data cell and the first column's row heights
const GRID = `
  const tds = Array.from(document.querySelectorAll('.elabftw-spreadsheet-editor-overlay .jss_worksheet tbody td[data-x="0"]'));
  if (!tds.length) return null;
  const cs = getComputedStyle(tds[0]);
  return { padL: parseFloat(cs.paddingLeft), padR: parseFloat(cs.paddingRight), padT: parseFloat(cs.paddingTop), font: parseFloat(cs.fontSize), w: Math.round(tds[0].getBoundingClientRect().width), heights: tds.map(td => Math.round(td.getBoundingClientRect().height)), text: tds[0].textContent.slice(0, 20) };`;
const STATIC = `
  const t = tinymce.activeEditor.getDoc().querySelector('table.elabftw-spreadsheet'); if (!t) return null;
  const tds = Array.from(t.querySelectorAll('tbody td:not(.spreadsheet-coordinate)')); const cs = tinymce.activeEditor.getDoc().defaultView.getComputedStyle(tds[0]);
  return { padL: parseFloat(cs.paddingLeft), padT: parseFloat(cs.paddingTop), font: parseFloat(cs.fontSize), style: tds[0].getAttribute('style'), cls: t.className };`;

(async () => {
  const chrome = await startChrome(1400, 900);
  let id = null;
  const api = (method, url, body) => chrome.js(`const r = await fetch('/api/v2/${url}', { method: '${method}', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return { status: r.status, loc: r.headers.get('Location') };`);
  try {
    await chrome.login(base, 'alice.tester@example.test', 'Zz-Test-Pass-4821!');
    await chrome.nav(`${base}/experiments.php`);
    const made = await api('POST', 'experiments', { title: 'paste padding check' });
    id = Number((made.loc || '').split('/').pop());
    await chrome.send('Page.navigate', { url: `${base}/experiments.php?mode=edit&id=${id}` });
    const waitEditor = async () => {
      for (let i = 0; i < 240; i++) { if (await chrome.js('return !!(window.tinymce && tinymce.activeEditor && tinymce.activeEditor.initialized && tinymce.activeEditor.getBody())').catch(() => false)) return true; await sleep(1000); }
      return false;
    };
    let ready = await waitEditor();
    check('the editor came up', ready, 'no editor in 4 minutes');
    if (!ready) return;
    await sleep(3000);
    const measured = {};
    for (const name of ['reference'].concat(Object.keys(shapes))) {
      if (!(await chrome.js('return !!window.tinymce').catch(() => false))) { await chrome.send('Page.navigate', { url: `${base}/experiments.php?mode=edit&id=${id}` }); await waitEditor(); await sleep(3000); }
      await chrome.js(`const ed = tinymce.activeEditor; ed.focus(); ed.setContent('<p>x</p>'); ed.selection.select(ed.getBody().querySelector('p'), true); ed.selection.collapse(false);
        if (${JSON.stringify(name)} === 'reference') ed.execCommand('elabftwInsertSpreadsheetData', false, { data: ${JSON.stringify(ROWS.map(t => [t]))}, rows: 4, cols: 1, kind: 'standard' });
        else { const dt = new DataTransfer(); const html = ${JSON.stringify(shapes[name] || '')};
          if (html) dt.setData('text/html', html);
          dt.setData('text/plain', html ? ${JSON.stringify(ROWS.join('\n'))} : ${JSON.stringify(ROWS.map(t => t + '\tb').join('\n'))});
          ed.getDoc().dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); }
        return 1`);
      let grid = null;
      for (let i = 0; i < 40 && !grid; i++) { await sleep(500); grid = await chrome.js(GRID).catch(() => null); }
      const st = await chrome.js(STATIC);
      // the saved edit-page markup, then the view page
      const html = await chrome.js('return tinymce.activeEditor.getContent()');
      await api('PATCH', `experiments/${id}`, { body: html });
      measured[name] = { grid, static: st, html };
    }
    // an account or team default of cell padding 0 (saved by an older version, or the padding box left at 0) must not make
    // new or pasted sheets come out with the text touching the cell edges
    await chrome.send('Page.navigate', { url: `${base}/experiments.php?mode=edit&id=${id}` });
    await waitEditor(); await sleep(3000);
    await chrome.js(`const el = document.getElementById('spreadsheet-appearance-defaults'); el.dataset.notebook = ''; el.dataset.user = JSON.stringify({ cellPadding: 0, borderWidth: 1 }); return 1`);
    for (const name of ['reference', 'Excel', 'plain tab-separated text']) {
      await chrome.js(`const ed = tinymce.activeEditor; ed.focus(); ed.setContent('<p>x</p>'); ed.selection.select(ed.getBody().querySelector('p'), true); ed.selection.collapse(false);
        if (${JSON.stringify(name)} === 'reference') ed.execCommand('elabftwInsertSpreadsheetData', false, { data: ${JSON.stringify(ROWS.map(t => [t]))}, rows: 4, cols: 1, kind: 'standard' });
        else { const dt = new DataTransfer(); const html = ${JSON.stringify(shapes[name] || '')}; if (html) dt.setData('text/html', html);
          dt.setData('text/plain', html ? ${JSON.stringify(ROWS.join('\n'))} : ${JSON.stringify(ROWS.map(t => t + '\tb').join('\n'))});
          ed.getDoc().dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); }
        return 1`);
      let grid = null;
      for (let i = 0; i < 40 && !grid; i++) { await sleep(500); grid = await chrome.js(GRID).catch(() => null); }
      check(`stored default padding 0, ${name}: the grid still has the built-in padding`, grid && grid.padL === 8 && grid.padT === 8 && grid.heights.every(h => h >= 33), JSON.stringify(grid));
    }
    // the view page of the last body is not enough: measure each shape's saved markup on the view page too
    for (const name of Object.keys(measured)) {
      await api('PATCH', `experiments/${id}`, { body: measured[name].html });
      await chrome.send('Page.navigate', { url: `${base}/experiments.php?mode=view&id=${id}` });
      let view = null;
      for (let i = 0; i < 120 && !view; i++) { await sleep(1000); view = await chrome.js(`const tds = Array.from(document.querySelectorAll('table.elabftw-spreadsheet tbody td:not(.spreadsheet-coordinate)')); if (!tds.length) return null; const cs = getComputedStyle(tds[0]); return { padL: parseFloat(cs.paddingLeft), padT: parseFloat(cs.paddingTop), font: parseFloat(cs.fontSize), heights: tds.filter((td, i) => td.parentElement.children[1] === td).map(td => Math.round(td.getBoundingClientRect().height)) }`).catch(() => null); }
      measured[name].view = view;
    }
    for (const [name, m] of Object.entries(measured)) console.log(`INFO ${name}: grid ${JSON.stringify(m.grid)} static ${JSON.stringify({ ...m.static, style: undefined })} view ${JSON.stringify(m.view)}`);
    const ref = measured.reference;
    for (const name of Object.keys(shapes)) {
      const m = measured[name];
      check(`${name}: the pasted table is a spreadsheet`, m.static && /elabftw-spreadsheet/.test(m.static.cls), JSON.stringify(m.static));
      check(`${name}: grid cell padding like a new spreadsheet (${ref.grid && ref.grid.padL}px)`, m.grid && ref.grid && m.grid.padL === ref.grid.padL && m.grid.padR === ref.grid.padR && m.grid.padT === ref.grid.padT, `${JSON.stringify(m.grid)} vs ${JSON.stringify(ref.grid)}`);
      check(`${name}: grid font size like a new spreadsheet`, m.grid && ref.grid && m.grid.font === ref.grid.font, `${m.grid && m.grid.font} vs ${ref.grid && ref.grid.font}`);
      check(`${name}: grid rows are not shorter than a new spreadsheet's`, m.grid && ref.grid && m.grid.heights.every(h => h >= ref.grid.heights[0]), `${JSON.stringify(m.grid && m.grid.heights)} vs ${JSON.stringify(ref.grid && ref.grid.heights)}`);
      check(`${name}: table cell padding and font like a new spreadsheet`, m.static && m.static.padL === ref.static.padL && m.static.padT === ref.static.padT && m.static.font === ref.static.font, `${JSON.stringify(m.static)} vs ${JSON.stringify(ref.static)}`);
      check(`${name}: view page padding, font and row heights like a new spreadsheet`, m.view && ref.view && m.view.padL === ref.view.padL && m.view.padT === ref.view.padT && m.view.font === ref.view.font && m.view.heights.every(h => h >= Math.min(...ref.view.heights)), `${JSON.stringify(m.view)} vs ${JSON.stringify(ref.view)}`);
    }
  } catch (error) { check('script ran', false, String((error && error.stack) || error)); }
  finally { try { if (id) await api('DELETE', `experiments/${id}`); } catch { /* disposable */ } await chrome.close(); }
  const failed = results.filter(r => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
