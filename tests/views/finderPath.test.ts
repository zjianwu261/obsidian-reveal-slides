import { describe, it, expect } from 'vitest';
import { abbreviateHome, expandHome, formatTime, sortEntries } from '../../src/views/finderPath';

const home = '/Users/me';

describe('expandHome', () => {
  it('expands ~ and ~/', () => {
    expect(expandHome('~', home)).toBe('/Users/me');
    expect(expandHome(' ~/Downloads ', home)).toBe('/Users/me/Downloads');
  });

  it('leaves other paths alone', () => {
    expect(expandHome('/tmp', home)).toBe('/tmp');
    expect(expandHome('~other', home)).toBe('~other');
  });

  it('works with Windows separators', () => {
    expect(expandHome('~\\Desktop', 'C:\\Users\\me')).toBe('C:\\Users\\me\\Desktop');
  });
});

describe('abbreviateHome', () => {
  it('shortens paths under home', () => {
    expect(abbreviateHome('/Users/me', home)).toBe('~');
    expect(abbreviateHome('/Users/me/Downloads', home)).toBe('~/Downloads');
  });

  /* /Users/meow 不在 /Users/me 下面 */
  it('does not match a mere name prefix', () => {
    expect(abbreviateHome('/Users/meow', home)).toBe('/Users/meow');
  });
});

describe('sortEntries', () => {
  it('lists folders first, then files, numbers in natural order', () => {
    const sorted = sortEntries([
      { name: '第10章.md', isFolder: false },
      { name: 'assets', isFolder: true },
      { name: '第2章.md', isFolder: false },
      { name: 'Archive', isFolder: true },
    ]);
    expect(sorted.map((entry) => entry.name)).toEqual([
      'Archive',
      'assets',
      '第2章.md',
      '第10章.md',
    ]);
  });
});

describe('sortEntries by time', () => {
  it('puts the newest first, folders mixed in', () => {
    const sorted = sortEntries(
      [
        { name: 'old.png', isFolder: false, mtime: 100 },
        { name: 'folder', isFolder: true, mtime: 200 },
        { name: 'new.pdf', isFolder: false, mtime: 300 },
        { name: 'unknown', isFolder: false },
      ],
      'time',
    );
    expect(sorted.map((entry) => entry.name)).toEqual(['new.pdf', 'folder', 'old.png', 'unknown']);
  });

  it('breaks ties by name', () => {
    const sorted = sortEntries(
      [
        { name: 'b', isFolder: false, mtime: 1 },
        { name: 'a', isFolder: false, mtime: 1 },
      ],
      'time',
    );
    expect(sorted.map((entry) => entry.name)).toEqual(['a', 'b']);
  });
});

describe('formatTime', () => {
  const now = new Date(2026, 9, 24, 15, 0).getTime();

  it('shows only the time for today', () => {
    expect(formatTime(new Date(2026, 9, 24, 9, 5).getTime(), now)).toBe('09:05');
  });

  it('shows month and day within this year', () => {
    expect(formatTime(new Date(2026, 2, 3, 18, 30).getTime(), now)).toBe('03-03 18:30');
  });

  it('shows the full date for earlier years', () => {
    expect(formatTime(new Date(2024, 11, 31, 8, 0).getTime(), now)).toBe('2024-12-31');
  });

  it('is empty when the time is unknown', () => {
    expect(formatTime(0, now)).toBe('');
  });
});
