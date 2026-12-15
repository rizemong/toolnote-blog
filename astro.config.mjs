import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  // 배포 시 실제 도메인(또는 Cloudflare Pages/Vercel URL)으로 변경하세요.
  site: 'https://example-tech-blog.pages.dev',
  integrations: [sitemap()],
  markdown: {
    shikiConfig: {
      theme: 'github-dark',
    },
  },
});
