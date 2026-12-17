import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

function remarkFixKoreanBold() {
  const walk = (node) => {
    if (!node || !Array.isArray(node.children)) return;
    if (node.type === 'code' || node.type === 'inlineCode') return;
    const next = [];
    for (const child of node.children) {
      if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('**')) {
        const parts = child.value.split(/(\*\*[^*\n]+\*\*)/g);
        for (const part of parts) {
          if (!part) continue;
          if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
            next.push({ type: 'strong', children: [{ type: 'text', value: part.slice(2, -2) }] });
          } else {
            next.push({ type: 'text', value: part });
          }
        }
      } else {
        walk(child);
        next.push(child);
      }
    }
    node.children = next;
  };
  return (tree) => walk(tree);
}

export default defineConfig({
  // 배포 시 실제 도메인(또는 Cloudflare Pages/Vercel URL)으로 변경하세요.
  site: 'https://toolnote-blog.jca2337.workers.dev',
  integrations: [sitemap()],
  markdown: {
    remarkPlugins: [remarkFixKoreanBold],
    shikiConfig: {
      theme: 'github-dark',
    },
  },
});
