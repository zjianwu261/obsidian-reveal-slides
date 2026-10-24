/**
 * PPTX 导出的「量尺」：在已经排好版的页面上量出元素的真实位置。
 *
 * 光凭 HTML 估算版面（字号 × 字数 → 行数，再竖向堆叠）永远对不齐预览：
 * 内边距、flex 居中、行高、目录前面的序号……全是浏览器排版时才定下来的。
 * 导出时页面本来就在一个隐藏 iframe 里排好了（为了算 computed style），
 * 那就直接量 —— 量到的就是预览里看到的。
 *
 * 坐标一律换成「画布比例」（0~1），与 slideOutline 的 Box 一致。
 * 量尺做成接口：测试环境（jsdom）没有排版，单测里换一把假的尺子。
 */
import type { Box } from './slideOutline';

export interface Measurer {
  /** 画布像素尺寸（量到的比例乘回去就是像素） */
  readonly canvas: { width: number; height: number };
  /** 元素的边框盒 / 文本节点的包围盒；没渲染出来（display:none、零尺寸）给 null */
  rect(node: Node): Box | null;
  /** 内容盒：边框盒减去边框与内边距 —— 文字真正落笔的地方 */
  content(el: Element): Box | null;
  /** 内边距盒：边框盒减去边框（绝对定位的 ::before 以它为定位基准） */
  padding(el: Element): Box | null;
  /**
   * 元素里自己那几行字的包围盒（跳过嵌套列表与媒体）。
   * display: contents 的元素没有盒子，只能这样量；带子列表的 <li> 也靠它只量自己那一行。
   */
  text(el: Element): Box | null;
}

const SKIP_TEXT = new Set(['UL', 'OL', 'IMG', 'SVG', 'VIDEO', 'CANVAS', 'TABLE', 'PRE']);

function px(value: string | null | undefined): number {
  const parsed = parseFloat(value ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 以 root（整块画布那个 section）为原点量尺 */
export function createDomMeasurer(root: Element): Measurer {
  const origin = root.getBoundingClientRect();
  const width = origin.width || 1;
  const height = origin.height || 1;
  const view = root.ownerDocument.defaultView;

  const toBox = (r: { left: number; top: number; width: number; height: number }): Box | null => {
    if (r.width <= 0 && r.height <= 0) return null;
    return {
      x: (r.left - origin.left) / width,
      y: (r.top - origin.top) / height,
      w: r.width / width,
      h: r.height / height,
    };
  };

  const inset = (el: Element, withPadding: boolean): Box | null => {
    const outer = el.getBoundingClientRect();
    if (outer.width <= 0 && outer.height <= 0) return null;
    const style = view?.getComputedStyle(el);
    if (!style) return toBox(outer);
    const side = (name: 'top' | 'right' | 'bottom' | 'left'): number =>
      px(style.getPropertyValue(`border-${name}-width`)) +
      (withPadding ? px(style.getPropertyValue(`padding-${name}`)) : 0);
    const left = outer.left + side('left');
    const top = outer.top + side('top');
    return toBox({
      left,
      top,
      width: Math.max(outer.right - side('right') - left, 0),
      height: Math.max(outer.bottom - side('bottom') - top, 0),
    });
  };

  const rect = (node: Node): Box | null => {
    if (node.nodeType === 1) return toBox((node as Element).getBoundingClientRect());
    const range = root.ownerDocument.createRange();
    range.selectNodeContents(node);
    return toBox(range.getBoundingClientRect());
  };

  const text = (el: Element): Box | null => {
    let union: { l: number; t: number; r: number; b: number } | null = null;
    const walk = (node: Node): void => {
      if (node.nodeType === 3) {
        if (!(node.textContent ?? '').trim()) return;
        const range = root.ownerDocument.createRange();
        range.selectNodeContents(node);
        const r = range.getBoundingClientRect();
        if (r.width <= 0 && r.height <= 0) return;
        union = union
          ? { l: Math.min(union.l, r.left), t: Math.min(union.t, r.top), r: Math.max(union.r, r.right), b: Math.max(union.b, r.bottom) }
          : { l: r.left, t: r.top, r: r.right, b: r.bottom };
        return;
      }
      if (node.nodeType !== 1 || SKIP_TEXT.has((node as Element).tagName.toUpperCase())) return;
      node.childNodes.forEach(walk);
    };
    walk(el);
    const u = union as { l: number; t: number; r: number; b: number } | null;
    return u ? toBox({ left: u.l, top: u.t, width: u.r - u.l, height: u.b - u.t }) : null;
  };

  return {
    canvas: { width, height },
    rect,
    content: (el) => inset(el, true),
    padding: (el) => inset(el, false),
    text,
  };
}

/* ── ::before 里的 content ─────────────────────────────────────────── */

const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 1 → 一、10 → 十、11 → 十一、23 → 二十三、105 → 一百零五（simp-chinese-informal 的写法） */
function chineseInformal(n: number): string {
  if (n <= 0 || n >= 10000) return String(n);
  const units = ['', '十', '百', '千'];
  const digits = String(n).split('').map(Number);
  let out = '';
  let zero = false;
  digits.forEach((digit, i) => {
    const unit = units[digits.length - 1 - i];
    if (digit === 0) {
      zero = out !== '';
      return;
    }
    if (zero) out += '零';
    zero = false;
    out += CHINESE_DIGITS[digit] + unit;
  });
  // 「一十」读作「十」：只在两位数开头省
  return n >= 10 && n < 20 ? out.replace(/^一十/, '十') : out;
}

function roman(n: number): string {
  if (n <= 0 || n >= 4000) return String(n);
  const table: [number, string][] = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ];
  let out = '';
  for (const [value, symbol] of table) {
    while (n >= value) {
      out += symbol;
      n -= value;
    }
  }
  return out;
}

function alpha(n: number): string {
  let out = '';
  while (n > 0) {
    n--;
    out = String.fromCharCode(97 + (n % 26)) + out;
    n = Math.floor(n / 26);
  }
  return out;
}

/** CSS 计数器样式 → 文字。认不出的样式按 decimal 写，总比什么都不写强 */
export function formatCounter(n: number, style = 'decimal'): string {
  switch (style.trim().toLowerCase()) {
    case 'decimal-leading-zero':
      return n < 10 && n >= 0 ? `0${n}` : String(n);
    case 'lower-alpha':
    case 'lower-latin':
      return alpha(n);
    case 'upper-alpha':
    case 'upper-latin':
      return alpha(n).toUpperCase();
    case 'lower-roman':
      return roman(n).toLowerCase();
    case 'upper-roman':
      return roman(n);
    case 'simp-chinese-informal':
    case 'cjk-ideographic':
      return chineseInformal(n);
    case 'cjk-decimal':
      return String(n).split('').map((d) => CHINESE_DIGITS[Number(d)]).join('');
    case 'none':
      return '';
    default:
      return String(n);
  }
}

/**
 * computed 的 content → 真正显示的文字。
 * 浏览器给的是声明原样（`counter(toc, simp-chinese-informal) "、"`），计数器得自己算；
 * index 是元素在兄弟里的序号（1 起）—— 目录、编号列表的计数器几乎都是一条一加。
 * 'none' / 'normal' 表示没有 ::before，返回 null；`content: ''` 返回空串（纯装饰的小方块）。
 */
export function resolveContent(content: string, index: number): string | null {
  const trimmed = content.trim();
  if (!trimmed || trimmed === 'none' || trimmed === 'normal') return null;

  let out = '';
  const token = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|counters?\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(trimmed))) {
    if (match[1] !== undefined || match[2] !== undefined) {
      out += (match[1] ?? match[2]).replace(/\\(.)/g, '$1');
      continue;
    }
    const args = match[3].split(',').map((arg) => arg.trim());
    // counters(name, ".", style) 的样式在第三个参数，counter(name, style) 在第二个
    const style = match[0].startsWith('counters') ? args[2] : args[1];
    out += formatCounter(index, style);
  }
  return out;
}
