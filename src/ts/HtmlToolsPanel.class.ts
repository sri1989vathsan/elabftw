/**
 * @author eLabFTW contributors
 * @license AGPL-3.0
 */
import { ApiC } from './api';
import SidePanel from './SidePanel.class';
import { listenForHtmlToolMessages } from './html-tool-bridge';
import { MANAGE_HTML_TOOLS_EVENT, OPEN_HTML_TOOL_EVENT } from './custom-editor/HtmlToolsExtension';

interface HtmlTool {
  id: number;
  name: string;
  description: string;
  enabled: number | boolean;
  version: string;
  launch_url: string;
  bookmarked?: number | boolean;
  hidden?: number | boolean;
}

export default class HtmlToolsPanel extends SidePanel {
  private static readonly WORKSPACE_WIDTH_KEY = 'html-tool-workspace-width';
  private static readonly MIN_WORKSPACE_WIDTH = 360;
  private static readonly MAX_WORKSPACE_WIDTH = 1100;
  private tools: HtmlTool[] = [];
  private loaded = false;
  private loading = false;
  private openToolId: number | null = null;
  private showHidden = false;

  constructor() {
    super('html-tools');
    this.panelId = 'htmlToolsPanel';
    document.getElementById('htmlToolsSearch')?.addEventListener('input', () => this.render());
    document.getElementById('htmlToolMaximize')?.addEventListener('click', () => this.toggleMaximized());
    document.getElementById('htmlToolsRefresh')?.addEventListener('click', () => void this.refresh());
    document.getElementById('htmlToolReload')?.addEventListener('click', () => this.reloadOpenTool());
    document.getElementById('htmlToolClose')?.addEventListener('click', () => this.closeWorkspace());
    window.addEventListener('html-tools-changed', () => {
      if (this.loaded) void this.refresh();
    });
    // the editor's HTML tools toolbar button asks for a tool by id
    window.addEventListener(OPEN_HTML_TOOL_EVENT, event => {
      void this.openToolById((event as CustomEvent<{ id: number }>).detail.id);
    });
    // the editor's HTML tools menu offers "Manage tools": open this panel with the hidden tools shown so they can be brought back
    window.addEventListener(MANAGE_HTML_TOOLS_EVENT, () => {
      this.showHidden = true;
      const panel = document.getElementById('htmlToolsPanel');
      if (panel?.hasAttribute('hidden')) document.getElementById('htmlToolsPanelOpener')?.click();
      if (this.loaded) this.render();
    });
    this.initializeWorkspaceResizer();
    // a tool can send a plate, a table or text to the main text being edited
    listenForHtmlToolMessages(() => (document.getElementById('htmlToolIframe') as HTMLIFrameElement | null)?.contentWindow);
  }

  show(): void {
    super.show();
    if (!this.loaded) void this.loadTools();
  }

  async refresh(): Promise<void> {
    this.loaded = false;
    await this.loadTools();
  }

  private async loadTools(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.setStatus('Loading tools…');
    try {
      // a sysadmin also gets the disabled tools from the API (the admin screen lists them); they are not offered here
      this.tools = (await ApiC.getJson<HtmlTool[]>('html_tools')).filter(tool => Number(tool.enabled) === 1);
      this.loaded = true;
      if (this.openToolId !== null && !this.tools.some(tool => tool.id === this.openToolId)) this.closeWorkspace();
      this.render();
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : 'Could not load HTML tools.');
    } finally {
      this.loading = false;
    }
  }

  private render(): void {
    const list = document.getElementById('htmlToolsList');
    if (!list) return;
    const query = (document.getElementById('htmlToolsSearch') as HTMLInputElement | null)?.value
      .trim().toLocaleLowerCase() ?? '';
    const matching = this.tools.filter(tool => (
      `${tool.name} ${tool.description} ${tool.version}`.toLocaleLowerCase().includes(query)
    ));
    const visible = matching.filter(tool => !Number(tool.hidden));
    const hidden = matching.filter(tool => Number(tool.hidden));
    const bookmarked = visible.filter(tool => Number(tool.bookmarked));
    const others = visible.filter(tool => !Number(tool.bookmarked));
    const heading = (text: string, icon: string): HTMLElement => {
      const element = document.createElement('h5');
      element.className = 'html-tool-group-title small text-uppercase mt-3 mb-1';
      element.innerHTML = `<i class="fas ${icon} fa-fw mr-1" aria-hidden="true"></i>`;
      element.append(text);
      return element;
    };
    const nodes: HTMLElement[] = [];
    if (bookmarked.length > 0) {
      nodes.push(heading('Bookmarked', 'fa-star'), ...bookmarked.map(tool => this.createToolCard(tool)));
    }
    if (others.length > 0) {
      if (bookmarked.length > 0) nodes.push(heading('Tools', 'fa-cubes'));
      nodes.push(...others.map(tool => this.createToolCard(tool)));
    }
    // hidden tools stay out of the lists (and the editor menu) until shown here, where they can be brought back
    if (this.showHidden && hidden.length > 0) {
      nodes.push(heading('Hidden', 'fa-eye-slash'), ...hidden.map(tool => this.createToolCard(tool)));
    }
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.id = 'htmlToolsShowHidden';
    toggle.className = 'btn btn-sm p-0 mt-3 d-block html-tool-manage';
    const hiddenCount = this.tools.filter(tool => Number(tool.hidden)).length;
    toggle.textContent = this.showHidden ? 'Hide the hidden tools again' : `Manage: show ${hiddenCount} hidden tool${hiddenCount === 1 ? '' : 's'}`;
    toggle.addEventListener('click', () => {
      this.showHidden = !this.showHidden;
      this.render();
    });
    if (hiddenCount > 0 || this.showHidden) nodes.push(toggle);
    list.replaceChildren(...nodes);
    const shown = visible.length + (this.showHidden ? hidden.length : 0);
    if (shown === 0) {
      this.setStatus(this.tools.length === 0
        ? 'No HTML tools have been installed by a sysadmin yet.'
        : (matching.length === 0 ? 'No tools match your search.' : 'All tools are hidden.'));
      return;
    }
    this.setStatus(`${visible.length} tool${visible.length === 1 ? '' : 's'} available.`);
  }

  /** Star or hide a tool for this user only (stored on the account); the sysadmin's enabled switch is not touched. */
  private async setPreference(tool: HtmlTool, key: 'bookmarked' | 'hidden', value: boolean): Promise<void> {
    try {
      await ApiC.patch(`html_tools/${tool.id}`, { [key]: value ? 1 : 0, notifOnSaved: 0 });
      tool[key] = value ? 1 : 0;
      this.render();
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : 'Could not save your choice.');
    }
  }

  private createToolCard(tool: HtmlTool): HTMLElement {
    const card = document.createElement('article');
    card.className = 'html-tool-card';

    const icon = document.createElement('span');
    icon.className = 'html-tool-card-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<i class="fas fa-cubes"></i>';

    const body = document.createElement('div');
    body.className = 'html-tool-card-body';
    const heading = document.createElement('h4');
    heading.className = 'html-tool-card-title';
    heading.textContent = tool.name;
    body.append(heading);
    if (tool.description) {
      const description = document.createElement('p');
      description.className = 'html-tool-card-description';
      description.textContent = tool.description;
      body.append(description);
    }
    if (tool.version) {
      const version = document.createElement('span');
      version.className = 'html-tool-version';
      version.textContent = `v${tool.version}`;
      body.append(version);
    }

    const actions = document.createElement('div');
    actions.className = 'html-tool-card-actions';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'btn btn-primary btn-sm';
    open.innerHTML = '<i class="fas fa-play fa-fw mr-1"></i>Open';
    open.addEventListener('click', () => this.openTool(tool));
    const newWindow = document.createElement('a');
    newWindow.className = 'btn btn-outline-secondary btn-sm';
    newWindow.href = tool.launch_url;
    newWindow.target = '_blank';
    newWindow.rel = 'noopener noreferrer';
    newWindow.title = 'Open in a new window';
    newWindow.setAttribute('aria-label', `Open ${tool.name} in a new window`);
    newWindow.innerHTML = '<i class="fas fa-up-right-from-square fa-fw"></i>';
    const star = document.createElement('button');
    star.type = 'button';
    star.className = `btn btn-sm html-tool-bookmark ${Number(tool.bookmarked) ? 'btn-warning' : 'btn-outline-secondary'}`;
    star.title = Number(tool.bookmarked) ? 'Remove the bookmark' : 'Bookmark: list this tool first';
    star.setAttribute('aria-label', `${Number(tool.bookmarked) ? 'Remove the bookmark of' : 'Bookmark'} ${tool.name}`);
    star.setAttribute('aria-pressed', String(Boolean(Number(tool.bookmarked))));
    star.innerHTML = '<i class="fas fa-star fa-fw"></i>';
    star.addEventListener('click', () => void this.setPreference(tool, 'bookmarked', !Number(tool.bookmarked)));
    const hide = document.createElement('button');
    hide.type = 'button';
    hide.className = 'btn btn-outline-secondary btn-sm html-tool-hide';
    hide.title = Number(tool.hidden) ? 'Show this tool in my lists again' : 'Hide this tool from my lists';
    hide.setAttribute('aria-label', `${Number(tool.hidden) ? 'Show' : 'Hide'} ${tool.name}`);
    hide.innerHTML = `<i class="fas ${Number(tool.hidden) ? 'fa-eye' : 'fa-eye-slash'} fa-fw"></i>`;
    hide.addEventListener('click', () => void this.setPreference(tool, 'hidden', !Number(tool.hidden)));
    actions.append(open, newWindow, star, hide);
    if (Number(tool.hidden)) card.classList.add('html-tool-card-hidden');
    body.append(actions);
    card.append(icon, body);
    return card;
  }

  private async openToolById(id: number): Promise<void> {
    if (!this.loaded) await this.loadTools();
    const tool = this.tools.find(candidate => candidate.id === id);
    if (tool) this.openTool(tool);
  }

  private openTool(tool: HtmlTool): void {
    const iframe = document.getElementById('htmlToolIframe') as HTMLIFrameElement | null;
    const title = document.getElementById('htmlToolWorkspaceTitle');
    const newWindow = document.getElementById('htmlToolNewWindow') as HTMLAnchorElement | null;
    const workspace = document.getElementById('htmlToolWorkspace');
    if (!iframe || !title || !newWindow || !workspace) return;
    this.clearPendingInsertions();
    this.openToolId = tool.id;
    title.textContent = tool.name;
    iframe.title = tool.name;
    iframe.src = tool.launch_url;
    newWindow.href = tool.launch_url;
    workspace.removeAttribute('hidden');
    document.body.classList.add('html-tool-workspace-open');
    iframe.focus();
    this.refreshEditorLayout();
  }

  /**
   * The tool workspace narrows the page (padding on #container); TinyMCE docks the sticky toolbar from the width and offsets it measured at the last
   * scroll or resize, so after the workspace opens, closes or is maximised the toolbar kept the old width and place (too low, over the text and the
   * action bar). Everything that measures the page is told to measure again, once the new layout is in place and once more a frame later.
   */
  private refreshEditorLayout(): void {
    const measure = (): void => {
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('scroll'));
      const editors = (window as unknown as { tinymce?: { editors?: { dispatch: (name: string) => void; initialized?: boolean }[] } }).tinymce?.editors ?? [];
      editors.forEach(editor => {
        if (!editor.initialized) return;
        editor.dispatch('ResizeWindow');
        editor.dispatch('ScrollWindow');
        editor.dispatch('ResizeContent');
      });
      window.dispatchEvent(new CustomEvent('elabftw-spreadsheet-resync'));
    };
    window.requestAnimationFrame(() => {
      measure();
      window.requestAnimationFrame(measure);
    });
  }

  /** What a tool offered to insert is dropped when that tool is closed, reloaded or replaced. */
  private clearPendingInsertions(): void {
    const bar = document.getElementById('htmlToolInsertBar');
    bar?.replaceChildren();
    if (bar) bar.hidden = true;
  }

  private reloadOpenTool(): void {
    this.clearPendingInsertions();
    const iframe = document.getElementById('htmlToolIframe') as HTMLIFrameElement | null;
    const src = iframe?.getAttribute('src');
    if (iframe && src) iframe.src = src;
  }

  private toggleMaximized(): void {
    const workspace = document.getElementById('htmlToolWorkspace');
    const button = document.getElementById('htmlToolMaximize');
    const icon = button?.querySelector('i');
    if (!workspace || !button || !icon) return;
    const maximized = workspace.classList.toggle('html-tool-workspace-maximized');
    document.body.classList.toggle('html-tool-workspace-is-maximized', maximized);
    icon.classList.toggle('fa-expand', !maximized);
    icon.classList.toggle('fa-compress', maximized);
    button.title = maximized ? 'Restore sidebar' : 'Maximize';
    button.setAttribute('aria-label', button.title);
    this.refreshEditorLayout();
  }

  private closeWorkspace(): void {
    const iframe = document.getElementById('htmlToolIframe') as HTMLIFrameElement | null;
    const workspace = document.getElementById('htmlToolWorkspace');
    this.clearPendingInsertions();
    this.openToolId = null;
    if (iframe) iframe.removeAttribute('src');
    workspace?.classList.remove('html-tool-workspace-maximized');
    workspace?.toggleAttribute('hidden', true);
    document.body.classList.remove('html-tool-workspace-open', 'html-tool-workspace-is-maximized');
    this.refreshEditorLayout();
  }

  private initializeWorkspaceResizer(): void {
    const resizer = document.getElementById('htmlToolWorkspaceResizer');
    if (!resizer) return;
    const storedWidth = Number.parseFloat(localStorage.getItem(HtmlToolsPanel.WORKSPACE_WIDTH_KEY) ?? '');
    this.setWorkspaceWidth(Number.isFinite(storedWidth) ? storedWidth : window.innerWidth * 0.46);

    resizer.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.button !== 0) return;
      event.preventDefault();
      resizer.setPointerCapture(event.pointerId);
      document.body.classList.add('html-tool-workspace-resizing');
      const resize = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId === event.pointerId) this.setWorkspaceWidth(window.innerWidth - moveEvent.clientX);
      };
      const finish = (endEvent: PointerEvent): void => {
        if (endEvent.pointerId !== event.pointerId) return;
        resizer.removeEventListener('pointermove', resize);
        resizer.removeEventListener('pointerup', finish);
        resizer.removeEventListener('pointercancel', finish);
        document.body.classList.remove('html-tool-workspace-resizing');
        this.refreshEditorLayout();
        localStorage.setItem(
          HtmlToolsPanel.WORKSPACE_WIDTH_KEY,
          getComputedStyle(document.documentElement).getPropertyValue('--html-tool-workspace-width').trim(),
        );
      };
      resizer.addEventListener('pointermove', resize);
      resizer.addEventListener('pointerup', finish);
      resizer.addEventListener('pointercancel', finish);
    });
    resizer.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const current = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--html-tool-workspace-width'),
      );
      this.setWorkspaceWidth(current + (event.key === 'ArrowLeft' ? 20 : -20));
      localStorage.setItem(
        HtmlToolsPanel.WORKSPACE_WIDTH_KEY,
        getComputedStyle(document.documentElement).getPropertyValue('--html-tool-workspace-width').trim(),
      );
    });
    window.addEventListener('resize', () => {
      const current = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--html-tool-workspace-width'),
      );
      this.setWorkspaceWidth(current);
    });
  }

  private setWorkspaceWidth(width: number): void {
    const viewportMaximum = Math.max(HtmlToolsPanel.MIN_WORKSPACE_WIDTH, window.innerWidth - 280);
    const maximum = Math.min(HtmlToolsPanel.MAX_WORKSPACE_WIDTH, viewportMaximum);
    const nextWidth = Math.round(Math.min(Math.max(width, HtmlToolsPanel.MIN_WORKSPACE_WIDTH), maximum));
    document.documentElement.style.setProperty('--html-tool-workspace-width', `${nextWidth}px`);
    const resizer = document.getElementById('htmlToolWorkspaceResizer');
    resizer?.setAttribute('aria-valuenow', String(nextWidth));
    resizer?.setAttribute('aria-valuemax', String(maximum));
  }

  private setStatus(message: string): void {
    const status = document.getElementById('htmlToolsStatus');
    if (status) status.textContent = message;
  }
}
