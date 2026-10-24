import { describe, it, expect } from 'vitest';
import { formatCounter, resolveContent } from '../../src/export/measure';
import type { Measurer } from '../../src/export/measure';
import { cssAlpha, parseSlideElement } from '../../src/export/slideOutline';
import type { Box, OutlineBlock } from '../../src/export/slideOutline';

describe('formatCounter', () => {
  it('writes simplified Chinese numbers the way the browser does', () => {
    expect([1, 2, 3, 10, 11, 20, 23, 100, 105].map((n) => formatCounter(n, 'simp-chinese-informal'))).toEqual([
      '一', '二', '三', '十', '十一', '二十', '二十三', '一百', '一百零五',
    ]);
  });

  it('knows the common list styles', () => {
    expect(formatCounter(4, 'decimal-leading-zero')).toBe('04');
    expect(formatCounter(28, 'lower-alpha')).toBe('ab');
    expect(formatCounter(14, 'upper-roman')).toBe('XIV');
    expect(formatCounter(7)).toBe('7');
  });
});

describe('resolveContent', () => {
  /* 浏览器给的是声明原样，计数器得自己算 */
  it('resolves counters and strings', () => {
    expect(resolveContent('counter(toc, simp-chinese-informal) "、"', 2)).toBe('二、');
    expect(resolveContent('"第" counter(n) "步"', 3)).toBe('第3步');
  });

  it('tells "no pseudo element" from "empty decoration"', () => {
    expect(resolveContent('none', 1)).toBeNull();
    expect(resolveContent('normal', 1)).toBeNull();
    expect(resolveContent('""', 1)).toBe('');
  });
});

describe('cssAlpha', () => {
  it('reads the alpha of rgba and #RRGGBBAA', () => {
    expect(cssAlpha('rgba(184, 28, 34, 0.08)')).toBeCloseTo(0.08);
    expect(cssAlpha('rgb(0 0 0 / 50%)')).toBeCloseTo(0.5);
    expect(cssAlpha('#00000080')).toBeCloseTo(0.5, 2);
    expect(cssAlpha('rgb(1, 2, 3)')).toBe(1);
    expect(cssAlpha('#fff')).toBe(1);
  });
});

/*
 * jsdom 没有排版：换一把假尺子，按元素上的 data-rect="x y w h"（画布比例）报位置。
 */
function fakeMeasurer(): Measurer {
  const read = (node: Node): Box | null => {
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    const raw = el?.getAttribute('data-rect');
    if (!raw) return null;
    const [x, y, w, h] = raw.split(' ').map(Number);
    return { x, y, w, h };
  };
  return {
    canvas: { width: 1000, height: 1000 },
    rect: read,
    content: read,
    padding: read,
    text: read,
  };
}

const OPTIONS = {
  canvas: { x: 0, y: 0, w: 1, h: 1 },
  content: { x: 0, y: 0, w: 1, h: 1 },
  center: false,
  placeholders: true,
  rootFontSize: 40,
};

/** 挂在真文档上解析：DOMParser 出来的文档没有 defaultView，算不了 computed style */
function measuredBlocks(html: string): OutlineBlock[] {
  const root = document.createElement('section');
  root.innerHTML = html;
  document.body.appendChild(root);
  try {
    return parseSlideElement(root, { ...OPTIONS, measure: fakeMeasurer() }).flatMap((region) => region.blocks);
  } finally {
    root.remove();
  }
}

describe('measured parsing', () => {
  it('gives every paragraph its own block at the measured spot', () => {
    const blocks = measuredBlocks(
      '<h2 data-rect="0.1 0.1 0.5 0.05">标题</h2><p data-rect="0.1 0.3 0.5 0.2">正文</p>',
    );
    expect(blocks.map((block) => block.kind)).toEqual(['text', 'text']);
    expect(blocks[0].rect).toEqual({ x: 0.1, y: 0.1, w: 0.5, h: 0.05 });
    expect(blocks[1].rect).toEqual({ x: 0.1, y: 0.3, w: 0.5, h: 0.2 });
  });

  /* 一行高（50px）的框里放不下两行：不许折行；两百像素高的段落照常换行 */
  it('keeps one-line text from wrapping', () => {
    const blocks = measuredBlocks(
      '<p data-rect="0 0 0.5 0.05">一行</p><p data-rect="0 0.1 0.5 0.2">好几行</p>',
    );
    expect(blocks.map((block) => (block.kind === 'text' ? block.wrap : null))).toEqual([false, true]);
  });

  it('skips paragraphs that are not rendered', () => {
    expect(measuredBlocks('<p>看不见</p>')).toEqual([]);
  });

  it('places images where they were drawn', () => {
    const [block] = measuredBlocks('<p><img src="a.png" data-rect="0.2 0.2 0.4 0.4"></p>');
    expect(block).toMatchObject({ kind: 'image', src: 'a.png', rect: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 }, fit: 'contain' });
  });

  it('draws element backgrounds as boxes underneath the text', () => {
    const blocks = measuredBlocks(
      '<p data-rect="0 0 0.5 0.1" style="background-color: rgba(184, 28, 34, 0.08)">当前这一节</p>',
    );
    expect(blocks[0]).toMatchObject({ kind: 'box', fill: 'B81C22' });
    expect((blocks[0] as { alpha: number }).alpha).toBeCloseTo(0.08);
    expect(blocks[1].kind).toBe('text');
  });

  it('marks list items whose bullets are switched off', () => {
    const blocks = measuredBlocks(
      '<ul><li data-rect="0 0 0.5 0.05" style="list-style-type: none">甲</li></ul>',
    );
    const text = blocks.find((block) => block.kind === 'text');
    expect(text && text.kind === 'text' && text.paragraphs[0].bullet).toEqual({ kind: 'none' });
  });
});
