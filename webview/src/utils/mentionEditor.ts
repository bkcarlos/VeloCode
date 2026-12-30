import { fileMention, splitFileMentions } from '@shared/fileMentions';

// The visible filename and its serialized @path have different lengths.
// Use the same serialized offsets for selection, autocomplete and sending.
export function editorText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (node instanceof HTMLElement && node.dataset.file) return fileMention(node.dataset.file);
  if (node instanceof HTMLBRElement) return node.nextSibling ? '\n' : '';
  return Array.from(node.childNodes, editorText).join('');
}

export function editorFiles(root: HTMLElement): string[] {
  return [...new Set(Array.from(root.querySelectorAll<HTMLElement>('[data-file]'), el => el.dataset.file!))];
}

export function cursorOffset(root: HTMLElement): number {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !root.contains(selection.anchorNode)) return editorText(root).length;
  const range = selection.getRangeAt(0).cloneRange();
  range.collapse(true);
  range.setStart(root, 0);
  return editorText(range.cloneContents()).length;
}

/** A completed chip is not a new @ query, even when its trailing space is removed. */
export function typingPrefix(root: HTMLElement): string {
  const selection = window.getSelection();
  const node = selection?.focusNode;
  if (!selection?.isCollapsed || !(node instanceof Text) || !root.contains(node)) return '';
  return node.data.slice(0, selection.focusOffset);
}

/** Only rebuild on explicit actions, never during typing or IME composition. */
export function writeEditor(root: HTMLElement, text: string, files: string[], cursor = text.length): void {
  root.replaceChildren();
  for (const part of splitFileMentions(text, files)) {
    if (!part.file) {
      root.append(part.text);
      continue;
    }
    const chip = document.createElement('span');
    chip.contentEditable = 'false';
    chip.className = 'vc-file-mention';
    chip.dataset.file = chip.title = part.file;
    chip.textContent = part.text;
    root.append(chip);
  }
  root.focus();
  const range = document.createRange();
  range.selectNodeContents(root);
  range.collapse(false);
  for (const child of Array.from(root.childNodes)) {
    const size = editorText(child).length;
    if (cursor <= size) {
      if (child instanceof Text) range.setStart(child, cursor);
      else if (cursor === 0) range.setStartBefore(child);
      else range.setStartAfter(child);
      range.collapse(true);
      break;
    }
    cursor -= size;
  }
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
}
