/**
 * 版面大纲 → 带坐标的 PPTX 形状（纯计算，不依赖 obsidian / fs，可单测）。
 *
 * 浏览器里块级元素的高度是排完版才知道的，而 PPTX 要求每个形状预先写死坐标，
 * 所以这里只能估算：按字号 + 每字宽度估行数，竖向依次堆叠，超出区域再整体压缩。
 * 估得不准也不会出错 —— PowerPoint 的文本框默认不裁剪，最多是行距略松/略紧。
 *
 * 导出时页面其实已经在隐藏 iframe 里排好了，块上带着量出来的 rect：
 * 那就不估了，照量的摆（见 placeMeasured）。估算只留给没有量尺的场合（单测、兜底）。
 */
import type { Align, Box, OutlineBlock, OutlinePara, OutlineRegion, TableCell } from './slideOutline';

/** 画布像素坐标 */
export interface PxBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type PptxShape =
  | {
      kind: 'text';
      box: PxBox;
      paragraphs: OutlinePara[];
      fill?: string;
      mono?: boolean;
      anchor: 'ctr' | 't';
      /**
       * 溢出压缩系数（0~1）。区域装不下时框被压小了，字号得跟着缩同样的比例，
       * 否则文字照原大小画出去，直接压到下一个块身上。
       */
      fontScale?: number;
      /** false = 不自动换行（量出来本来就是一行的字） */
      wrap?: boolean;
      /** 内边距归零：量出来的框就是文字的内容盒，再留边距字就偏了 */
      tight?: boolean;
    }
  | { kind: 'image'; box: PxBox; src: string; alt: string }
  | { kind: 'table'; box: PxBox; rows: TableCell[][]; size: number; fontScale?: number }
  /** 只有底色/形状的区域背景（<grid> 的 background / shape） */
  | {
      kind: 'shape';
      box: PxBox;
      fill?: string;
      geometry: string;
      /** 底色不透明度（0~1） */
      alpha?: number;
      /** 圆角（画布像素）：geometry 为 roundRect 时换算成调整值 */
      radius?: number;
    };

export interface LayoutOptions {
  canvas: { width: number; height: number };
  rootFontSize: number;
  /** 图片原始像素尺寸；返回 null = 该图不可用，排版时跳过 */
  imageSize: (src: string) => { width: number; height: number } | null;
}

/** 正文行高（canvas.scss 里 .reveal 是 1.4，标题 1.2，取中间值够用） */
const LINE_HEIGHT = 1.35;
/** 段间距（相对字号） */
const PARA_GAP = 0.35;
/** 块之间的间距（相对根字号） */
const BLOCK_GAP = 0.4;
/** 表格行高（相对单元格字号） */
const ROW_HEIGHT = 1.9;
/** 列表每层缩进（相对字号） */
const INDENT_EM = 1.2;

/** 估算一段文本占的「字符宽度」，单位 em：CJK 记 1，其余记 0.5 */
function textWidthEm(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    width += code >= 0x2e80 && code <= 0xfaff ? 1 : 0.5;
  }
  return width;
}

/** 估算段落在给定宽度下的行数（\n 是硬换行） */
function estimateLines(para: OutlinePara, widthPx: number, rootFontSize: number): number {
  const indent = para.indent >= 0 ? (para.indent + 1) * INDENT_EM * para.size * rootFontSize : 0;
  const usable = Math.max(widthPx - indent - (para.quoted ? para.size * rootFontSize : 0), 1);

  let lines = 0;
  let current = 0;
  const flushLine = (): void => {
    lines += Math.max(1, Math.ceil(current));
    current = 0;
  };

  for (const run of para.runs) {
    const perLine = Math.max(usable / (run.size * rootFontSize), 1);
    for (const [i, segment] of run.text.split('\n').entries()) {
      if (i > 0) flushLine();
      current += textWidthEm(segment) / perLine;
    }
  }
  flushLine();
  return lines;
}

function paraHeight(para: OutlinePara, widthPx: number, rootFontSize: number): number {
  const font = para.size * rootFontSize;
  const before = (para.spaceBefore ?? 0) * font;
  return estimateLines(para, widthPx, rootFontSize) * font * LINE_HEIGHT + font * PARA_GAP + before;
}

/** 块的估算高度（图片按原始比例撑满区域宽度，但不超过区域高度的 90%） */
function blockHeight(block: OutlineBlock, region: PxBox, opts: LayoutOptions): number {
  const { rootFontSize } = opts;
  switch (block.kind) {
    case 'text': {
      const padding = block.fill ? rootFontSize * 0.5 : 0;
      return (
        block.paragraphs.reduce((sum, para) => sum + paraHeight(para, region.w - padding * 2, rootFontSize), 0) +
        padding * 2
      );
    }
    case 'image':
      return imageSize(block, region, opts).h;
    case 'table':
      return block.rows.length * block.size * rootFontSize * ROW_HEIGHT;
    case 'note':
      return rootFontSize * 1.6;
    case 'box':
      return 0;
  }
}

/** 图片在区域内的显示尺寸：显式 width/height 优先，其余按原始比例适配区域 */
function imageSize(
  block: Extract<OutlineBlock, { kind: 'image' }>,
  region: PxBox,
  opts: LayoutOptions,
): { w: number; h: number } {
  const natural = opts.imageSize(block.src);
  const ratio = natural && natural.width > 0 ? natural.height / natural.width : 0.618;

  let w = block.width ?? natural?.width ?? region.w;
  let h = block.height ?? w * ratio;
  if (block.width && !block.height) h = block.width * ratio;
  if (block.height && !block.width) w = block.height / (ratio || 1);

  // 不能超出区域：等比缩到框内（区域高度留一点余量给同页的其他块）
  const maxH = region.h;
  const scale = Math.min(1, region.w / w, maxH / h);
  return { w: w * scale, h: h * scale };
}

function toPx(box: Box, canvas: { width: number; height: number }): PxBox {
  return {
    x: box.x * canvas.width,
    y: box.y * canvas.height,
    w: box.w * canvas.width,
    h: box.h * canvas.height,
  };
}

/** 块的水平对齐取自其首段（图片/表格默认居中，与 .grid 的 align-items: center 一致） */
function blockAlign(block: OutlineBlock): Align {
  if (block.kind === 'text') return block.paragraphs[0]?.align ?? 'l';
  return 'ctr';
}

/** 两个框的交集；不相交给 null */
function intersect(a: PxBox, b: PxBox): PxBox | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  // 1px 的线在浮点误差下可能「差一点点不相交」，留半个像素的容差
  if (right - x < -0.5 || bottom - y < -0.5) return null;
  return { x, y, w: Math.max(right - x, 0.5), h: Math.max(bottom - y, 0.5) };
}

/** 图片照原始比例收进框里（object-fit: contain，居中） */
function containIn(box: PxBox, natural: { width: number; height: number } | null): PxBox {
  if (!natural || natural.width <= 0 || natural.height <= 0) return box;
  const scale = Math.min(box.w / natural.width, box.h / natural.height);
  const w = natural.width * scale;
  const h = natural.height * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

/**
 * 有项目符号的段落：量到的是文字的内容盒，符号挂在它左边（list-style-position: outside）。
 * 框往左扩出一格放符号，builder 用同样的一格做悬挂缩进。
 */
export function bulletStep(para: OutlinePara, rootFontSize: number): number {
  return para.size * rootFontSize * INDENT_EM;
}

/** 一行字的文本框余量：PPT 用的字体不是浏览器那一套，字面宽一点，留点空（不换行时只影响对齐基准） */
const TEXT_SLACK = 0.06;

/**
 * 量过版面的块：照 rect 摆，不估算、不堆叠。
 * region 是块所在的格子：文字的余量只能放在格子里面 —— 通栏页脚的字本来就撑满整条，
 * 再往外放就出了幻灯片。
 */
function placeMeasured(block: OutlineBlock, region: PxBox, opts: LayoutOptions): PptxShape | null {
  const box = toPx(block.rect!, opts.canvas);
  switch (block.kind) {
    case 'box':
      return {
        kind: 'shape',
        box,
        fill: block.fill,
        alpha: block.alpha !== undefined && block.alpha < 0.999 ? block.alpha : undefined,
        radius: block.radius || undefined,
        geometry: block.radius ? 'roundRect' : 'rect',
      };
    case 'text': {
      const para = block.paragraphs[0];
      let { x, w } = box;
      // 按对齐方向往外放一点余量，字的落点不动。只给不换行的（一行字）：
      // 会换行的段落框宽决定在哪儿折行，放宽了就压进内边距、甚至贴到格子边上
      const slack = block.wrap === false ? w * TEXT_SLACK : 0;
      const align = para?.align ?? 'l';
      if (align === 'ctr') x -= slack / 2;
      else if (align === 'r') x -= slack;
      w += slack;
      // 余量收回格子以内（量到的字本身已经出格的，起码不再往外扩）
      const left = Math.min(box.x, region.x);
      const right = Math.max(box.x + box.w, region.x + region.w);
      if (x < left) {
        w -= left - x;
        x = left;
      }
      if (x + w > right) w = right - x;
      if (para?.bullet && para.bullet.kind !== 'none') {
        const step = bulletStep(para, opts.rootFontSize);
        x -= step;
        w += step;
      }
      return {
        kind: 'text',
        box: { x, y: box.y, w, h: box.h },
        paragraphs: block.paragraphs,
        fill: block.fill,
        mono: block.mono,
        anchor: 't',
        wrap: block.wrap,
        tight: true,
      };
    }
    case 'image': {
      const natural = opts.imageSize(block.src);
      return {
        kind: 'image',
        box: block.fit === 'fill' ? box : containIn(box, natural),
        src: block.src,
        alt: block.alt,
      };
    }
    case 'table':
      return { kind: 'table', box, rows: block.rows, size: block.size };
    case 'note':
      return {
        kind: 'text',
        box,
        paragraphs: [
          {
            runs: [{ text: block.label, size: 0.5, italic: true, color: '9A9A9A' }],
            size: 0.5,
            indent: -1,
            ordered: false,
            align: 'ctr',
          },
        ],
        anchor: 'ctr',
      };
  }
}

/** 单个区域 → 形状列表 */
function layoutRegion(region: OutlineRegion, opts: LayoutOptions): PptxShape[] {
  const box = toPx(region.box, opts.canvas);
  const shapes: PptxShape[] = [];

  // 底色 / 形状：先铺在最底下
  if (region.fill || region.geometry) {
    const rounded = !region.geometry && region.radius;
    shapes.push({
      kind: 'shape',
      box,
      fill: region.fill,
      geometry: region.geometry ?? (rounded ? 'roundRect' : 'rect'),
      alpha: region.fillAlpha,
      radius: rounded ? region.radius : undefined,
    });
  }
  if (region.blocks.length === 0) return shapes;

  if (region.blocks.every((block) => block.rect)) {
    for (const block of region.blocks) {
      const shape = placeMeasured(block, box, opts);
      if (!shape) continue;
      // <grid> 是 overflow: hidden：撑出格子的分隔线、底色在预览里被切掉了，PPT 里也得切
      if (shape.kind === 'shape') {
        const clipped = intersect(shape.box, box);
        if (clipped) shapes.push({ ...shape, box: clipped });
        continue;
      }
      shapes.push(shape);
    }
    return shapes;
  }

  const gap = opts.rootFontSize * BLOCK_GAP;
  const heights = region.blocks.map((block) => blockHeight(block, box, opts));
  const total = heights.reduce((sum, h) => sum + h, 0) + gap * (region.blocks.length - 1);

  // 溢出时整体压缩：框与字号缩同一个系数，形状之间才不会互相压住
  const squeeze = total > box.h && total > 0 ? box.h / total : 1;
  const scale = squeeze < 1 ? squeeze : undefined;
  const stackHeight = total * squeeze;
  let y = box.y + (region.center ? Math.max((box.h - stackHeight) / 2, 0) : 0);

  region.blocks.forEach((block, i) => {
    const h = heights[i] * squeeze;
    switch (block.kind) {
      case 'box':
        break;
      case 'text':
        shapes.push({
          kind: 'text',
          box: { x: box.x, y, w: box.w, h },
          paragraphs: block.paragraphs,
          fill: block.fill,
          mono: block.mono,
          anchor: 't',
          fontScale: scale,
        });
        break;
      case 'image': {
        const size = imageSize(block, { ...box, h }, opts);
        const align = blockAlign(block);
        const x = align === 'l' ? box.x : align === 'r' ? box.x + box.w - size.w : box.x + (box.w - size.w) / 2;
        shapes.push({ kind: 'image', box: { x, y, w: size.w, h: size.h }, src: block.src, alt: block.alt });
        break;
      }
      case 'table':
        // 行高 <a:tr h> 只是下限，行只会长不会缩，所以单元格字号必须跟着缩，
        // 否则压缩过的表格会长出框外压到下一个块
        shapes.push({
          kind: 'table',
          box: { x: box.x, y, w: box.w, h },
          rows: block.rows,
          size: block.size,
          fontScale: scale,
        });
        break;
      case 'note':
        shapes.push({
          kind: 'text',
          box: { x: box.x, y, w: box.w, h },
          paragraphs: [
            {
              runs: [{ text: block.label, size: 0.5, italic: true, color: '9A9A9A' }],
              size: 0.5,
              indent: -1,
              ordered: false,
              align: 'ctr',
            },
          ],
          anchor: 'ctr',
          fontScale: scale,
        });
        break;
    }
    y += h + gap * squeeze;
  });

  return shapes;
}

export function layoutRegions(regions: OutlineRegion[], opts: LayoutOptions): PptxShape[] {
  return regions.flatMap((region) => layoutRegion(region, opts));
}
