import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import satori from 'satori';
import { Resvg } from '@resvg/resvg-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BLOG_DIR = path.join(ROOT, 'src', 'content', 'blog');
const OUT_DIR = path.join(ROOT, 'public', 'images', 'posts');
const FONTS_DIR = path.join(ROOT, 'scripts', 'fonts');

const BRAND_MARK = 'TOOLNOTE.';
const BRAND_SUB = '툴노트 · IT·AI·생산성 비교 가이드';

let cachedFonts = null;

async function loadFonts() {
  if (cachedFonts) return cachedFonts;
  const [medium, bold] = await Promise.all([
    fs.readFile(path.join(FONTS_DIR, 'Pretendard-Medium.woff')),
    fs.readFile(path.join(FONTS_DIR, 'Pretendard-Bold.woff')),
  ]);
  cachedFonts = [
    { name: 'Pretendard', data: medium, weight: 500, style: 'normal' },
    { name: 'Pretendard', data: bold, weight: 700, style: 'normal' },
  ];
  return cachedFonts;
}

function parseFrontmatterSimple(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(title|description|category|tags):\s*(.+)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if (kv[1] === 'tags' && v.startsWith('[')) {
      try { meta.tags = JSON.parse(v); } catch { meta.tags = []; }
      continue;
    }
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      try { v = JSON.parse(v); } catch { v = v.slice(1, -1); }
    }
    meta[kv[1]] = v;
  }
  return meta;
}

function truncateText(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen - 1).trimEnd() + '…' : s;
}

export async function generateOgForPost({ slug, title, category, description, tags = [], force = false }) {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, `${slug}.png`);
  if (!force) {
    try {
      await fs.access(outPath);
      return outPath;
    } catch {}
  }

  const fonts = await loadFonts();
  const safeTitle = truncateText(title || slug, 52);
  const safeCat = String(category || '아티클').trim();
  const safeTags = (Array.isArray(tags) ? tags : [])
    .map((t) => String(t || '').trim())
    .filter(Boolean)
    .slice(0, 4);
  const titleSize = safeTitle.length > 36 ? 48 : safeTitle.length > 26 ? 54 : 60;

  const tree = {
    type: 'div',
    props: {
      style: {
        width: '1200px',
        height: '630px',
        backgroundImage: 'linear-gradient(135deg, #0b1120 0%, #111113 55%, #172554 100%)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: 'Pretendard',
        color: '#ffffff',
        position: 'relative',
      },
      children: [
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              top: 0,
              left: 0,
              width: '1200px',
              height: '8px',
              backgroundImage: 'linear-gradient(90deg, #0055ff 0%, #38bdf8 100%)',
            },
          },
        },
        {
          type: 'div',
          props: {
            style: {
              width: '1064px',
              height: '518px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
            },
            children: [
              // Header row: category pill + brand
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    width: '1064px',
                  },
                  children: [
                    {
                      type: 'div',
                      props: {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          backgroundColor: 'rgba(56, 189, 248, 0.14)',
                          color: '#38bdf8',
                          border: '1.5px solid rgba(56, 189, 248, 0.35)',
                          borderRadius: '999px',
                          padding: '10px 24px',
                          fontSize: '23px',
                          fontWeight: 700,
                        },
                        children: safeCat,
                      },
                    },
                    {
                      type: 'div',
                      props: {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          fontSize: '26px',
                          fontWeight: 700,
                          letterSpacing: '-0.03em',
                          color: '#e4e4e7',
                        },
                        children: BRAND_MARK,
                      },
                    },
                  ],
                },
              },
              // Main content: title + keyword tag pills
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '28px',
                    width: '1064px',
                  },
                  children: [
                    {
                      type: 'div',
                      props: {
                        style: {
                          width: '1064px',
                          fontSize: `${titleSize}px`,
                          fontWeight: 700,
                          lineHeight: 1.3,
                          letterSpacing: '-0.03em',
                          color: '#ffffff',
                        },
                        children: safeTitle,
                      },
                    },
                    safeTags.length > 0
                      ? {
                          type: 'div',
                          props: {
                            style: {
                              display: 'flex',
                              flexWrap: 'wrap',
                              gap: '12px',
                              width: '1064px',
                            },
                            children: safeTags.map((t) => ({
                              type: 'div',
                              props: {
                                style: {
                                  display: 'flex',
                                  alignItems: 'center',
                                  backgroundColor: 'rgba(255, 255, 255, 0.08)',
                                  border: '1px solid rgba(255, 255, 255, 0.16)',
                                  borderRadius: '10px',
                                  padding: '8px 18px',
                                  fontSize: '22px',
                                  fontWeight: 500,
                                  color: '#cbd5e1',
                                },
                                children: `#${t}`,
                              },
                            })),
                          },
                        }
                      : {
                          type: 'div',
                          props: {
                            style: {
                              width: '1064px',
                              fontSize: '24px',
                              fontWeight: 500,
                              color: '#94a3b8',
                            },
                            children: truncateText(description || BRAND_SUB, 80),
                          },
                        },
                  ],
                },
              },
              // Footer row
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    width: '1064px',
                    borderTop: '1.5px solid rgba(255, 255, 255, 0.14)',
                    paddingTop: '22px',
                  },
                  children: [
                    {
                      type: 'div',
                      props: {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          fontSize: '21px',
                          fontWeight: 500,
                          color: '#94a3b8',
                        },
                        children: BRAND_SUB,
                      },
                    },
                    {
                      type: 'div',
                      props: {
                        style: {
                          width: '68px',
                          height: '6px',
                          borderRadius: '999px',
                          backgroundImage: 'linear-gradient(90deg, #0055ff 0%, #38bdf8 100%)',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  };

  const svg = await satori(tree, { width: 1200, height: 630, fonts });
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: 1200 } });
  const pngBuffer = resvg.render().asPng();
  await fs.writeFile(outPath, pngBuffer);
  return outPath;
}

async function runCli() {
  const args = process.argv.slice(2);
  const forceAll = args.includes('--all');
  const slugIdx = args.indexOf('--slug');
  const onlySlug = slugIdx !== -1 ? args[slugIdx + 1] : null;

  const files = (await fs.readdir(BLOG_DIR)).filter((f) => f.endsWith('.md') || f.endsWith('.mdx'));
  let generated = 0;
  for (const file of files) {
    const slug = file.replace(/\.(md|mdx)$/, '');
    if (onlySlug && slug !== onlySlug) continue;
    const raw = await fs.readFile(path.join(BLOG_DIR, file), 'utf8');
    const meta = parseFrontmatterSimple(raw);
    await generateOgForPost({
      slug,
      title: meta.title || slug,
      category: meta.category || '아티클',
      description: meta.description || '',
      tags: meta.tags || [],
      force: forceAll || Boolean(onlySlug),
    });
    generated++;
  }
  console.log(`🖼️ OG 썸네일 점검/생성 완료 (${generated}건)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((err) => {
    console.error('❌ OG 썸네일 생성 오류:', err);
    process.exitCode = 1;
  });
}
