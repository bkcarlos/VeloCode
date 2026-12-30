export function fileMention(file: string): string {
  return '@' + (/\s|"/.test(file) ? JSON.stringify(file) : file);
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function findMention(text: string, token: string, start: number): number {
  for (let i = text.indexOf(token, start); i !== -1; i = text.indexOf(token, i + 1)) {
    const next = text[i + token.length];
    if ((!i || /[\s\p{Script=Han}，。！？；、：]/u.test(text[i - 1])) &&
        (!next || /[\s\p{Script=Han}，。！？；、：,!?;]/u.test(next))) return i;
  }
  return -1;
}

export function hasFileMention(text: string, file: string): boolean {
  return findMention(text, fileMention(file), 0) !== -1;
}

export interface MentionPart { text: string; file?: string }

/** Only render references explicitly attached to this message, never arbitrary @ text. */
export function splitFileMentions(text: string, files: string[]): MentionPart[] {
  const matches: { start: number; token: string; file: string }[] = [];
  for (const file of new Set(files)) {
    const token = fileMention(file);
    let start = findMention(text, token, 0);
    while (start !== -1) {
      matches.push({ start, token, file });
      start = findMention(text, token, start + token.length);
    }
  }
  const parts: MentionPart[] = [];
  let offset = 0;
  for (const { start, token, file } of matches.sort((a, b) => a.start - b.start || b.token.length - a.token.length)) {
    if (start < offset) continue;
    if (start > offset) parts.push({ text: text.slice(offset, start) });
    parts.push({ file, text: fileName(file) });
    offset = start + token.length;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}

export function mentionQuery(text: string, cursor: number): string | undefined {
  return text.slice(0, cursor).match(/(?:^|[\s\p{Script=Han}，。！？；、：])@([^\s@]*)$/u)?.[1];
}

export function insertFileMention(text: string, cursor: number, file: string) {
  const query = mentionQuery(text, cursor);
  if (query === undefined) return;
  const prefix = text.slice(0, cursor - query.length - 1) + fileMention(file);
  const suffix = text.slice(cursor);
  const gap = /^\s/.test(suffix) ? '' : ' ';
  return { text: prefix + gap + suffix, cursor: prefix.length + 1 };
}
