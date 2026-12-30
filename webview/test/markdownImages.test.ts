import MarkdownIt from 'markdown-it';
import { expect, it } from 'vitest';
import { installLocalImages } from '../src/utils/markdownImages';

const md = new MarkdownIt();
installLocalImages(md);
const render = (text: string) => md.render(text, { localImages: true });

it('defers local images to the extension, decoding paths and escaping attributes', () => {
  const html = render('![登录](</tmp/a b.png>) ![test](assets/a%22b.jpg)');
  expect(html).toContain('data-local-image="/tmp/a b.png"');
  expect(html).toContain('data-local-image="assets/a&quot;b.jpg"');
  expect(html).not.toContain('src=');
});

it('preserves non-chat Markdown, remote images and code examples', () => {
  expect(md.render('![x](x.png)')).toContain('src="x.png"');
  expect(render('![x](https://example.com/x.png)')).toContain('src="https://example.com/x.png"');
  expect(render('`![x](x.png)`\n\n```md\n![y](y.png)\n```')).not.toContain('data-local-image');
});
