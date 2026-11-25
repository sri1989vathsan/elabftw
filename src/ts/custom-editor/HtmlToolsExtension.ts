/**
 * "HTML tools" toolbar button: a dropdown of the tools a sysadmin installed. Picking one opens it in the tool workspace
 * beside the page (HtmlToolsPanel), where its "-> eLabFTW" buttons insert into the main text at the cursor.
 */
import type { Editor } from 'tinymce/tinymce';
import { ApiC } from '../api';
import { Notification } from '../Notifications.class';
import { tidyIntoEditor } from '../html-tool-bridge';
import { protocolFromText } from '../protocol-text';

interface InstalledTool {
  id: number;
  name: string;
  description: string;
  enabled: number | boolean;
  bookmarked?: number | boolean;
  hidden?: number | boolean;
}

export const OPEN_HTML_TOOL_EVENT = 'open-html-tool';
export const MANAGE_HTML_TOOLS_EVENT = 'manage-html-tools';

export function registerHtmlToolsExtension(editor: Editor): void {
  editor.ui.registry.addIcon(
    'elabftw-html-tools',
    '<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M4 9h16v10a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19V9Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M9 9V6.5A1.5 1.5 0 0 1 10.5 5h3A1.5 1.5 0 0 1 15 6.5V9M4 13.5h16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  );
  editor.ui.registry.addMenuButton('html-tools', {
    icon: 'elabftw-html-tools',
    tooltip: 'HTML tools: open a tool beside the text and insert its results',
    fetch: callback => {
      ApiC.getJson<InstalledTool[]>('html_tools').then(all => {
        // enabled by the sysadmin (global) and not hidden by this user; the user's bookmarked tools come first
        const tools = all.filter(tool => Number(tool.enabled) === 1 && !Number(tool.hidden))
          .sort((first, second) => Number(Boolean(Number(second.bookmarked))) - Number(Boolean(Number(first.bookmarked))));
        const items = tools.map(tool => ({
          type: 'menuitem' as const,
          text: Number(tool.bookmarked) ? `★ ${tool.name}` : tool.name,
          onAction: () => window.dispatchEvent(new CustomEvent(OPEN_HTML_TOOL_EVENT, { detail: { id: tool.id } })),
        }));
        const tidy = {
          type: 'menuitem' as const,
          text: 'Tidy pasted protocol (select the text first)',
          onAction: () => {
            const selected = editor.selection.getContent({ format: 'text' }).trim();
            if (selected === '') {
              new Notification().error('Select the protocol text to tidy first.');
              return;
            }
            void tidyIntoEditor(editor as unknown as Parameters<typeof tidyIntoEditor>[0], selected).then(done => {
              if (done) {
                new Notification().success('Tidied the protocol into headings, steps and tables');
              } else {
                new Notification().error('Nothing was converted: the text does not clearly look like a protocol.');
              }
            });
          },
        };
        const manage = {
          type: 'menuitem' as const,
          text: 'Manage tools (bookmark, hide)…',
          onAction: () => window.dispatchEvent(new CustomEvent(MANAGE_HTML_TOOLS_EVENT)),
        };
        callback(items.length === 0
          ? [{ type: 'menuitem', text: 'No HTML tools to show', enabled: false }, tidy, manage]
          : [...items, tidy, manage]);
      }).catch(() => callback([{ type: 'menuitem', text: 'Could not load the tools', enabled: false }]));
    },
  });

  // Plain text pasted into the text: when it clearly is a protocol (as the qPCR builder writes it) it is tidied into headings, steps and
  // tables; when it is not sure, the paste goes ahead as it is and nothing is said.
  editor.on('paste', event => {
    // only where the HTML tools are on (the panel exists on the edit page when the feature is on)
    if (!document.getElementById('htmlToolsPanel')) return;
    const data = (event as ClipboardEvent).clipboardData;
    const plain = data?.getData('text/plain') ?? '';
    if (!data || data.getData('text/html') !== '' || protocolFromText(plain) === null) return;
    event.preventDefault();
    void tidyIntoEditor(editor as unknown as Parameters<typeof tidyIntoEditor>[0], plain).then(done => {
      if (done) new Notification().success('Tidied the pasted protocol (Ctrl+Z undoes it)');
    });
  });
}
