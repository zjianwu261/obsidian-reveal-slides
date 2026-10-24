/**
 * HTML 独立导出（Task 5.2）：生成单文件 HTML（reveal 资源全部内联，可离线播放），
 * 并把 deck 引用的 vault 本地图片复制到 assets/ 子目录、改写为相对路径。
 *
 * 每份课件单独一个文件夹（以笔记名命名），整个文件夹拷走就能放：
 *   <导出目录>/<笔记名>/<笔记名>.html
 *   <导出目录>/<笔记名>/assets/...
 */
import * as fs from 'fs';
import * as path from 'path';
import { FileSystemAdapter, Notice } from 'obsidian';
import type RevealPlugin from '../main';
import type { SlideDeck } from '../types/slide';
import { renderStandalonePage } from '../engine/templateEngine';
import type { StandaloneAssets } from '../engine/templateEngine';
import { collectVaultAssetRefs, localizeAssetPaths } from './assetLocalizer';
import { INLINE_ASSETS } from '../assets';
import { urlPathToNative } from '../utils/vaultPath';
import { exportRelativeDir, sanitizeFileName } from './exportPaths';

/** 附件子目录名（相对 HTML 文件） */
const ASSETS_DIR = 'assets';

/**
 * 收集 deck 各页 html 中的 /vault 资源引用，复制到 filesDir，
 * 返回「原始 URL → assets/<basename>」映射；重名文件自动加序号。
 */
function collectAndCopyAssets(
  deck: SlideDeck,
  serverBase: string | undefined,
  filesDir: string,
): Record<string, string> {
  const mapping: Record<string, string> = {};
  const usedNames = new Set<string>();

  for (const page of deck.pages) {
    for (const ref of collectVaultAssetRefs(page.html, serverBase)) {
      // ref.absolutePath 是 url 形式（Windows 上形如 /C:/...），转成本地路径才能读
      const sourcePath = urlPathToNative(ref.absolutePath);
      if (mapping[ref.url] || !fs.existsSync(sourcePath)) continue;

      const base = path.basename(sourcePath);
      const ext = path.extname(base);
      const stem = base.slice(0, base.length - ext.length);
      let name = base;
      let counter = 1;
      while (usedNames.has(name)) {
        name = `${stem}-${counter}${ext}`;
        counter++;
      }
      usedNames.add(name);

      fs.copyFileSync(sourcePath, path.join(filesDir, name));
      mapping[ref.url] = `${ASSETS_DIR}/${name}`;
    }
  }
  return mapping;
}

/**
 * noteName 为笔记文件名（不含 .md），用作导出文件夹名与 HTML 文件名；
 * 缺省时退回 deck 标题。
 */
export async function exportHtml(plugin: RevealPlugin, noteName?: string): Promise<void> {
  const adapter = plugin.app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter)) {
    new Notice('reveal-slide-for-obsidian: HTML export requires a filesystem vault');
    return;
  }
  const basePath = adapter.getBasePath();
  // 资源在构建期已内联进 main.js，无需再从插件目录读
  const assets: StandaloneAssets = INLINE_ASSETS;

  const name = sanitizeFileName(noteName || plugin.deck.title || 'slides');
  const exportRelative = exportRelativeDir(plugin.settings.exportDirectory);
  const deckRelative = `${exportRelative}/${name}`;
  const exportDir = path.join(basePath, deckRelative);
  const filesDir = path.join(exportDir, ASSETS_DIR);
  fs.mkdirSync(filesDir, { recursive: true });

  // 与管线改写图片 URL 时用的是同一个地址（含顺延后的实际端口）
  const serverBase = plugin.serverBase;
  const mapping = collectAndCopyAssets(plugin.deck, serverBase, filesDir);

  // 改写各页 html 中的 vault 资源 URL 为相对路径（不改动内存中的 deck）
  const localizedDeck: SlideDeck = {
    ...plugin.deck,
    pages: plugin.deck.pages.map((page) => ({
      ...page,
      html: localizeAssetPaths(page.html, mapping),
    })),
  };

  const fileName = `${name}.html`;
  fs.writeFileSync(path.join(exportDir, fileName), renderStandalonePage(localizedDeck, assets), 'utf8');

  new Notice(`reveal-slide-for-obsidian: exported to ${deckRelative}/${fileName}`);
}
