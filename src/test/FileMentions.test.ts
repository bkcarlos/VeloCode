import { describe, expect, it } from 'vitest';
import { fileMention, hasFileMention, insertFileMention, mentionQuery, splitFileMentions } from '../shared/fileMentions.js';

describe('composer file mentions', () => {
  it('replaces only the query at the cursor and keeps the suffix', () => {
    const prefix = '请检查\n@Ap';
    const result = insertFileMention(prefix + ' 然后解释', prefix.length, 'src/App.vue');
    expect(result).toEqual({ text: '请检查\n@src/App.vue 然后解释', cursor: '请检查\n@src/App.vue '.length });
  });

  it('quotes paths containing whitespace and leaves room for typing', () => {
    const path = 'docs/a b.md';
    const result = insertFileMention('@', 1, path)!;
    expect(result.text).toBe('@"docs/a b.md" ');
    expect(result.cursor).toBe(result.text.length);
    expect(hasFileMention(result.text, path)).toBe(true);
  });

  it('matches remaining references but not deleted or extended filenames', () => {
    const token = fileMention('a.ts');
    expect(hasFileMention(`${token}x ${token}，检查`, 'a.ts')).toBe(true);
    expect(hasFileMention(`${token}x`, 'a.ts')).toBe(false);
    expect(hasFileMention('检查', 'a.ts')).toBe(false);
  });

  it('renders only attached references and preserves same-name paths and spacing', () => {
    const files = ['one/a.ts', 'two/a.ts'];
    expect(splitFileMentions('看 @two/a.ts 和 @one/a.ts\n@two/a.ts，@other', files)).toEqual([
      { text: '看 ' }, { text: 'a.ts', file: 'two/a.ts' }, { text: ' 和 ' },
      { text: 'a.ts', file: 'one/a.ts' }, { text: '\n' },
      { text: 'a.ts', file: 'two/a.ts' }, { text: '，@other' },
    ]);
  });

  it('shows only the basename of a quoted file and leaves unselected text intact', () => {
    const file = 'src/shared/a b.ts';
    expect(splitFileMentions(`@other ${fileMention(file)} @a.tsx`, [file, 'a.ts'])).toEqual([
      { text: '@other ' }, { text: 'a b.ts', file }, { text: ' @a.tsx' },
    ]);
  });

  it('allows a mention directly after Chinese text', () => {
    expect(mentionQuery('检查@Ap', 5)).toBe('Ap');
    expect(splitFileMentions('检查@src/App.vue的实现', ['src/App.vue'])).toEqual([
      { text: '检查' }, { file: 'src/App.vue', text: 'App.vue' }, { text: '的实现' },
    ]);
  });

  it('does not treat email addresses as file searches', () => {
    expect(mentionQuery('test@abc', 8)).toBeUndefined();
    expect(insertFileMention('test@abc', 8, 'a.ts')).toBeUndefined();
  });
});
