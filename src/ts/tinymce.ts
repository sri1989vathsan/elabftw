/**
 * @author Nicolas CARPi <nico-git@deltablot.email>
 * @copyright 2012 Nicolas CARPi
 * @see https://www.elabftw.net Official website
 * @license AGPL-3.0
 * @package elabftw
 */
import tinymce from 'tinymce/tinymce';
import { Editor } from 'tinymce/tinymce';
import i18next from './i18n';
import type { DropzoneFile } from 'dropzone';
import 'tinymce/models/dom';
import 'tinymce/icons/default';
import 'tinymce/themes/silver';
// Note about tinymce css stuff: this page https://www.tiny.cloud/docs/tinymce/6/webpack-es6-npm/ just doesn't work as advertised
// so it's easier to simply copy/extract the css files to web/assets/tinymce_skins instead via the yarn-plugin-tinymce.js
import 'tinymce/plugins/accordion';
import 'tinymce/plugins/advlist';
import 'tinymce/plugins/anchor';
import 'tinymce/plugins/autolink';
import 'tinymce/plugins/autoresize';
import 'tinymce/plugins/autosave';
import 'tinymce/plugins/charmap';
import 'tinymce/plugins/code';
import 'tinymce/plugins/codesample';
import 'tinymce/plugins/emoticons';
import 'tinymce/plugins/fullscreen';
import 'tinymce/plugins/image';
import 'tinymce/plugins/insertdatetime';
import 'tinymce/plugins/link';
import 'tinymce/plugins/lists';
import 'tinymce/plugins/media';
import 'tinymce/plugins/pagebreak';
import 'tinymce/plugins/preview';
import 'tinymce/plugins/save';
import 'tinymce/plugins/searchreplace';
import 'tinymce/plugins/table';
import 'tinymce/plugins/template';
import 'tinymce/plugins/visualblocks';
import 'tinymce/plugins/visualchars';
import '../js/tinymce-langs/ca_ES.js';
import '../js/tinymce-langs/cs_CZ.js';
import '../js/tinymce-langs/de_DE.js';
import '../js/tinymce-langs/el_GR.js';
import '../js/tinymce-langs/en_GB.js';
import '../js/tinymce-langs/en_US.js';
import '../js/tinymce-langs/es_ES.js';
import '../js/tinymce-langs/et_EE.js';
import '../js/tinymce-langs/fi_FI.js';
import '../js/tinymce-langs/fr_FR.js';
import '../js/tinymce-langs/id_ID.js';
import '../js/tinymce-langs/it_IT.js';
import '../js/tinymce-langs/ja_JP.js';
import '../js/tinymce-langs/ko_KR.js';
import '../js/tinymce-langs/nl_BE.js';
import '../js/tinymce-langs/pl_PL.js';
import '../js/tinymce-langs/pt_BR.js';
import '../js/tinymce-langs/pt_PT.js';
import '../js/tinymce-langs/ru_RU.js';
import '../js/tinymce-langs/sk_SK.js';
import '../js/tinymce-langs/sl_SI.js';
import '../js/tinymce-langs/uz_UZ.js';
import '../js/tinymce-langs/zh_CN.js';
import '../js/tinymce-langs/zh_TW.js';
import '../js/tinymce-plugins/mention/plugin.js';
import { EntityType, Model } from './interfaces';
import { reloadElements, escapeExtendedQuery, updateEntityBody, getNewIdFromPostRequest, setEntitySaveState } from './misc';
import { ApiC } from './api';
import type { MathJaxObject } from '@mathjax/src/js/components/startup.js';
declare const MathJax: MathJaxObject;
import { entity } from './getEntity';
import { isDarkTheme } from './theme';
import { registerCustomEditorExtensions } from './custom-editor';
import { printEverything, printMainText } from './print-main-text';

// AUTOSAVE
const doneTypingInterval = 7000;  // time in ms between end of typing and save

function isOverCharLimit(): boolean {
  const body = tinymce.get(0).getBody();
  const text = tinymce.trim(body.innerText || body.textContent);
  return text.length > 1000000;
}

// user finished typing, save work
function doneTyping(): void {
  if (isOverCharLimit()) {
    alert('Too many characters!!! Cannot save properly!!!');
    return;
  }
  updateEntityBody();
}

// Object to hold control data for selected image
const tinymceEditImage = {
  selected: false,
  uploadId: 0,
  filename: 'unknown.png',
  reset: function(): void {
    this.selected = false;
    this.uploadId = 0;
    this.filename = 'unknown.png';
  },
};

// see issue about adding an interface for this object: https://github.com/tinymce/tinymce/issues/7982
interface TinyMCEBlobInfo {
  blob(): Blob;
  name(): string;
}

/**
 * This function handles image uploads dropped in the editor or uploaded with the Image plugin
 */
const imagesUploadHandler = (blobInfo: TinyMCEBlobInfo) => new Promise((resolve, reject) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dropzoneEl = document.getElementById('elabftw-dropzone') as any;
  const dropZone = dropzoneEl.dropzone;
  // when a file is added to dropZone (and uploaded), hook into the "complete" event
  // and reload uploadsDiv so we can grab the image url to replace the blob in the editor
  dropZone.on('complete', () => {
    if (dropZone.getUploadingFiles().length === 0 && dropZone.getQueuedFiles().length === 0) {
      reloadElements(['uploadsDiv']).then(() => {
        resolve(document.getElementById('last-uploaded-link').dataset.url);
      });
    }
  });
  // Edgecase for editing an image using tinymce ImageTools
  // Check if it was selected. This is set by an event hook below
  if (tinymceEditImage.selected === true) {
    // Note: confirm will trigger the SelectionChange event hook below again
    if (confirm(i18next.t('replace-edited-file'))) {
      const formData = new FormData();
      const newfilecontent = new File(
        [blobInfo.blob()],
        tinymceEditImage.filename,
        { lastModified: new Date().getTime(), type: blobInfo.blob().type },
      );
      formData.set('file', newfilecontent);
      // prevent the browser from redirecting us
      formData.set('extraParam', 'noRedirect');
      // because the upload id is set this will replace the file directly
      fetch(`api/v2/${entity.type}/${entity.id}/${Model.Upload}/${tinymceEditImage.uploadId}`, {
        method: 'POST',
        body: formData,
      }).then(resp => {
        const newId = getNewIdFromPostRequest(resp);
        // fetch info about the newly created upload
        return ApiC.getJson(`${entity.type}/${entity.id}/${Model.Upload}/${newId}`);
      }).then(json => {
        resolve(`app/download.php?f=${json.long_name}&storage=${json.storage}`);
        // save here because using the old real_name will not return anything from the db (status is archived now)
        updateEntityBody();
        reloadElements(['uploadsDiv']);
      });
    } else {
      // Revert changes if confirm is cancelled
      // ToDo: several times undo, e.g. if user rotated twice 90° but does not confirm the change
      tinymce.activeEditor.undoManager.undo();
      reject('Action cancelled');
    }
  // If the blob has no filename, ask for one. (Firefox edgecase: Embedded image in Data URL)
  } else if (typeof blobInfo.name() === 'undefined') {
    const filename = prompt('Enter filename with extension e.g. .jpeg');
    if (typeof filename !== 'undefined' && filename !== null) {
      const file = new File([blobInfo.blob()], filename, { lastModified: new Date().getTime(), type: blobInfo.blob().type }) as DropzoneFile;
      dropZone.addFile(file);
    } else {
      // Just disregard the edit if the name prompt is cancelled
      tinymce.activeEditor.undoManager.undo();
      reject('Action cancelled');
    }
  } else {
    dropZone.addFile(blobInfo.blob());
  }
});

/**
 * TinyMCE renders editable content in an iframe, so account palette variables
 * do not inherit from the eLabFTW page. Copy the resolved application palette
 * into the editor document to keep the writing surface coordinated too.
 */
function getEditorPaletteStyle(): string {
  const rootStyle = getComputedStyle(document.documentElement);
  const variableNames = [
    '--white',
    '--mainbackground',
    '--highlighted',
    '--superlight',
    '--firstlevel',
    '--secondlevel',
    '--thirdlevel',
    '--medium',
    '--mediumstrong',
    '--strongest',
    '--primary',
    '--secondary',
    '--secondary-muted',
    '--elabblue',
    '--lightblue',
    '--darkblue',
  ];
  const variables = variableNames
    .map(name => `${name}:${rootStyle.getPropertyValue(name).trim()}`)
    .join(';');
  return `:root{${variables}}html,body{background-color:var(--white);color:var(--strongest)}a{color:var(--primary)}`;
}

function getAssetVersionQuery(): string {
  const mainBundle = document.querySelector<HTMLScriptElement>('script[src*="/assets/main.bundle.js"]');
  if (!mainBundle?.src) return '';
  return new URL(mainBundle.src).search;
}

// options for tinymce to pass to tinymce.init()
export function getTinymceBaseConfig(page: string): object {
  // Shared between the autosave keydown/keyup handlers in setup() and the
  // manual save_onsavecallback below, so a manual save can cancel a pending
  // autosave instead of racing it.
  let typingTimer;
  let plugins = 'accordion advlist anchor autolink autoresize table searchreplace code fullscreen insertdatetime charmap lists save image media link pagebreak codesample template mention visualblocks visualchars emoticons preview';
  // Grouped by function: file/history, then all text/paragraph formatting
  // together, then the standalone Insert-menu, then all individual insert
  // actions (including table tools, since they act on what you just
  // inserted) together, then everything else.
  // Table alignment (outdent/indent) and sortable-table toggle live inside
  // the insert-data-table dropdown itself (see SpreadsheetExtension.ts)
  // rather than as their own toolbar buttons.
  let toolbar1 = 'custom-save preview | undo redo | styles fontsize bold italic underline strikethrough superscript subscript | forecolor backcolor format-painter remove-formatting | alignleft aligncenter alignright alignjustify | bullist numlist checklist | outdent indent elabftw-insert-menu | adddate experiment-title spreadsheet-tools note-options image-options | charmap emoticons codesample guide-help';
  if (!document.getElementById('documentTitle')) {
    toolbar1 = toolbar1.replace('experiment-title ', '');
  }
  // the HTML tools button only exists when the feature is on (the panel is rendered)
  if (document.getElementById('htmlToolsPanel')) {
    toolbar1 = toolbar1.replace('spreadsheet-tools ', 'spreadsheet-tools html-tools ');
  }
  let removedMenuItems = 'newdocument, image, anchor';
  let fileMenuItems = 'preview | printEverything printMainText';
  if (page === 'edit') {
    fileMenuItems = 'restoredraft | saveAndGoBack ' + fileMenuItems;
    plugins += ' autosave';
    // Image is an entry of the Insert dropdown (see UnifiedInsertExtension.ts), not a toolbar button;
    // let Image in menu
    removedMenuItems = 'newdocument, anchor';
  }
  // (The PyRAT mouse button is registered by MouseLinkExtension but is not on the toolbar.)
  if (page === 'edit' && entity.type === EntityType.Experiment) {
    // searchable/favouritable template picker, in addition to the stock
    // Insert > Template… menu item still driven by the templates: callback below.
    // Kept next to insert-data-table (links/date/title/divider/note/spreadsheet
    // group) rather than off in the table-tools group.
    // (Insert template now lives in the Insert dropdown, not as its own toolbar button.)
  }

  const isDark = isDarkTheme();
  const tinymceContentCss = `/assets/tinymce_content.min.css${getAssetVersionQuery()}`;
  const templateEndpoint = (entity.type === EntityType.Experiment || entity.type === EntityType.Template)
    ? EntityType.Template
    : EntityType.ItemType;
  const entityToolbar = document.getElementById('entityToolbar') as HTMLElement;
  let isToolbarSticky = false;
  if (entityToolbar) {
    document.documentElement.style.setProperty('--toolbar-height', `${entityToolbar.offsetHeight ?? 0}px`);
    isToolbarSticky = true;
  }

  return {
    selector: '.mceditable',
    table_default_styles: {
      'min-width':'25%',
    },
    // Dragging a column boundary grows/shrinks the table itself instead of
    // squeezing the neighbouring column to compensate — this matches how a
    // spreadsheet is expected to behave (widen one column without visually
    // shrinking every other one), at the cost of the same drag also being
    // able to grow/shrink a plain table's total width.
    table_column_resizing: 'resizetable',
    table_resize_bars: true,
    // Without this, TinyMCE's default 'auto' mode writes column widths as
    // percentages whenever the table's own width is itself relative (%) --
    // which it usually is, from resizing the table itself via its corner
    // handles. Percentage widths get recalculated relative to the table's
    // available width on every reflow, so editing a cell's text (even just
    // Backspace) can visibly resize *other*, untouched columns. 'fixed'
    // makes TinyMCE always write pixel widths instead, which stay put
    // regardless of content changes.
    table_sizing_mode: 'fixed',
    // 'table' alone was silently disabling image resize handles too --
    // restrict to what actually needs the custom table behavior, and let
    // images keep their normal resize handles. A spreadsheet table is
    // excluded: it's visually hidden behind its own live editor overlay
    // (see SpreadsheetExtension.ts), and TinyMCE's own resize handles were
    // still drawing/interactive around it underneath -- a click landing on
    // one instead of the overlay could shrink the (invisible) real table
    // to nothing, which then hides the overlay standing in for it too.
    //
    // figure.image is listed too: a picture with a caption sits in a figure,
    // and clicking it selects the figure, not the <img>. Without it in this
    // list no handles appeared and a captioned picture could not be resized.
    // Dragging a handle on the figure resizes the picture inside it.
    object_resizing: 'table:not(.elabftw-spreadsheet),img,figure.image',
    browser_spellcheck: true,
    // location of the skin directory
    skin_url: isDark ? '/assets/tinymce_skins_dark' : '/assets/tinymce_skins',
    skin: isDark ? 'oxide-dark' : 'oxide',
    // TinyMCE loads content CSS inside its iframe, so carry over the main
    // bundle's cache-buster to avoid stale custom editor styles.
    content_css: isDark ? [`/assets/tinymce_content_dark.min.css${getAssetVersionQuery()}`, tinymceContentCss] : [tinymceContentCss],
    // Keep an empty document large enough to click and place the caret. The
    // autoresize plugin otherwise collapses a blank editor to an impractically
    // small strip on some layouts.
    content_style: `${getEditorPaletteStyle()}html{min-height:0!important}body.mce-content-body{box-sizing:border-box;min-height:12rem!important;cursor:text}img{max-width:100%;height:auto}`,
    emoticons_database_url: 'assets/tinymce_emojis.js',
    // remove the "Upgrade" button
    promotion: false,
    autoresize_bottom_margin: 16,
    // autoresize plugin will disallow manually resizing, but setting resize to true will make the scrollbar disappear
    //resize: true,
    plugins: plugins,
    // A custom handler below also supports paragraphs/headings and keeps focus
    // inside the editor, so disable the lists plugin's overlapping Tab handler.
    lists_indent_on_tab: false,
    pagebreak_split_block: true,
    pagebreak_separator: '<div class="page-break"></div>',
    // never collapsed: no "..." button, every button is always shown and the toolbar wraps onto more rows when the window is narrow
    // (the single `toolbar` option: toolbar_mode does not apply to toolbar1/toolbar2)
    toolbar: toolbar1,
    toolbar_mode: 'wrap',
    // this addresses CVE-2024-29881, it defaults to true in 7.0, so can be removed in tiny 7.0 TODO
    convert_unsafe_embeds: true,
    // Keep TinyMCE's general heading/format text patterns disabled. Focused
    // list shortcuts are implemented in setup() below.
    text_patterns: false,
    removed_menuitems: removedMenuItems,
    image_caption: true,
    images_reuse_filename: false, // if set to true the src url gets a date appended
    images_upload_credentials: true,
    images_upload_handler: imagesUploadHandler,
    // use undocumented callback function to asynchronously get the templates
    // see https://github.com/tinymce/tinymce/issues/5637#issuecomment-624982699
    templates: (callback): void => {
      // add full param to get the body
      ApiC.getJson(`${templateEndpoint}?full=1`).then(json => {
        const res = [];
        json.forEach(tpl => {
          res.push({'title': tpl.title, 'description': '', 'content': tpl.body});
        });
        callback(res);
      });
    },
    contextmenu: false,
    paste_data_images: Boolean(page === 'edit'),
    // use the preprocessing function on paste event to fix the bgcolor attribute from libreoffice into proper background-color style
    paste_preprocess: function(plugin, args) {
      args.content = args.content.replaceAll('bgcolor="', 'style="background-color:');
      const pasteContainer = document.createElement('div');
      pasteContainer.innerHTML = args.content;
      const isElabftwRichSelection = Boolean(
        pasteContainer.querySelector('[data-elabftw-rich-selection]'),
      );
      pasteContainer.querySelectorAll('[data-elabftw-rich-selection]').forEach(marker => {
        marker.replaceWith(...Array.from(marker.childNodes));
      });
      // Google Sheets (and some Excel/LibreOffice exports) set each
      // column's width through a <style> block with per-class rules (e.g.
      // ".s0 { width: 75px }" applied to cells by class), not through an
      // inline style or a width attribute -- stripping those per-element,
      // as done below, left this block completely untouched, so its class
      // selectors kept forcing the same narrow widths regardless. Dropped
      // entirely for the same reason table/col/cell widths are: a pasted
      // table's own layout should come from spreadsheetToHTML()/the
      // browser's natural table sizing, not whatever the source app's
      // styling happened to be.
      if (!isElabftwRichSelection) {
        pasteContainer.querySelectorAll('style').forEach(style => style.remove());
      }
      pasteContainer.querySelectorAll<HTMLTableElement>('table').forEach(table => {
        // Internal rich copies already contain the complete safe table style,
        // spreadsheet data and display preset. Do not normalize them into a
        // generic pasted table or discard their explicit dimensions.
        if (isElabftwRichSelection) return;
        // A copy of a whole spreadsheet table (selected in the editor, then Ctrl+C) carries no marker, but the table
        // holds its own data and column widths: the table width and the <col> widths are the layout of the sheet, not
        // leftovers of another application, so they stay. Tables from Excel, Sheets or Word never have this attribute.
        if (table.hasAttribute('data-spreadsheet')) return;
        table.removeAttribute('width');
        table.style.removeProperty('width');
        // table-layout: fixed (Word/Excel set it routinely) sizes columns
        // from the specified table width and first-row cells alone, never
        // from content -- left in place, it can fight .elabftw-pasted-table's
        // own width: max-content below (meant to size the whole table from
        // its actual content, auto-layout style) in browser-dependent ways,
        // rather than reliably falling back to it.
        table.style.removeProperty('table-layout');
        table.classList.add('elabftw-pasted-table');
        if (!table.getAttribute('style')?.trim()) table.removeAttribute('style');
        // Word/Excel/Sheets clipboard HTML encodes each column's width
        // explicitly -- on a <col>, on every <td>/<th>, or (Word especially)
        // on a <p>/<span> it wraps a cell's own text in, whose "mso-"
        // styling carries the real pixel width rather than the <td> itself
        // -- stripping only the outer <table>'s own width above left all of
        // those untouched, so every column still rendered at whatever
        // narrow, fixed width the source application happened to use
        // regardless of how much text it actually held (the table's own
        // width: max-content, set by CSS for .elabftw-pasted-table, only
        // sizes the table as a whole; it can't override an explicit width
        // on a descendant, however deeply nested). Reported as pasted
        // tables coming in with very narrow columns even when they contain
        // a lot of text. Every descendant gets the same treatment rather
        // than only <col>/<td>/<th> specifically, since Word's own nested
        // wrapper is neither -- <img> is the one deliberate exception: an
        // embedded image's own width is a real, deliberate display size,
        // not table layout left over from the source app, and stripping it
        // would make it render at whatever oversized natural resolution it
        // was captured at.
        table.querySelectorAll<HTMLElement>(':scope *:not(img)').forEach(el => {
          el.removeAttribute('width');
          el.style.removeProperty('width');
          el.style.removeProperty('min-width');
          el.style.removeProperty('max-width');
          if (!el.getAttribute('style')?.trim()) el.removeAttribute('style');
        });
      });
      args.content = pasteContainer.innerHTML;
    },
    // also add it to Filter.php in Attr.AllowedClasses
    codesample_languages: [
      {text: 'Bash', value: 'bash'},
      {text: 'C', value: 'c'},
      {text: 'C++', value: 'cpp'},
      {text: 'CSS', value: 'css'},
      {text: 'Diff', value: 'diff'},
      {text: 'Fortran', value: 'fortran'},
      {text: 'Go', value: 'go'},
      {text: 'Igor', value: 'igor'},
      {text: 'Java', value: 'java'},
      {text: 'JavaScript', value: 'javascript'},
      {text: 'Json', value: 'json'},
      {text: 'Julia', value: 'julia'},
      {text: 'Latex', value: 'latex'},
      {text: 'Lua', value: 'lua'},
      {text: 'Makefile', value: 'makefile'},
      {text: 'Matlab', value: 'matlab'},
      {text: 'Perl', value: 'perl'},
      {text: 'PHP', value: 'php'},
      {text: 'Python', value: 'python'},
      {text: 'R', value: 'r'},
      {text: 'Ruby', value: 'ruby'},
      {text: 'Rust', value: 'rust'},
      {text: 'SQL', value: 'sql'},
      {text: 'Tcl', value: 'tcl'},
      {text: 'VHDL', value: 'vhdl'},
      {text: 'YAML', value: 'yaml'},
    ],
    codesample_global_prismjs: true,
    language: document.getElementById('user-prefs').dataset.lang,
    charmap_append: [
      [0x2640, 'female sign'],
      [0x2642, 'male sign'],
      [0x25A1, 'white square'],
      [0x2702, 'black scissors'],
      [0x21BB, 'clockwise open circle arrow'],
    ],
    height: 240,
    min_height: 240,
    mentions: {
      // use # for autocompletion
      delimiter: ['#'],
      // get the source from json with get request
      source: function(query: string, process: (data) => void): void {
        query = escapeExtendedQuery(query);
        if (query.length < 1) {
          return;
        }
        // grab experiments and items
        const expjson = ApiC.getJson(`${EntityType.Experiment}?limit=12&scope=3&fastq=${query}`);
        const itemjson = ApiC.getJson(`${EntityType.Item}?limit=12&scope=3&fastq=${query}`);
        // and merge them into one
        Promise.all([expjson, itemjson]).then(values => {
          process(values[0].concat(values[1]));
        });
      },
      insert: function(selected): string {
        const endpoint = selected.type === 'items' ? 'items_links' : 'experiments_links';
        ApiC.post(`${entity.type}/${entity.id}/${endpoint}/${selected.id}`)
          .then(() => reloadElements(['linksDiv']));
        const category = selected.category_title ? `${selected.category_title} - `: '';
        return `<span><a href='${selected.page}?mode=view&id=${selected.id}'>${category}${selected.title}</a></span>`;
      },
    },
    mobile: {
      plugins: [ 'autolink', 'image', 'link', 'lists', 'save', 'table', 'mention' ],
    },
    // use a custom function for the save button in toolbar
    save_onsavecallback: async (): Promise<void> => {
      // Cancel any pending autosave -- otherwise it can fire right after
      // this manual save and race it with stale content.
      clearTimeout(typingTimer);
      await updateEntityBody();
    },
    // keyboard shortcut to insert today's date at cursor in editor
    menu: {
      file: { title: 'File', items: fileMenuItems },
      // TinyMCE's own default Insert menu, as confirmed live (Insert >
      // in the classic menu bar: Image, Link, Media, Insert template,
      // Code sample, Table, Accordion, Special character, Emojis,
      // Horizontal line, Page break, Date/time -- i.e. 'image link media
      // template codesample inserttable accordion charmap emoticons hr
      // pagebreak insertdatetime'), with elabftw-insert-spreadsheet (see
      // SpreadsheetExtension.ts) added right after 'inserttable' so
      // "Spreadsheet" sits next to "Table", the same relationship they
      // already have in the insert-data-table toolbar button's own menu.
      // Copy table / copy selection with formatting live here (and in the Table menu), not on the toolbar.
      edit: {
        title: 'Edit',
        items: 'undo redo | cut copy paste pastetext | elabftw-copy-table elabftw-copy-selection | selectall | searchreplace',
      },
      insert: {
        title: 'Insert',
        items: 'image link media codesample inserttable elabftw-insert-spreadsheet elabftw-insert-well-plate '
          + 'accordion charmap emoticons hr pagebreak insertdatetime',
      },
    },
    setup: (editor: Editor): void => {
      registerCustomEditorExtensions(editor);
      // use event SkinLoaded instead of init so we're sure skinNode is present
      editor.on('SkinLoaded', () => {
        // prevent skin.min.css from changing appearance of .mce-preview-body element
        const skinNode = document.querySelector('[rel=stylesheet][href$="/skin.min.css"]') as HTMLLinkElement;
        const skinCSS = skinNode.sheet;
        Array.from(skinCSS.cssRules).forEach((rule, index) => {
          if (rule instanceof CSSStyleRule) {
            const selectors = rule.selectorText.split(',');
            const modifiedSelectors = selectors.map((selector) => selector.trim() + ':not(.mce-preview-body *)').join(',');
            rule.selectorText = modifiedSelectors;
            skinCSS.deleteRule(index);
            skinCSS.insertRule(rule.cssText, index);
          }
        });
      });
      // set default line height to 1 (is 1.4 for some reason)
      editor.on('init', () => {
        // doing this will give focus to the editor, which is OK for entities but on admin page it's not wanted, so avoid it
        if (page !== 'admin' && page !== 'sysconfig') {
          // the editor takes the focus on its own (the command below, and later its layout), which scrolls the page down to the
          // description: the page opens at the top, and stays there unless the user does something on it
          // (only an editor that starts while the page loads: one the user opens later is left alone)
          let touched = performance.now() > 8000;
          const touch = (): void => {
            touched = true;
          };
          ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(name => document.addEventListener(name, touch, { once: true, capture: true, passive: true }));
          const toTop = (): void => {
            if (touched) {
              return;
            }
            if (editor.hasFocus()) {
              editor.getWin().blur();
            }
            if (document.activeElement instanceof HTMLElement && document.activeElement.tagName === 'IFRAME') {
              document.activeElement.blur();
            }
            if (window.scrollY !== 0) {
              window.scrollTo(0, 0);
            }
          };
          editor.execCommand('lineheight', false, '1');
          toTop();
          window.requestAnimationFrame(toTop);
          [150, 400, 800, 1500, 2500].forEach(delay => window.setTimeout(toTop, delay));
          // the editor also takes the focus back when the window gets it (the tab is shown again): same until the user acts
          const again = (): void => {
            window.setTimeout(toTop, 0);
            window.setTimeout(toTop, 120);
          };
          editor.on('focus', again);
          window.addEventListener('focus', again);
          document.addEventListener('visibilitychange', again);
        }
        // The link plugin's own default shortcut is the same Meta/Ctrl+K used
        // app-wide for the command palette. Free it up so Cmd+K always opens
        // the palette, everywhere, instead of doing something different
        // depending on whether the cursor happens to be in the editor.
        editor.shortcuts.remove('meta+k');
        editor.addShortcut('meta+k', 'Search and commands', () => {
          document.dispatchEvent(new CustomEvent('elabftw-open-command-palette'));
        });
        // The autoresize plugin computes its initial height before the
        // toolbar (save-state indicator, insert menu, etc.) has finished
        // settling into its final layout, so the editor renders far taller
        // than its content until the next recompute -- which focus happens
        // to trigger, making it "shrink" only once clicked into. Force one
        // extra recompute once everything has actually settled.
        window.setTimeout(() => editor.dispatch('ResizeContent'), 100);
        // Same settling problem, but for a spreadsheet overlay's own
        // position/size sync (SpreadsheetExtension.ts): it's normally kept
        // current by a continuous requestAnimationFrame loop, but that loop
        // only starts once a table first becomes visible, which can itself
        // land before the surrounding chrome has finished settling -- same
        // as mceAutoResize above, only clicking into the editor happened to
        // trigger a NodeChange that re-measured everything fresh. Ask it to
        // re-measure right away too, at each of the same checkpoints.
        window.dispatchEvent(new CustomEvent('elabftw-spreadsheet-resync'));
      });
      // Hook into the blur event - Finalize potential changes to images if user clicks outside of editor
      editor.on('blur', () => {
        // this will trigger the images_upload_handler event hook defined further above
        editor.uploadImages();
      });
      // Hook into the SelectionChange event - This is to make sure we reset our control variable correctly
      editor.on('SelectionChange', () => {
        // Check if the user has selected an image
        if (editor.selection.getNode().tagName === 'IMG') {
          tinymceEditImage.selected = true;
          // Save all the details needed for replacing upload
          // Then check for and get those details when you are handling file uploads
          const selectedImage = (editor.selection.getNode() as HTMLImageElement);
          const searchParams = new URL(selectedImage.src).searchParams;
          // Get all the uploads from that entity
          ApiC.getJson(`${entity.type}/${entity.id}/${Model.Upload}`).then(json => {
            // Now find the one corresponding to the image selected in the body
            const upload = json.find(upload => upload.long_name === searchParams.get('f'));
            if (!upload) {
              return;
            }
            // Get id and filename (real_name) from this
            // this allows us to know which corresponding upload is selected so we can replace it if needed (after a crop for instance)
            tinymceEditImage.uploadId = upload.id;
            tinymceEditImage.filename = upload.real_name;
          });
        } else if (tinymceEditImage.selected === true) {
          // delay reset a bit so that images_upload_handler gets called first and can finish
          setTimeout(() => {
            tinymceEditImage.reset();
          }, 50);
        }
      });
      editor.on('GetContent', (e) => {
        // prevent tables width from being set to "auto" and cause pdf export issues (see #5601)
        e.content = e.content.replace(/(<table[^>]*?)\sstyle="[^"]*?width\s*:\s*auto;?[^"]*?"([^>]*?>)/gi, '$1$2');
        // fix internal links on pasting with shortcut (&amp; → &). see #6291
        e.content = e.content.replace(/href="([^"]*\.php\?mode=(?:view|edit)[^"]*?)&amp;([^"]*?)"/g, 'href="$1&$2"');
      });

      // floppy disk icon from COLLECTION: Zest Interface Icons LICENSE: MIT License AUTHOR: zest
      editor.ui.registry.addIcon('customSave', '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path fill-rule="evenodd" clip-rule="evenodd" d="M4 5a1 1 0 0 1 1-1h2v3a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V4h.172a1 1 0 0 1 .707.293l2.828 2.828a1 1 0 0 1 .293.707V19a1 1 0 0 1-1 1h-1v-7a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1v7H5a1 1 0 0 1-1-1V5Zm4 15h8v-6H8v6Zm6-16H9v2h5V4ZM5 2a3 3 0 0 0-3 3v14a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V7.828a3 3 0 0 0-.879-2.12l-2.828-2.83A3 3 0 0 0 16.172 2H5Z" /></svg>'), // eslint-disable-line

      editor.ui.registry.addButton('custom-save', {
        icon: 'customSave',
        tooltip: 'Save',
        onAction: function() {
          editor.execCommand('mceSave');
        },
      });
      // "i" at the end of the toolbar: opens the guide card that explains these buttons
      editor.ui.registry.addButton('guide-help', {
        icon: 'help',
        tooltip: 'About these buttons in the guide',
        onAction: () => {
          const opener = document.createElement('button');
          opener.type = 'button';
          opener.hidden = true;
          opener.dataset.action = 'open-guide-card';
          opener.dataset.card = 'guide-editor-toolbar';
          // the page's click dispatcher listens on #container
          (document.getElementById('container') ?? document.body).append(opener);
          opener.click();
          opener.remove();
        },
      });
      // save and go back button for toolbar, inside "File" menu.
      // File > Print is now Print everything (the whole entry: main text with its spreadsheets and plates, steps,
      // links, files and comments) and Print main text, which prints only the main text as the table of contents does.
      editor.ui.registry.addMenuItem('printEverything', {
        text: 'Print everything',
        icon: 'print',
        shortcut: 'Meta+P',
        onAction: () => printEverything(editor.getBody()),
      });
      editor.ui.registry.addMenuItem('printMainText', {
        text: 'Print main text',
        icon: 'print',
        onAction: () => printMainText(editor.getBody()),
      });
      editor.ui.registry.addMenuItem('saveAndGoBack', {
        text: i18next.t('save-and-go-back'),
        icon: 'customSave',
        onAction: () => {
          const btn = document.querySelector('[data-action="update-entity-body"][data-redirect]') as HTMLButtonElement;
          // eslint-disable-next-line @typescript-eslint/no-unused-expressions
          btn ? btn.click() : editor.execCommand('mceSave');
        },
      });
      // on edit page there is an autosave triggered
      if (page === 'edit') {
        editor.on('Dirty', () => setEntitySaveState('unsaved'));
        editor.on('keydown', () => clearTimeout(typingTimer));
        editor.on('keyup', () => {
          clearTimeout(typingTimer);
          typingTimer = setTimeout(doneTyping, doneTypingInterval);
        });
        // A cell committed in a spreadsheet grid counts as typing too (see dispatchKeyupForAutosave)
        const restartAutosave = (): void => {
          clearTimeout(typingTimer);
          typingTimer = setTimeout(doneTyping, doneTypingInterval);
        };
        window.addEventListener('elabftw-spreadsheet-edited', restartAutosave);
        editor.on('remove', () => window.removeEventListener('elabftw-spreadsheet-edited', restartAutosave));
      }

    },
    style_formats_merge: true,
    style_formats: [
      {
        title: 'Image Left',
        selector: 'img',
        styles: {
          'float': 'left',
          'margin': '0 10px 0 10px',
        },
      }, {
        title: 'Image Right',
        selector: 'img',
        styles: {
          'float': 'right',
          'margin': '0 0 10px 10px',
        },
      },
    ],
    toolbar_sticky: isToolbarSticky,
    toolbar_sticky_offset: isToolbarSticky ? ((document.querySelector<HTMLElement>('.sticky-navbar')?.offsetHeight ?? 0) + (entityToolbar?.offsetHeight ?? 0)) : 0,
    // render MathJax for TinyMCE preview
    init_instance_callback: (editor) => {
      // toolbar_sticky_offset above is only this instance's starting value.
      // TinyMCE reads it fresh on every scroll/resize-triggered docking
      // recalculation (it's a live option lookup, not cached at init), so
      // keeping it in sync here is enough to track the navbar/entity
      // toolbar's own show/hide state instead of going stale and causing a
      // jump right as this toolbar reaches sticky range.
      if (isToolbarSticky) {
        const updateStickyOffset = (event: Event): void => {
          const offset = (event as CustomEvent<{ offset: number }>).detail?.offset;
          if (typeof offset === 'number') editor.options.set('toolbar_sticky_offset', offset);
        };
        window.addEventListener('elabftw-sticky-offset-changed', updateStickyOffset);
        editor.on('remove', () => window.removeEventListener('elabftw-sticky-offset-changed', updateStickyOffset));
      }
      // The command and TinyMCE's own key handler size the frame with different bottom margins (the command ignores
      // autoresize_bottom_margin), so mixing them made it jump by that margin on every key. Everything here asks for
      // a resize with the ResizeContent event instead, the same path the plugin takes itself.
      // Recalculate from the loaded document instead of retaining TinyMCE's
      // provisional iframe height. Without this, edit mode can initially
      // expose a long empty scrolling region until the editor receives focus.
      window.requestAnimationFrame(() => editor.dispatch('ResizeContent'));
      window.requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('elabftw-spreadsheet-resync')));
      // The frame above can still fire before the iframe's own fonts finish
      // loading, so the initial height is measured against fallback-font
      // metrics; TinyMCE only recalculates again on its next trigger (a
      // click, which fires NodeChange), which is why the editor visibly
      // shrinks the moment it's clicked. Recheck once those fonts are
      // actually ready so the correct height shows up without needing focus.
      editor.getDoc()?.fonts?.ready.then(() => editor.dispatch('ResizeContent'));
      editor.getDoc()?.fonts?.ready.then(() => window.dispatchEvent(new CustomEvent('elabftw-spreadsheet-resync')));
      // The autoresize plugin only re-measures on keyup/NodeChange, so the
      // bottom edge visibly lags Enter until the key is released. Re-measure
      // as soon as the new line exists (the input event) and once more on the
      // next frame, when the layout has settled.
      // Each measure lays out the whole text, which on a long entry costs more than the
      // keystroke itself. Plain typed characters only need one measure per frame, off the
      // key's path; anything that can change the height at once (a new line, a paste, a
      // delete, undo) is still measured immediately, as before.
      let resizeFramePending = false;
      editor.on('input', (event: Event) => {
        const inputType = (event as InputEvent).inputType ?? '';
        if (inputType === 'insertText' || inputType === 'insertCompositionText') {
          if (resizeFramePending) return;
          resizeFramePending = true;
          window.requestAnimationFrame(() => {
            resizeFramePending = false;
            if (!editor.removed) editor.dispatch('ResizeContent');
          });
          return;
        }
        editor.dispatch('ResizeContent');
        window.requestAnimationFrame(() => editor.dispatch('ResizeContent'));
      });
      editor.on('ExecCommand', (e) => {
        if (e.command == 'mcePreview') {
          // declaration as iFrame element required to avoid errors with getting srcdoc property
          const iframe = (document.querySelector('iframe.tox-dialog__iframe') as HTMLIFrameElement);
          if (iframe) {
            iframe.onload = async () => {
              const tinyDiv = document.createElement('div');
              tinyDiv.setAttribute('class', 'mce-content-body mce-preview-body');
              Array.from(iframe.contentDocument.body.childNodes).forEach((node) => {
                tinyDiv.append(node);
              });
              // iframe replaced with div element because MathJax otherwise doesn't render menus properly; see #5295
              iframe.replaceWith(tinyDiv);
              await MathJax.typesetPromise().catch(error => console.error(error));
            };
          }
        }
      });
    },
  };
}
