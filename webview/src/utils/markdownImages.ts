import type MarkdownIt from 'markdown-it';

/** Keep local paths out of browser requests. The extension resolves them after rendering. */
export function installLocalImages(md: MarkdownIt): void {
  const original = md.renderer.rules.image!;
  md.renderer.rules.image = (tokens, idx, options, env, renderer) => {
    const token = tokens[idx];
    const src = token.attrGet('src') ?? '';
    if (!env?.localImages || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(src) && !/^[a-z]:[\\/]/i.test(src)) {
      return original(tokens, idx, options, env, renderer);
    }
    let path: string;
    try { path = decodeURIComponent(src.split(/[?#]/)[0]); } catch { path = ''; }
    if (!/\.(?:png|jpe?g|gif|webp)$/i.test(path)) return original(tokens, idx, options, env, renderer);
    const alt = renderer.renderInlineAsText(token.children ?? [], options, env) || path;
    return `<img data-local-image="${md.utils.escapeHtml(path)}" alt="${md.utils.escapeHtml(alt)}" style="max-width:100%;max-height:360px;object-fit:contain">`;
  };
}
