/**
 * 预览面板下方那一块：文件浏览器，看的是系统里的真实文件夹，不限于这个库。
 *
 * 做课件时最常干的一件事是找素材 —— 刚下载的图、上一门课的讲义、别的项目里的 CSS。
 * 这里只看一个文件夹，顶上一条地址栏（/Users/me/Downloads、~/Desktop 都行），
 * 默认停在正在预览的这篇笔记所在的文件夹。
 *
 * 顶层就 import 了 fs / path / electron，移动端一求值就抛 ——
 * 只能由 SlidePreviewView 在桌面端动态 import 进来。
 *
 * 16:9 画布在竖长面板里本来就剩下半屏，这块空白正好拿来放它。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { shell } from 'electron';
import { MarkdownView, TFile, setIcon } from 'obsidian';
import type { App, WorkspaceLeaf } from 'obsidian';
import { clampPanelRatio, ratioFromHeight } from './panelLayout';
import { abbreviateHome, expandHome, formatTime, sortEntries } from './finderPath';
import type { FinderSort } from './finderPath';
import { toVaultRelative } from '../utils/vaultPath';

export interface FinderPanelHandlers {
  /** 正在预览的那篇笔记：「回到笔记所在文件夹」按钮、以及没存过地址时的起点 */
  note(): TFile | null;
  /** 换了文件夹，交给调用方存起来，下次打开还停在这儿 */
  onNavigate?(path: string): void;
  /** 拖动分割线后的新比例（0~1） */
  onResize?(ratio: number): void;
  /** 换了排序方式，存起来 */
  onSortChange?(sort: FinderSort): void;
  /** 点了右上角的 ✕：关掉 Finder（跟设置里那个开关是同一回事） */
  onClose?(): void;
}

interface Entry {
  name: string;
  isFolder: boolean;
  /** 绝对路径 */
  full: string;
  mtime: number;
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'heic']);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function iconFor(entry: Entry): string {
  if (entry.isFolder) return 'folder';
  const extension = extensionOf(entry.name);
  if (extension === 'md') return 'file-text';
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (extension === 'css') return 'paintbrush';
  if (extension === 'pdf') return 'file-type';
  if (['mp4', 'mov', 'webm', 'mkv'].includes(extension)) return 'film';
  if (['zip', 'rar', '7z', 'gz', 'tar'].includes(extension)) return 'archive';
  return 'file';
}

export class FinderPanel {
  private root: HTMLElement;
  private address: HTMLInputElement;
  private upButton: HTMLElement;
  private sortButton: HTMLElement;
  private list: HTMLElement;
  /** 现在看的文件夹（绝对路径） */
  private dir: string;
  private home = os.homedir();
  private watcher: fs.FSWatcher | null = null;
  private watchTimer: number | null = null;
  /** 每次读目录都领一个号：快速连点两个文件夹时，先发的那次读回来晚了也不许覆盖后一次 */
  private renderToken = 0;
  /** 上次画的时候预览的是哪篇：没换笔记就不重画，省得打字时列表一直跳回顶上 */
  private renderedNote: string | undefined;

  constructor(
    private app: App,
    private parent: HTMLElement,
    private handlers: FinderPanelHandlers,
    /** 库在磁盘上的根目录：库里的文件在 Obsidian 里打开，库外的交给系统 */
    private vaultBase: string,
    ratio = 0.4,
    savedPath = '',
    private sort: FinderSort = 'name',
  ) {
    this.root = parent.createDiv({ cls: 'rfo-finder' });
    // 用百分比而不是像素：onOpen 时面板还没排版，clientHeight 是 0，量不出东西来
    this.root.style.height = `${(clampPanelRatio(ratio) * 100).toFixed(1)}%`;
    this.buildResizer();

    const bar = this.root.createDiv({ cls: 'rfo-finder-bar' });
    this.upButton = this.iconButton(bar, 'arrow-up', 'Up one folder', () => {
      this.navigate(path.dirname(this.dir));
    });
    // 找素材最常去的就是「下载」：刚从网上存下来的图都在那儿
    this.iconButton(bar, 'download', 'Downloads folder', () => {
      this.navigate(path.join(this.home, 'Downloads'));
    });
    this.iconButton(bar, 'locate', 'Folder of the previewed note', () => {
      this.navigate(this.noteFolder());
    });

    this.address = bar.createEl('input', {
      cls: 'rfo-finder-address',
      attr: { type: 'text', spellcheck: 'false', placeholder: '/Users/me/Downloads' },
    });
    this.address.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.navigate(this.address.value);
      } else if (event.key === 'Escape') {
        // 敲错了不想要：退回现在这个文件夹的地址
        this.showAddress();
        this.address.blur();
      }
    });
    this.address.addEventListener('input', () => this.address.removeClass('is-invalid'));

    this.sortButton = this.iconButton(bar, 'clock', '', () => {
      this.sort = this.sort === 'time' ? 'name' : 'time';
      this.syncSortButton();
      this.handlers.onSortChange?.(this.sort);
      this.render();
    });
    this.syncSortButton();
    this.iconButton(bar, 'folder-open', 'Open in system file manager', () => {
      void shell.openPath(this.dir);
    });
    // 关掉就在手边：不用为了腾回整屏幻灯片专门跑一趟设置页
    this.iconButton(bar, 'x', 'Close Finder', () => this.handlers.onClose?.());

    this.list = this.root.createDiv({ cls: 'rfo-finder-list' });

    // 存下来的地址可能已经被删了、改名了：落回笔记所在的文件夹
    const saved = savedPath ? path.resolve(expandHome(savedPath, this.home)) : '';
    this.dir = saved && this.isFolder(saved) ? saved : this.noteFolder();
    this.render();
  }

  private iconButton(
    bar: HTMLElement,
    icon: string,
    label: string,
    onClick: () => void,
  ): HTMLElement {
    const button = bar.createEl('button', {
      cls: 'rfo-finder-button clickable-icon',
      attr: { 'aria-label': label },
    });
    setIcon(button, icon);
    button.addEventListener('click', onClick);
    return button;
  }

  /**
   * 顶边的分割线可以拖。
   *
   * 拖的时候会盖一层透明罩子，事件全听 window：
   * 上面那半屏是预览 iframe，而且是另一个源（127.0.0.1:3000）。
   * 鼠标一进去，事件就归它了 —— 松手那下父窗口收不到，
   * 于是「拖动」永远结束不了，手抬起来鼠标还在拽着这条线走。
   * setPointerCapture 挡不住跨源 iframe，只有罩子挡得住。
   */
  private buildResizer(): void {
    const handle = this.root.createDiv({ cls: 'rfo-finder-resizer' });

    handle.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.button !== 0) return; // 右键、中键不算拖

      event.preventDefault();
      const startY = event.clientY;
      const startHeight = this.root.getBoundingClientRect().height;
      const shield = this.parent.createDiv({ cls: 'rfo-finder-shield' });

      const move = (moveEvent: PointerEvent): void => {
        // 往上拖 = Finder 变高，所以是起点减当前
        const next = ratioFromHeight(
          startHeight + (startY - moveEvent.clientY),
          this.parent.clientHeight,
        );
        this.root.style.height = `${(next * 100).toFixed(1)}%`;
      };

      const done = (): void => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', done);
        window.removeEventListener('pointercancel', done);
        // 罩子一定要收掉：留在那儿的话整个面板都点不动了
        shield.remove();
        this.handlers.onResize?.(
          ratioFromHeight(this.root.getBoundingClientRect().height, this.parent.clientHeight),
        );
      };

      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', done);
      // 拖到一半被系统打断（切窗口、触控板手势）也得收尾，否则罩子摘不掉
      window.addEventListener('pointercancel', done);
    });
  }

  /** 按时间排时按钮点亮；提示写的是「点了会怎样」 */
  private syncSortButton(): void {
    const byTime = this.sort === 'time';
    this.sortButton.toggleClass('is-active', byTime);
    this.sortButton.setAttr('aria-label', byTime ? 'Sort by name' : 'Sort by date modified (newest first)');
  }

  private isFolder(target: string): boolean {
    try {
      return fs.statSync(target).isDirectory();
    } catch {
      return false;
    }
  }

  private noteFolder(): string {
    const note = this.handlers.note();
    if (!note) return this.vaultBase;
    return path.dirname(path.join(this.vaultBase, ...note.path.split('/')));
  }

  /** 去某个文件夹。找不到就把地址栏标红、原地不动 —— 别悄悄跳到别处让人以为打开了 */
  navigate(input: string): void {
    const target = path.resolve(expandHome(input, this.home) || this.home);
    if (!this.isFolder(target)) {
      this.address.addClass('is-invalid');
      return;
    }
    this.dir = target;
    this.render();
    this.handlers.onNavigate?.(target);
  }

  private showAddress(): void {
    this.address.value = abbreviateHome(this.dir, this.home);
    this.address.removeClass('is-invalid');
  }

  /**
   * 盯着现在这个文件夹：下载完一个文件、在系统 Finder 里删了一个，列表都得跟上。
   * 一次操作常常连着触发好几下，攒 200ms 再重画一次。
   */
  private watch(): void {
    this.watcher?.close();
    this.watcher = null;
    try {
      this.watcher = fs.watch(this.dir, () => {
        if (this.watchTimer !== null) window.clearTimeout(this.watchTimer);
        this.watchTimer = window.setTimeout(() => {
          this.watchTimer = null;
          this.render();
        }, 200);
      });
      // 文件夹被删、权限被收：别让异常冒到控制台刷屏，下一次 render 会退到上一级
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      // 盯不住（网络盘、权限不够）就算了：手动点一下照样能刷新
    }
  }

  private render(): void {
    const token = ++this.renderToken;
    const dir = this.dir;
    this.renderedNote = this.handlers.note()?.path;
    this.showAddress();
    this.upButton.toggleClass('is-disabled', path.dirname(dir) === dir);

    void this.readEntries(dir).then(
      (entries) => {
        if (token !== this.renderToken) return;
        this.watch();
        this.list.empty();
        if (entries.length === 0) {
          this.list.createDiv({ cls: 'rfo-finder-empty', text: 'Empty folder' });
          return;
        }
        for (const entry of entries) this.renderEntry(entry);
      },
      (error: NodeJS.ErrnoException) => {
        if (token !== this.renderToken) return;
        // 看着的文件夹被删了：退到还在的那一级
        if (error.code === 'ENOENT' && path.dirname(dir) !== dir) {
          this.dir = path.dirname(dir);
          this.render();
          return;
        }
        this.list.empty();
        // macOS 上「下载」「桌面」第一次读要系统授权；被拒了要说清楚，别只给一个空列表
        const reason =
          error.code === 'EPERM' || error.code === 'EACCES'
            ? 'No permission to read this folder (macOS: System Settings → Privacy & Security → Files and Folders → Obsidian)'
            : `Cannot read this folder: ${error.message}`;
        this.list.createDiv({ cls: 'rfo-finder-empty', text: reason });
      },
    );
  }

  private async readEntries(dir: string): Promise<Entry[]> {
    const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    const entries: Promise<Entry>[] = [];
    for (const dirent of dirents) {
      // 隐藏文件（.DS_Store、.obsidian、.git）不列：系统 Finder 默认也不显示
      if (dirent.name.startsWith('.')) continue;
      entries.push(this.toEntry(dir, dirent));
    }
    return sortEntries(await Promise.all(entries), this.sort);
  }

  /**
   * stat 一下拿修改时间。stat 跟着软链接走，顺便知道链到的是不是文件夹 ——
   * 不然链到文件夹的点进去是「打开文件」。断掉的链接 stat 会失败，当成文件、时间记 0。
   */
  private async toEntry(dir: string, dirent: fs.Dirent): Promise<Entry> {
    const full = path.join(dir, dirent.name);
    try {
      const stat = await fs.promises.stat(full);
      return { name: dirent.name, isFolder: stat.isDirectory(), full, mtime: stat.mtimeMs };
    } catch {
      return { name: dirent.name, isFolder: dirent.isDirectory(), full, mtime: 0 };
    }
  }

  /** 库里的文件对应的 TFile；库外的、或者 Obsidian 还没索引到的给 null */
  private vaultFile(full: string): TFile | null {
    const relative = toVaultRelative(this.vaultBase, full);
    if (relative === null) return null;
    const file = this.app.vault.getAbstractFileByPath(relative);
    return file instanceof TFile ? file : null;
  }

  private renderEntry(entry: Entry): void {
    const row = this.list.createDiv({ cls: 'rfo-finder-entry' });
    const icon = row.createSpan({ cls: 'rfo-finder-icon' });
    setIcon(icon, iconFor(entry));
    row.setAttr('title', entry.full);

    if (entry.isFolder) {
      row.addClass('is-folder');
      row.createSpan({ cls: 'rfo-finder-name', text: entry.name });
      this.renderTime(row, entry);
      row.addEventListener('click', () => this.navigate(entry.full));
      return;
    }

    const extension = extensionOf(entry.name);
    const stem = extension ? entry.name.slice(0, -(extension.length + 1)) : entry.name;
    row.createSpan({ cls: 'rfo-finder-name', text: extension === 'md' ? stem : entry.name });
    this.renderTime(row, entry);

    const file = this.vaultFile(entry.full);
    if (!file) row.addClass('is-external');
    row.toggleClass('is-active', file !== null && file.path === this.handlers.note()?.path);

    row.addEventListener('click', (event: MouseEvent) => {
      // 库里的在 Obsidian 里开；库外的交给系统默认程序（图片进预览、pdf 进阅读器）
      if (file) void this.targetLeaf(event.metaKey || event.ctrlKey).openFile(file);
      else void shell.openPath(entry.full);
    });

    // 库里的文件拖进编辑器就是一行 ![[…]]：配图时从这儿直接拖，不用再去左边找。
    // 库外的拖不了 —— 要把系统文件拖进来得走 Electron 主进程，插件够不着
    if (!file) return;
    row.setAttr('draggable', 'true');
    row.addEventListener('dragstart', (event: DragEvent) => {
      const drag = (this.app as unknown as { dragManager?: DragManager }).dragManager;
      if (!drag) return;
      drag.onDragStart(event, drag.dragFile(event, file));
    });
  }

  /** 按时间排时，每行右边写上改动时间：不然看不出为什么是这个顺序 */
  private renderTime(row: HTMLElement, entry: Entry): void {
    if (this.sort !== 'time') return;
    row.createSpan({ cls: 'rfo-finder-time', text: formatTime(entry.mtime) });
  }

  /**
   * 文件开在哪。不能开在当前这个面板里 —— 那是预览，一开就把幻灯片换掉了。
   * 优先开在正对着这篇笔记的编辑器里，没有就在旁边分一栏；⌘/Ctrl 点开新标签。
   */
  private targetLeaf(newTab: boolean): WorkspaceLeaf {
    const workspace = this.app.workspace;
    const editors = workspace.getLeavesOfType('markdown');
    const note = this.handlers.note();
    const editor =
      editors.find((leaf) => (leaf.view as MarkdownView).file?.path === note?.path) ??
      editors[0];

    if (!editor) return workspace.getLeaf('split', 'vertical');
    if (!newTab) return editor;
    // 新标签开在编辑器那一组里，而不是预览这一组
    workspace.setActiveLeaf(editor, { focus: false });
    return workspace.getLeaf('tab');
  }

  /** 预览换了笔记：「当前笔记」那一行的高亮跟上 */
  refresh(): void {
    if (this.handlers.note()?.path !== this.renderedNote) this.render();
  }

  setVisible(visible: boolean): void {
    this.root.toggleClass('is-hidden', !visible);
  }

  destroy(): void {
    this.renderToken++;
    this.watcher?.close();
    this.watcher = null;
    if (this.watchTimer !== null) window.clearTimeout(this.watchTimer);
    this.root.remove();
  }
}

/** Obsidian 内部的拖拽管理器（没进公开 API，文件列表、搜索结果都靠它拖进编辑器） */
interface DragManager {
  dragFile(event: DragEvent, file: TFile): unknown;
  onDragStart(event: DragEvent, data: unknown): void;
}
