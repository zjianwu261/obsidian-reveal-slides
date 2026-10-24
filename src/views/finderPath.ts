/**
 * Finder 地址栏的路径换算（纯计算，不依赖 obsidian 与 Node，可单测）。
 *
 * 地址栏里写的是系统里的绝对路径（/Users/me/Downloads、C:\Users\me），
 * 不限于这个库。手敲的地址什么样都有，先收成一个规整的样子再去找文件夹。
 */

/** `~` / `~/xxx` 换成家目录；别的写法原样返回 */
export function expandHome(input: string, home: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return home;
  if (/^~[\\/]/.test(trimmed)) return home.replace(/[\\/]+$/, '') + trimmed.slice(1);
  return trimmed;
}

/** 家目录下的路径缩写成 ~ 开头（地址栏显示用，长路径一眼看得出在哪） */
export function abbreviateHome(path: string, home: string): string {
  const base = home.replace(/[\\/]+$/, '');
  if (!base) return path;
  if (path === base) return '~';
  if (path.startsWith(base) && /[\\/]/.test(path.charAt(base.length))) {
    return '~' + path.slice(base.length);
  }
  return path;
}

export interface FinderEntry {
  name: string;
  isFolder: boolean;
  /** 修改时间（毫秒）；读不到就是 0 */
  mtime?: number;
}

/** name：文件夹在前、按名字；time：最近改过的在前，文件夹和文件混排（跟系统 Finder 按日期排一样） */
export type FinderSort = 'name' | 'time';

const byName = (a: FinderEntry, b: FinderEntry): number =>
  a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

/**
 * 按名字排时 numeric：「第2章」要排在「第10章」前面 —— 按字符排的话 10 会跑到 2 前头。
 * 按时间排是给「刚下载的那个文件在哪」用的：最新的顶在最上面，同一时刻的再按名字。
 */
export function sortEntries<T extends FinderEntry>(entries: T[], sort: FinderSort = 'name'): T[] {
  return [...entries].sort((a, b) => {
    if (sort === 'time') return (b.mtime ?? 0) - (a.mtime ?? 0) || byName(a, b);
    if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
    return byName(a, b);
  });
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** 列表右边那个时间：今天的只写几点，今年的写月日，更早的带上年份 */
export function formatTime(mtime: number, now = Date.now()): string {
  if (!mtime) return '';
  const date = new Date(mtime);
  const today = new Date(now);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === today.toDateString()) return time;
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (date.getFullYear() === today.getFullYear()) return `${day} ${time}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
