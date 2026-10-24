import { FileSystemAdapter, ItemView, Notice, Platform } from 'obsidian';
import type { Menu } from 'obsidian';
import type { WorkspaceLeaf } from 'obsidian';
import type RevealPlugin from '../main';
import { createInlinePreviewUrl } from '../preview/inlinePreview';
import type { FinderPanel } from './FinderPanel';
import { VIEW_TYPE_SLIDE_PREVIEW } from '../constants';
import {
  ScreenWakeLock,
  applyImmersiveGeometry,
  isImmersive,
  isPortrait,
  setImmersive,
  syncLandscape,
  tryLockLandscape,
  unlockOrientation,
} from './immersive';

export class SlidePreviewView extends ItemView {
  private iframe: HTMLIFrameElement | null = null;
  private guidesAction: HTMLElement | null = null;
  private immersiveAction: HTMLElement | null = null;
  /** 沉浸式下唯一的出口：标题栏此时也藏起来了 */
  private exitImmersiveButton: HTMLElement | null = null;
  /** 轻点屏幕中间呼出的菜单栏 */
  private menuBar: HTMLElement | null = null;
  /** 面板下方的 Finder（画布是 16:9，竖长面板里本来就剩半屏） */
  private finder: FinderPanel | null = null;
  /** Finder 正在动态加载：这期间再调一次 syncFinderPanel 不能建出第二个 */
  private finderLoading = false;
  private menuGuidesButton: HTMLElement | null = null;
  private wakeLock = new ScreenWakeLock();
  /** 内联模式（无服务器）下的 blob URL 释放函数 */
  private revokeInlineUrl: (() => void) | null = null;
  /** 内联页面是否已就绪（收到 rfo-ready 后才能推 deck） */
  private inlineReady = false;
  /** contentEl，开关 Finder 时要用它当父节点 */
  private container: HTMLElement | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: RevealPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_SLIDE_PREVIEW;
  }

  getDisplayText(): string {
    return 'Slide Preview';
  }

  getIcon(): string {
    return 'presentation';
  }

  async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.empty();
    container.addClass('reveal-slide-preview-container');

    // 内联模式靠 blob 与宿主同源来加载 app:// 图片，加 sandbox 会变成不透明源，
    // 图片全裂；服务器模式则保持沙箱隔离
    this.iframe = container.createEl('iframe', {
      attr: {
        // allow-popups / allow-popups-to-escape-sandbox：演讲者视图（按 S）要 window.open
        // 一个新窗口。缺了它 window.open 返回 null，而 reveal.js 的 notes 插件是先用后判空
        // （`w.marked = ...` 在 `if (!w)` 之前），会直接抛 TypeError 把整页渲染打断。
        // allow-modals：同一段代码在弹窗被拦时会调 alert()。
        sandbox:
          'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals',
        style: 'width: 100%; height: 100%; border: 0;',
      },
    });

    // 沉浸式的出口按钮：浮在幻灯片上，跟着容器一起铺满屏幕。
    // 平时 display: none，只有 body.rfo-immersive 时才现身（样式见 main.scss）。
    this.exitImmersiveButton = container.createEl('button', {
      cls: 'rfo-exit-immersive',
      attr: { 'aria-label': 'Exit immersive preview' },
    });
    this.exitImmersiveButton.setText('✕');
    this.exitImmersiveButton.addEventListener('click', () => {
      this.setImmersiveMode(false);
    });

    this.buildMenuBar(container);

    this.container = container;
    this.syncFinderPanel();

    // 标题栏按钮，从左到右：沉浸式 / 刷新 / 辅助线 / 导出 PDF / 导出 HTML / 导出 PPTX
    this.immersiveAction = this.addAction('expand', 'Immersive preview', () => {
      this.toggleImmersiveMode();
    });
    this.addAction('refresh-cw', 'Reload slide preview', () => {
      void this.plugin.reloadPreview();
    });
    this.guidesAction = this.addAction('grid', 'Toggle grid guides', () => {
      void this.plugin.toggleGridGuides();
    });
    this.addAction('printer', 'Export slides as PDF', () => {
      void this.plugin.exportPdf();
    });
    this.addAction('download', 'Export slides as HTML', () => {
      void this.plugin.exportHtml();
    });
    this.addAction('monitor-play', 'Export slides as PPTX (PowerPoint)', () => {
      void this.plugin.exportPptx();
    });
    this.syncActions();

    // 转屏、软键盘、分屏都会触发 resize —— 沉浸式下据此决定还要不要 CSS 旋转
    this.registerDomEvent(window, 'resize', () => this.syncOrientation());

    this.refresh();
  }

  /**
   * 轻点屏幕中间呼出的菜单栏。
   * 沉浸式下标题栏是藏起来的，手机上又没有命令面板快捷键，
   * 讲课当中想开一下辅助线、刷新一次、把放大退回去，只能靠它。
   * 浮在 iframe 之上、跟着容器走 —— 横过来的时候它自然也跟着转。
   */
  private buildMenuBar(container: HTMLElement): void {
    const bar = container.createDiv({ cls: 'rfo-menu-bar' });

    const add = (label: string, onClick: () => void): HTMLElement => {
      const button = bar.createEl('button', { text: label });
      button.addEventListener('click', onClick);
      return button;
    };

    this.menuGuidesButton = add('网格', () => {
      void this.plugin.toggleGridGuides();
    });
    add('刷新', () => {
      void this.plugin.reloadPreview();
    });
    add('重置缩放', () => {
      this.iframe?.contentWindow?.postMessage({ type: 'zoom-reset' }, '*');
    });
    add('退出沉浸', () => {
      this.setImmersiveMode(false);
      this.setMenuBar(false);
    });

    this.menuBar = bar;
  }


  /**
   * Finder 建了还是不建 —— 跟着设置里那个开关走。
   *
   * 默认关着：打开预览先看见的应该是整屏幻灯片。
   * 设置页改完立刻调这里，不用关掉预览再开一次：一个要重启才生效的开关，
   * 用的人会以为它坏了。
   */
  syncFinderPanel(): void {
    const container = this.container;
    if (!container) return;

    if (!this.plugin.settings.finderEnabled) {
      this.finder?.destroy();
      this.finder = null;
      return;
    }
    if (this.finder || this.finderLoading) return;

    // 看的是系统里的真实文件夹，要 Node 的 fs —— 移动端没有
    const adapter = this.app.vault.adapter;
    if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) {
      new Notice('reveal-slide-for-obsidian: Finder needs the desktop app');
      return;
    }

    this.finderLoading = true;
    // FinderPanel 顶层就 import 了 fs / electron，只能动态加载，否则移动端一打开预览就抛
    void import('./FinderPanel')
      .then(({ FinderPanel }) => {
        // 加载这一会儿里面板关了、或者开关又被关掉了
        if (this.container !== container || !this.plugin.settings.finderEnabled) return;
        this.finder = new FinderPanel(
          this.app,
          container,
          {
            note: () => this.plugin.previewNote,
            onNavigate: (path) => {
              this.plugin.settings.finderPath = path;
              void this.plugin.saveSettings();
            },
            onResize: (ratio) => {
              this.plugin.settings.finderPanelRatio = ratio;
              void this.plugin.saveSettings();
            },
            onSortChange: (sort) => {
              this.plugin.settings.finderSort = sort;
              void this.plugin.saveSettings();
            },
            onClose: () => {
              void this.plugin.setFinderEnabled(false);
            },
          },
          adapter.getBasePath(),
          this.plugin.settings.finderPanelRatio,
          this.plugin.settings.finderPath,
          this.plugin.settings.finderSort,
        );
        // 沉浸式下建出来的（讲课当中用命令开了它）不该挡住幻灯片
        this.finder.setVisible(!isImmersive(document.body));
      })
      .catch((err) => {
        console.error('[reveal-slide-for-obsidian] finder failed', err);
        new Notice(`reveal-slide-for-obsidian: could not open Finder - ${String(err)}`);
      })
      .finally(() => {
        this.finderLoading = false;
      });
  }

  /** 预览换了笔记：Finder 里「当前笔记」的高亮跟上 */
  refreshFinder(): void {
    this.finder?.refresh();
  }

  /** 中间那一竖条被点了（消息由 iframe 发回宿主，见 tapNavigation） */
  toggleMenuBar(): void {
    this.setMenuBar(!this.menuBar?.hasClass('is-visible'));
  }

  setMenuBar(visible: boolean): void {
    this.menuBar?.toggleClass('is-visible', visible);
    this.syncActions();
  }

  /** 工具栏按钮的高亮状态跟随设置（辅助线开着时按钮点亮） */
  syncActions(): void {
    this.guidesAction?.classList.toggle('is-active', this.plugin.settings.showGridGuides);
    this.immersiveAction?.classList.toggle('is-active', isImmersive(document.body));
    this.menuGuidesButton?.classList.toggle('is-active', this.plugin.settings.showGridGuides);
  }

  /** 沉浸式开关（标题栏按钮、命令、浮动出口按钮都走这里） */
  toggleImmersiveMode(): void {
    this.setImmersiveMode(!isImmersive(document.body));
  }

  setImmersiveMode(on: boolean): void {
    setImmersive(document.body, on);
    this.finder?.setVisible(!on);
    this.syncActions();

    // 讲课时屏幕别自己暗下去。拿不到锁（平台不支持/被拒）不影响预览，见 ScreenWakeLock
    if (on) void this.wakeLock.acquire(navigator);
    else void this.wakeLock.release();

    if (on) {
      this.syncOrientation();
      // 先让系统真的转；转不动（iOS 一律转不动）就维持上面那次 CSS 旋转
      void tryLockLandscape(screen.orientation).then(() => this.syncOrientation());
    } else {
      unlockOrientation(screen.orientation);
      this.syncOrientation();
    }
  }

  /** 视口尺寸变了就重算一次：用户真把手机转过来时要撤掉 CSS 旋转 */
  private syncOrientation(): void {
    const immersive = isImmersive(document.body);
    const rotated = syncLandscape(document.body, immersive, isPortrait(window));
    // 几何要在类切换之后量：此时容器已按沉浸式定位，量到的偏移才是要补回来的那份
    applyImmersiveGeometry(
      this.contentEl,
      { width: window.innerWidth, height: window.innerHeight },
      immersive ? { rotate: rotated } : null,
    );
  }

  /** 面板的「⋯」菜单：导出与辅助线，省得去命令面板翻 */
  onPaneMenu(menu: Menu, source: 'more-options' | 'tab-header' | string): void {
    super.onPaneMenu(menu, source);

    menu.addItem((item) =>
      item
        .setTitle(isImmersive(document.body) ? 'Exit immersive preview' : 'Immersive preview')
        .setIcon('expand')
        .onClick(() => {
          this.toggleImmersiveMode();
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle('Open slide stylesheet')
        .setIcon('paintbrush')
        .onClick(() => {
          void this.plugin.openStylesheet();
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle('Export slides as PDF')
        .setIcon('printer')
        .onClick(() => {
          void this.plugin.exportPdf();
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle('Export slides as HTML')
        .setIcon('download')
        .onClick(() => {
          void this.plugin.exportHtml();
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle('Export slides as PPTX (PowerPoint)')
        .setIcon('monitor-play')
        .onClick(() => {
          void this.plugin.exportPptx();
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle(this.plugin.settings.showGridGuides ? 'Hide grid guides' : 'Show grid guides')
        .setIcon('grid')
        .onClick(() => {
          void this.plugin.toggleGridGuides();
        }),
    );
  }

  /** 设置/刷新预览来源：有服务器走服务器，否则内联（移动端始终走内联） */
  refresh(): void {
    if (!this.iframe) return;

    this.inlineReady = false;
    this.releaseInlineUrl();

    if (this.plugin.server?.running) {
      this.iframe.removeAttribute('sandbox');
      this.iframe.setAttribute(
        'sandbox',
        'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals',
      );
      this.iframe.src = this.plugin.server.url;
      return;
    }

    // blob 页面与宿主同源，不能再套 sandbox（否则变成不透明源，图片一律加载失败）
    this.iframe.removeAttribute('sandbox');
    this.loadInlinePreview();
  }

  private loadInlinePreview(): void {
    try {
      const { url, revoke } = createInlinePreviewUrl();
      this.revokeInlineUrl = revoke;
      if (this.iframe) this.iframe.src = url;
    } catch (err) {
      console.error('[reveal-slide-for-obsidian] inline preview failed', err);
      new Notice(`reveal-slide-for-obsidian: could not build the preview - ${String(err)}`);
    }
  }

  private releaseInlineUrl(): void {
    this.revokeInlineUrl?.();
    this.revokeInlineUrl = null;
  }

  /** 内联页面没就绪（加载失败或尚未报到）时重建 shell，让「刷新」在内联模式下也管用 */
  reloadIfNotReady(): void {
    if (!this.inlineReady) this.refresh();
  }

  /** 内联页面报到后推送当前 deck（服务器模式下由 SSE 负责，不走这里） */
  handleInlineReady(): void {
    this.inlineReady = true;
    this.pushDeck();
  }

  /** 把当前 deck 推给内联页面 */
  pushDeck(): void {
    if (!this.inlineReady) return;
    this.iframe?.contentWindow?.postMessage(
      { type: 'deck', deck: this.plugin.deck },
      '*',
    );
  }

  /** 让内联页面跳到指定页（光标跟随） */
  pushGoto(pageIndex: number): void {
    if (!this.inlineReady) return;
    this.iframe?.contentWindow?.postMessage({ type: 'goto', page: pageIndex }, '*');
  }

  /** 判断消息是否来自本视图的 iframe */
  ownsWindow(source: MessageEventSource | null): boolean {
    return source !== null && source === this.iframe?.contentWindow;
  }

  async onClose(): Promise<void> {
    // 面板关了还留着 body 上的类，整个界面会一直缺标题栏和底栏 —— 必须复位
    this.setImmersiveMode(false);
    this.releaseInlineUrl();
    this.iframe = null;
    this.guidesAction = null;
    this.immersiveAction = null;
    this.exitImmersiveButton = null;
    this.menuBar = null;
    this.menuGuidesButton = null;
    this.finder?.destroy();
    this.finder = null;
    this.container = null;
  }
}
