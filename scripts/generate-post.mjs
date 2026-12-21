import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateOgForPost } from './generate-og.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const BLOG_DIR = path.join(ROOT_DIR, 'src', 'content', 'blog');
const TOPICS_PATH = path.join(__dirname, 'topics.json');
const ENV_PATH = path.join(ROOT_DIR, '.env');

/** Load simple KEY=VALUE pairs from .env without overriding existing process.env. */
async function loadEnv() {
  try {
    const raw = await fs.readFile(ENV_PATH, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // .env 파일이 없어도 동작합니다.
  }
}

function parseArgs(argv) {
  const opts = {
    topic: '',
    category: 'AI 툴',
    mock: false,
    draft: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mock') opts.mock = true;
    else if (arg === '--draft') opts.draft = true;
    else if (arg === '--topic' && argv[i + 1]) opts.topic = argv[++i];
    else if (arg === '--category' && argv[i + 1]) opts.category = argv[++i];
  }
  return opts;
}

function sanitizeSlug(raw) {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .split('-')
      .filter(Boolean)
      .slice(0, 3)
      .join('-')
      .slice(0, 32) || `post-${Date.now()}`
  );
}

function yamlEscape(str) {
  return JSON.stringify(String(str ?? ''));
}

function normalizeMarkdownBody(raw) {
  let text = String(raw || '').trim();
  if ((text.match(/\n/g) || []).length < 8) {
    text = text
      .replace(/\s+(#{2,3}\s+)/g, '\n\n$1')
      .replace(/\|\s+\|/g, '|\n|')
      .replace(/([^|\n])\s+(\|[^|\n]+\|)/g, '$1\n\n$2')
      .replace(/\s+(\*\s+\*\*|\d+\.\s+\*\*)/g, '\n\n$1');
  }
  return text
    .split(/\n{2,}/)
    .map((block) => {
      if (block.startsWith('#') || block.startsWith('|') || block.startsWith('*') || /^\d+\./.test(block) || block.length < 240) {
        return block;
      }
      const sentences = block.split(/(?<=(?:다|요|니다)\.)\s+/);
      if (sentences.length <= 3) return block;
      const chunks = [];
      for (let i = 0; i < sentences.length; i += 2) {
        chunks.push(sentences.slice(i, i + 2).join(' '));
      }
      return chunks.join('\n\n');
    })
    .join('\n\n')
    .trim();
}

function buildMarkdown({ title, description, pubDate, createdAt, category, tags, coverNodes, draft, faq, sources, captureGuides, infographic, body }) {
  const lines = [
    '---',
    `title: ${yamlEscape(title)}`,
    `description: ${yamlEscape(description)}`,
    `pubDate: ${pubDate}`,
    `createdAt: ${yamlEscape(createdAt || new Date().toISOString())}`,
    `category: ${yamlEscape(category)}`,
    `tags: [${tags.map((t) => yamlEscape(t)).join(', ')}]`,
    ...(Array.isArray(coverNodes) && coverNodes.length >= 2
      ? [`coverNodes: [${coverNodes.slice(0, 3).map((n) => yamlEscape(n)).join(', ')}]`]
      : []),
    `draft: ${draft ? 'true' : 'false'}`,
  ];

  if (Array.isArray(faq) && faq.length > 0) {
    lines.push('faq:');
    for (const item of faq) {
      lines.push(`  - question: ${yamlEscape(item.question)}`);
      lines.push(`    answer: ${yamlEscape(item.answer)}`);
    }
  }

  if (Array.isArray(sources) && sources.length > 0) {
    lines.push('sources:');
    for (const src of sources) {
      lines.push(`  - title: ${yamlEscape(src.title)}`);
      lines.push(`    url: ${yamlEscape(src.url)}`);
    }
  }

  if (Array.isArray(captureGuides) && captureGuides.length > 0) {
    lines.push('captureGuides:');
    for (const cg of captureGuides.slice(0, 2)) {
      lines.push(`  - url: ${yamlEscape(cg.url)}`);
      lines.push(`    area: ${yamlEscape(cg.area)}`);
      lines.push(`    caption: ${yamlEscape(cg.caption || '')}`);
      lines.push(`    filename: ${yamlEscape(cg.filename)}`);
      lines.push(`    insertAfterHeading: ${yamlEscape(cg.insertAfterHeading)}`);
    }
  }

  if (infographic && typeof infographic === 'object') {
    lines.push('infographic:');
    if (Array.isArray(infographic.metrics) && infographic.metrics.length > 0) {
      lines.push('  metrics:');
      for (const m of infographic.metrics.slice(0, 4)) {
        lines.push(`    - label: ${yamlEscape(m.label || '')}`);
        lines.push(`      score: ${Math.max(10, Math.min(100, Number(m.score) || 70))}`);
        lines.push(`      value: ${yamlEscape(m.value || '')}`);
      }
    }
    if (Array.isArray(infographic.pros) && infographic.pros.length > 0) {
      lines.push('  pros:');
      for (const p of infographic.pros.slice(0, 3)) lines.push(`    - ${yamlEscape(p)}`);
    }
    if (Array.isArray(infographic.cons) && infographic.cons.length > 0) {
      lines.push('  cons:');
      for (const c of infographic.cons.slice(0, 3)) lines.push(`    - ${yamlEscape(c)}`);
    }
    if (Array.isArray(infographic.picks) && infographic.picks.length > 0) {
      lines.push('  picks:');
      for (const pk of infographic.picks.slice(0, 3)) {
        lines.push(`    - audience: ${yamlEscape(pk.audience || '')}`);
        lines.push(`      recommendation: ${yamlEscape(pk.recommendation || '')}`);
      }
    }
  }

  lines.push('---', '', normalizeMarkdownBody(body), '');
  return lines.join('\n');
}

function generateMockArticle(topic, category) {
  const dateStr = new Date().toISOString().slice(0, 10);
  const slug = `mock-guide-${Date.now()}`;
  return {
    slug,
    title: `${topic} — 핵심 비교 및 실전 선택 가이드`,
    description: `${topic}에 대해 주요 기능, 요금제, 장단점 비교표와 실무 적용 팁을 한눈에 정리한 테스트 가이드입니다.`,
    category,
    tags: ['테스트포스트', category, '비교가이드', '생산성'],
    faq: [
      {
        question: '실제 AI 글 생성은 어떻게 켜나요?',
        answer: '프로젝트 루트의 .env 파일에 무료 Gemini API 키(GEMINI_API_KEY)를 입력한 뒤 npm run generate 명령을 실행하면 됩니다.',
      },
      {
        question: '자동 생성된 글을 검토 후 발행할 수 있나요?',
        answer: '네. npm run generate -- --draft 옵션을 사용하면 초안(draft: true) 상태로 저장되어 확인 후 발행할 수 있습니다.',
      },
    ],
    body: `> 이 글은 \`--mock\` 테스트 모드로 생성된 샘플 포스트입니다. 실제 운영 시에는 \`GEMINI_API_KEY\`를 설정해 맞춤형 SEO 원고를 자동 생성할 수 있습니다.

${topic}에 관심이 있는 실무자와 1인 크리에이터를 위해 핵심 기준을 정리했습니다. (생성일: ${dateStr})

## 한눈에 보는 핵심 비교표

| 비교 항목 | 무료 플랜 | 프로(유료) 플랜 | 비고 |
| :--- | :--- | :--- | :--- |
| **초기 비용** | 0원 | 월 10~20달러 내외 | 연간 결제 시 할인 |
| **자동화 연동** | 기본 기능 제공 | API 및 웹훅 지원 | 실무 효율 향상 |
| **추천 대상** | 입문자·테스트 목적 | 팀·수익화 운영자 | 트래픽 증가 시 업그레이드 |

## 도입 전 확인해야 할 3가지 기준

1. **유지 비용 대비 효율**: 무료 티어로 먼저 테스트한 뒤, 실제 시간 절약 효과가 검증되면 유료 플랜을 고려하세요.
2. **기존 도구와의 연동성**: 현재 사용 중인 캘린더, 메신저, 클라우드 저장소와 자연스럽게 연결되는지 확인해야 합니다.
3. **데이터 백업 및 이식성**: Markdown이나 CSV 등 표준 포맷으로 데이터를 내보낼 수 있는지 체크하세요.

## 마무리 요약

처음부터 완벽한 유료 도구를 고르기보다 **무료 플랜으로 작은 워크플로우를 먼저 완성**해 보는 것이 가장 안전합니다.`,
  };
}

function buildRssQueries(topic) {
  const raw = String(topic || '').trim();
  const quoted = [...raw.matchAll(/['"‘’“”]([^'"‘’“”]{2,30})['"‘’“”]/g)].map((m) => m[1].trim());
  const cleaned = raw
    .replace(/['"‘’“”()\[\],·:]/g, ' ')
    .replace(/\b(총정리|완벽|가이드|분석|추천|비교|방법|장점|단점|장·단점|장단점|및|필수|체크|선택|정리)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter((w) => w.length >= 2);
  const queries = [];
  if (quoted.length > 0) queries.push(`${quoted[0]} ${words.filter((w) => !quoted[0].includes(w)).slice(0, 2).join(' ')}`.trim());
  if (words.length > 0) queries.push(words.slice(0, 5).join(' '));
  if (words.length > 3) queries.push(words.slice(0, 3).join(' '));
  return [...new Set(queries.filter(Boolean))];
}

function parseGoogleNewsRss(xml) {
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  const decodeHtml = (s) =>
    String(s || '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  while ((m = itemRe.exec(xml)) !== null && items.length < 8) {
    const block = m[1];
    const getTag = (tag) => {
      const r = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return r ? r[1].trim() : '';
    };
    const title = decodeHtml(getTag('title'));
    const link = getTag('link').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
    const pubDate = getTag('pubDate').trim();
    const source = decodeHtml(getTag('source'));
    const desc = decodeHtml(getTag('description'));
    if (title && /^https?:\/\//i.test(link)) {
      items.push({ title, link, pubDate, source, desc });
    }
  }
  return items;
}

function isOfficialSourceUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch { return false; }
  if (!/^https?:$/i.test(u.protocol)) return false;
  if (rawUrl.length > 200) return false;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const full = `${host}${u.pathname}${u.search}`.toLowerCase();

  if (/\.(go\.kr|gov|or\.kr|re\.kr|ac\.kr|edu)$/.test(host)) return true;

  const blockedHost = /(news|press|media|journal|times|herald|daily|today|ilbo|shinmun|sisa|econ|zdnet|etnews|bloter|aitimes|thelec|yna\.|yonhap|chosun|joongang|donga|hani\.|khan\.|mk\.co\.kr|hankyung|mt\.co\.kr|sedaily|fnnews|edaily|asiae|inews24|dt\.co\.kr|boannews|newspim|newsis|news1|ytn\.|mbc\.|kbs\.|sbs\.|jtbc|ohmynews|eroun|greened|insightkorea|newneek|namu\.wiki|wikipedia|wiki|blog|cafe|tistory|brunch|velog|medium|tilnote|danghh|ajung|ader\.|adcr\.|searchad|doubleclick|googleadservices|coupang|smartstore|gmarket|11st|danawa|enuri|v\.daum\.net|n\.news\.naver|youtube|youtu\.be|reddit|dcinside|fmkorea|clien|ppomppu|ruliweb|instagram|facebook|twitter|x\.com)/i;
  if (blockedHost.test(host)) return false;
  if (/(\/news\/articleview|\/article\/|\/articles\/|idxno=|\/news\/read|\/blog\/)/i.test(full)) return false;

  return true;
}

async function searchWithTavily(topic, tavilyKey) {
  if (!tavilyKey) return null;
  const queries = buildRssQueries(topic);
  const baseQuery = queries[0] || String(topic || '').trim().slice(0, 120);
  const year = String(new Date().getFullYear());
  const query = /\b20\d{2}\b/.test(baseQuery) ? baseQuery : `${baseQuery} ${year}`;
  const isNewsTopic = /(출시|발표|신제품|업데이트|개편|최신|뉴스|이슈|논란|상용화|베타|모두의\s*AI)/i.test(String(topic || ''));

  const excludeDomains = [
    'blog.naver.com', 'm.blog.naver.com', 'cafe.naver.com', 'kin.naver.com',
    'ader.naver.com', 'adcr.naver.com', 'searchad.naver.com', 'smartstore.naver.com',
    'tistory.com', 'brunch.co.kr', 'velog.io', 'medium.com', 'blog.daum.net', 'tilnote.io',
    'dcinside.com', 'fmkorea.com', 'ruliweb.com', 'clien.net', 'ppomppu.co.kr',
    'youtube.com', 'youtu.be', 'instagram.com', 'facebook.com', 'x.com', 'twitter.com',
    'coupang.com', 'ad.daum.net', 'googleadservices.com', 'doubleclick.net',
  ];

  const attempts = isNewsTopic
    ? [
        { api_key: tavilyKey, query, topic: 'news', days: 30, search_depth: 'basic', include_answer: true, max_results: 6, exclude_domains: excludeDomains },
        { api_key: tavilyKey, query, search_depth: 'basic', include_answer: true, max_results: 6, exclude_domains: excludeDomains },
      ]
    : [{ api_key: tavilyKey, query, search_depth: 'basic', include_answer: true, max_results: 6, exclude_domains: excludeDomains }];

  for (const body of attempts) {
    try {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const results = Array.isArray(data.results) ? data.results : [];
      if (results.length < 2 && attempts.length > 1 && body.topic === 'news') continue;
      if (results.length === 0 && !data.answer) continue;

      const noteParts = [];
      if (data.answer) noteParts.push(`[핵심 검색 요약]\n${data.answer}`);
      results.forEach((r, i) => {
        const content = String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 450);
        const pub = r.published_date ? ` (${r.published_date})` : '';
        noteParts.push(`${i + 1}. ${r.title || '참고 문서'}${pub} (${r.url})\n   내용: ${content}`);
      });

      const sources = [];
      const seen = new Set();
      for (const r of results) {
        const url = String(r.url || '').trim();
        if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
        if (!isOfficialSourceUrl(url)) continue;
        seen.add(url);
        let host = '';
        try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
        const rawTitle = String(r.title || host || url).trim();
        const shortTitle = rawTitle.length > 60 ? rawTitle.slice(0, 60) + '…' : rawTitle;
        sources.push({ title: host ? `${shortTitle} (${host})` : shortTitle, url });
        if (sources.length >= 4) break;
      }
      const officialDomains = [
        'korea.kr', 'msit.go.kr', 'nipa.kr', 'kisa.or.kr',
        'openai.com', 'anthropic.com', 'claude.ai', 'ai.google.dev', 'gemini.google.com',
        'workspace.google.com', 'cloud.google.com', 'microsoft.com', 'aws.amazon.com',
        'ncloud.com', 'cloudflare.com', 'vercel.com', 'github.com', 'supabase.com',
        'notion.so', 'notion.com', 'obsidian.md', 'canva.com', 'miricanvas.com',
        'figma.com', 'slack.com', 'zapier.com', 'make.com', 'n8n.io', 'perplexity.ai',
        'cursor.com', 'adobe.com', 'linear.app', 'dropbox.com', 'zoom.us',
        'sktelecom.com', 'kt.com', 'lguplus.com', 'kakaocorp.com', 'navercorp.com',
      ];
      if (sources.length < 2) {
        try {
          const offRes = await fetch('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              api_key: tavilyKey,
              query: `${baseQuery} 공식 기능 요금 가이드`,
              search_depth: 'basic',
              max_results: 5,
              include_domains: officialDomains,
            }),
          });
          if (offRes.ok) {
            const offData = await offRes.json();
            for (const r of offData.results || []) {
              const url = String(r.url || '').trim();
              if (!/^https?:\/\//i.test(url) || seen.has(url) || !isOfficialSourceUrl(url)) continue;
              seen.add(url);
              let host = '';
              try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
              const rawTitle = String(r.title || host || url).trim();
              const shortTitle = rawTitle.length > 60 ? rawTitle.slice(0, 60) + '…' : rawTitle;
              sources.push({ title: host ? `${shortTitle} (${host})` : shortTitle, url });
              const c = String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 350);
              if (c) noteParts.push(`[공식 사이트 자료] ${rawTitle} (${url})\n   내용: ${c}`);
              if (sources.length >= 4) break;
            }
          }
        } catch {}
      }

      return { notes: noteParts.join('\n\n'), sources };
    } catch {}
  }
  return null;
}

async function researchWithGoogleSearch(topic) {
  const tavilyKey = process.env.TAVILY_API_KEY || '';
  if (tavilyKey) {
    const tv = await searchWithTavily(topic, tavilyKey);
    if (tv && tv.notes) {
      console.log(`🔎 Tavily 실시간 웹 검색 완료: ${tv.sources.length}건 참고`);
      return tv;
    }
  }

  let items = [];
  for (const q of buildRssQueries(topic)) {
    try {
      const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ko&gl=KR&ceid=KR:ko`;
      const res = await fetch(rssUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ToolNoteBot/1.0)' },
      });
      if (!res.ok) continue;
      const parsed = parseGoogleNewsRss(await res.text());
      if (parsed.length >= 2) {
        items = parsed;
        break;
      }
      if (parsed.length > items.length) items = parsed;
    } catch {}
  }

  const sources = [];
  const notes = items
    .map((it, i) => `${i + 1}. [${it.source || '뉴스'}] ${it.title} (${it.pubDate})\n   요약: ${it.desc.slice(0, 260)}`)
    .join('\n');

  console.log(`📰 무료 한국 뉴스 검색 완료: ${items.length}건 참고 (출처는 공식 사이트만 표시)`);
  return { notes, sources };
}

async function callGeminiWithFallback(payload, apiKey, primaryModel = 'gemini-3.5-flash') {
  const candidates = [...new Set([primaryModel, 'gemini-3.5-flash', 'gemini-3.5-flash-lite'])];
  const retryDelays = [3000, 6000, 12000, 20000];
  let lastError = '';

  for (const model of candidates) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (res.ok) {
          const data = await res.json();
          const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (txt && payload?.generationConfig?.responseMimeType === 'application/json') {
            try {
              JSON.parse(txt);
              return data;
            } catch {
              lastError = `Gemini JSON 파싱 실패 (${model}, 시도 ${attempt + 1})`;
              console.log(`⚠️ ${lastError}, 재시도합니다...`);
            }
          } else if (txt) {
            return data;
          } else {
            lastError = `Gemini 빈 응답 (${model}, 시도 ${attempt + 1})`;
          }
        } else {
          lastError = `Gemini API 오류 (${res.status}): ${await res.text()}`;
          if (![429, 500, 502, 503, 504].includes(res.status)) throw new Error(lastError);
          console.log(`⚠️ ${model} 일시 오류 (${res.status}), ${retryDelays[attempt] / 1000}초 후 재시도...`);
        }
      } catch (err) {
        if (String(err.message || '').startsWith('Gemini API 오류 (')) throw err;
        lastError = `네트워크 오류 (${model}): ${err.message}`;
      }
      await new Promise((r) => setTimeout(r, retryDelays[attempt] || 5000));
    }
  }
  throw new Error(lastError || 'Gemini API 호출 실패');
}

async function generateWithGemini(topic, category, apiKey, model) {
  console.log('🔍 Google 검색으로 최신 정보 및 출처를 조사하는 중...');
  const research = await researchWithGoogleSearch(topic, apiKey, model);

  const researchBlock = research.notes
    ? `\n\n[최신 웹 검색 조사 결과 - 반드시 이 팩트를 우선 반영하세요]\n${research.notes}\n`
    : '';

  const todayKst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const prompt = `당신은 한국어 IT·AI·생산성 소프트웨어 전문 매거진 '툴노트(ToolNote)'의 시니어 에디터입니다.
한국의 직장인, 프리랜서, 소상공인, 1인 크리에이터가 네이버와 구글 코리아에서 실제로 많이 검색하는 실용적인 장문 아티클을 작성하세요.

오늘 날짜: ${todayKst} (한국시간) — 이미 지난 날짜의 일정을 "출시 예정"처럼 미래형으로 쓰지 말고, 오늘 날짜(${todayKst}) 시점에 맞춰 최신 사실 기준으로 서술하세요.
주제: ${topic}
카테고리: ${category}
${researchBlock}
작성 규칙:
1. 분량: 본문(body)은 한국어 공백 포함 **2,600자 ~ 4,000자** 정도로 충실하되 중간에 끊기지 않고 마지막 마무리 문단까지 완결되게 작성하세요. (확인되지 않은 최신 수치만 지어내지 말라는 뜻이며, 검증된 기본 개념·동작 원리·선택 기준·체크리스트는 풍부하게 서술하세요.)
2. **절대 사실 원칙 & 주제-제목 일치 (환각·이탈 금지)**:
   - 검색 결과에 **주제와 무관한 기업 홍보·기부 캠페인·마라톤·단순 행사 보도자료**가 있으면 과감히 제외하고, 원래 주제에 직접 관련된 내용만 다루세요.
   - **제목(title) 작성 규칙**: 공백 포함 **28~40자(최대 48자 엄수)**로 간결하게 짓고, 반드시 본문에서 실제로 다룬 핵심 내용과 100% 일치하게 작성하세요.
   - **AI 상투어 금지**: "급변하는 시대에", "결론부터 말씀드리면", "~에 대해 알아보겠습니다", "전문가 시각에서 정밀 분석", "완벽 가이드", "완벽 비교", "총정리", "필수 불가결", "다양한 혜택을 누릴 수 있습니다" 같은 기계적 상투어를 제목·도입부·본문 어디에도 쓰지 마세요.
   - 확인되지 않은 요금·API 단가·퍼센트(%) 수치·존재하지 않는 URL은 **절대 지어내지 마세요**.
   - 무료 서비스에 없는 유료 요금제나 가상 기업 비용을 억지로 넣지 말고, 확인된 사실 중심으로 작성하세요.
   - 본문 안에 확인되지 않은 웹사이트 주소를 임의로 적지 마세요.
   - **자료 충돌 시 우선순위 & 위아래 수치 통일**: 검색 결과끼리 수치가 다르면 ① 공식 홈페이지·정부/기관 발표 → ② 오늘 날짜에 가장 가까운 최신 언론 기사 순으로 채택하고(과장·홍보성 수치는 배제), 도입부·비교표·본문·FAQ 전체에서 반드시 동일한 수치로 통일하세요.
3. 구조 (본문에는 H1(#)을 쓰지 말고 H2(##)와 H3(###)만 사용):
   - 매번 똑같은 4단 틀을 반복하지 말고, 주제 성격에 맞춰 소제목과 흐름을 자연스럽게 변주하세요:
     * **비교형**: 선택 기준 요약 → 핵심 비교표 → 각 서비스별 장단점과 실무 체감 차이 → 도입 전 확인 사항
     * **뉴스·출시형**: 변경된 핵심 배경 → 이용 방법·지원 범위 → 초기 반응 및 한계 → 도입 판단 기준
     * **실전 가이드형**: 자주 겪는 문제 → 단계별 활용 흐름 → 비용·한도 주의점 → 실수 방지 체크리스트
   - 주의: '상황별 추천'은 하단 인포그래픽 카드로 별도 표시되므로 본문 끝에 같은 추천 목록을 중복 작성하지 마세요.
4. 문체: 과장되거나 광고 같은 어조를 피하고, 차분하고 신뢰감 있는 에디토리얼 매거진 톤("~합니다", "~하세요")을 유지하세요.
5. FAQ: 검색자가 실제로 궁금해할 만한 구체적인 질문과 답변 4개를 faq 배열에 작성하세요.
6. 중요: body 문자열 안에는 문단, 소제목(##, ###), 표 각 행 사이에 반드시 줄바꿈(\\n)을 포함해 작성하고, 본문 중간에 강조할 내용 1~2개는 인용 콜아웃으로 넣되 "핵심 포인트"만 반복하지 말고 \`> **실전 팁:**\`, \`> **주의할 점:**\`, \`> **체크 기준:**\`, \`> **비용 함정:**\` 등 문맥에 맞게 라벨을 다양화하세요.
7. 인포그래픽(infographic): 글의 핵심을 시각화할 수 있도록 metrics(3~4개, 20~100 점수 및 짧은 요약값), pros(장점 3개), cons(주의할 점 3개), picks(상황별 추천 3개)를 반드시 채우세요.
8. 실제 화면 캡처 가이드(captureGuides): 본문 중간에 넣으면 좋은 실제 화면 캡처 1~2곳을 제안하세요. url은 반드시 위 [최신 웹 검색 조사 결과]에 실제로 등장한 공식 페이지 주소만 사용하고, 없는 URL은 절대 만들지 마세요. (적합한 공식 URL이 없으면 빈 배열 [])
9. 아래 JSON 스키마에 정확히 맞춰 응답하세요.`;

  const payload = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.65,
      maxOutputTokens: 16384,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          slug: { type: 'STRING', description: 'URL용 짧은 영문 2~3단어 kebab-case (예: notion-obsidian, canva-miricanvas)' },
          title: { type: 'STRING', description: '공백 포함 28~40자(최대 48자) 한국어 제목. "완벽 가이드/총정리/완벽 비교" 등 AI 상투어 금지' },
          description: { type: 'STRING', description: '120~150자 내외의 메타 설명' },
          tags: { type: 'ARRAY', items: { type: 'STRING' } },
          coverNodes: { type: 'ARRAY', items: { type: 'STRING' }, description: '비교 글일 경우 상단 VS 박스에 표시할 핵심 비교 대상 2~3개. 비교 글이 아니면 []' },
          faq: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                question: { type: 'STRING' },
                answer: { type: 'STRING' },
              },
              required: ['question', 'answer'],
            },
          },
          infographic: {
            type: 'OBJECT',
            properties: {
              metrics: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    label: { type: 'STRING' },
                    score: { type: 'INTEGER' },
                    value: { type: 'STRING' },
                  },
                  required: ['label', 'score', 'value'],
                },
              },
              pros: { type: 'ARRAY', items: { type: 'STRING' } },
              cons: { type: 'ARRAY', items: { type: 'STRING' } },
              picks: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    audience: { type: 'STRING' },
                    recommendation: { type: 'STRING' },
                  },
                  required: ['audience', 'recommendation'],
                },
              },
            },
            required: ['metrics', 'pros', 'cons', 'picks'],
          },
          captureGuides: {
            type: 'ARRAY',
            description: '본문 중간에 넣을 실제 공식 화면 캡처 가이드 1~2곳 (실존 공식 URL만 사용)',
            items: {
              type: 'OBJECT',
              properties: {
                url: { type: 'STRING', description: '검색 결과에 실제 등장한 공식 페이지 URL' },
                area: { type: 'STRING', description: '어느 화면/영역을 캡처하면 좋은지 구체적 설명' },
                caption: { type: 'STRING', description: '이미지 아래에 넣을 짧은 설명(alt/캡션)' },
                filename: { type: 'STRING', description: '저장 파일명 (예: public/images/posts/<slug>-1.png)' },
                insertAfterHeading: { type: 'STRING', description: '본문에서 이미지를 넣을 H2/H3 소제목' },
              },
              required: ['url', 'area', 'caption', 'filename', 'insertAfterHeading'],
            },
          },
          body: { type: 'STRING', description: 'Markdown 형식 본문 (H2/H3/비교표 포함)' },
        },
        required: ['slug', 'title', 'description', 'tags', 'faq', 'infographic', 'captureGuides', 'body'],
      },
    },
  };

  const data = await callGeminiWithFallback(payload, apiKey, model);
  const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawJson) {
    throw new Error('Gemini API 응답에서 본문 JSON을 찾을 수 없습니다.');
  }

  const parsed = JSON.parse(rawJson);
  const cleanSlug = sanitizeSlug(parsed.slug);
  const finalSources = research.sources;
  const allowedUrls = new Set(finalSources.map((s) => s.url));
  const rawGuides = Array.isArray(parsed.captureGuides) ? parsed.captureGuides : [];
  const cleanGuides = rawGuides
    .filter((g) => g && typeof g.url === 'string' && /^https?:\/\//i.test(g.url) && isOfficialSourceUrl(g.url) && (allowedUrls.size === 0 || allowedUrls.has(g.url) || research.notes.includes(g.url)))
    .slice(0, 2)
    .map((g, idx) => ({
      url: g.url.trim(),
      area: String(g.area || '').trim(),
      caption: String(g.caption || '').trim(),
      filename: `public/images/posts/${cleanSlug}-${idx + 1}.png`,
      insertAfterHeading: String(g.insertAfterHeading || '').trim(),
    }))
    .filter((g) => g.area);

  return {
    ...parsed,
    slug: cleanSlug,
    category,
    sources: finalSources,
    captureGuides: cleanGuides,
  };
}

async function pickOrGenerateTopic(apiKey, model) {
  const raw = await fs.readFile(TOPICS_PATH, 'utf8');
  const topics = JSON.parse(raw);
  const pendingIndices = topics
    .map((t, i) => (t.status === 'pending' ? i : -1))
    .filter((i) => i !== -1);
  if (pendingIndices.length > 0) {
    const idx = pendingIndices[Math.floor(Math.random() * pendingIndices.length)];
    return { topics, idx, item: topics[idx] };
  }

  if (!apiKey) {
    return { topics, idx: -1, item: null };
  }

  console.log('💡 대기 중인 주제가 없어 AI가 새 주제를 자동 선정합니다...');
  const existingList = topics.map((t) => `- ${t.topic}`).join('\n');
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `당신은 한국어 IT·AI·생산성 소프트웨어 매거진 '툴노트'의 편집장입니다.
한국의 직장인, 소상공인, 대학생, 1인 크리에이터가 실제로 한국(네이버·구글 코리아)에서 많이 검색하고 애드센스 광고 단가(CPC)도 높은 새로운 블로그 주제 1개를 선정해 주세요.
한국 실정(국내 협업 툴, 스마트스토어·카톡 연동, 원화 요금제, 한국어 지원 여부 등)에 맞는 주제를 우선하세요.
이미 다룬 아래 주제와 겹치지 않게 선정하세요:\n${existingList}`,
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.8,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            topic: { type: 'STRING' },
            category: { type: 'STRING' },
          },
          required: ['topic', 'category'],
        },
      },
    }),
  });

  if (!res.ok) return { topics, idx: -1, item: null };
  const data = await res.json();
  const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
  if (!parsed.topic) return { topics, idx: -1, item: null };

  const newItem = { topic: parsed.topic, category: parsed.category || 'AI 툴', status: 'pending' };
  topics.push(newItem);
  return { topics, idx: topics.length - 1, item: newItem };
}

async function main() {
  await loadEnv();
  const opts = parseArgs(process.argv.slice(2));

  const apiKey = process.env.GEMINI_API_KEY || '';
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash';

  let topic = opts.topic;
  let category = opts.category;
  let queueState = null;

  if (!topic) {
    queueState = await pickOrGenerateTopic(apiKey, model);
    if (!queueState.item) {
      console.log('대기 중인 주제가 없습니다. scripts/topics.json에 주제를 추가하거나 --topic 옵션을 사용하세요.');
      return;
    }
    topic = queueState.item.topic;
    category = queueState.item.category || category;
  }

  const useMock = opts.mock || !apiKey;

  if (!opts.mock && !apiKey) {
    console.log('ℹ️ GEMINI_API_KEY가 설정되지 않아 무료 테스트 모드(--mock)로 생성합니다.');
  }

  console.log(`📝 글 생성 중: "${topic}" (모드: ${useMock ? '테스트 Mock' : `Gemini ${model}`})`);

  const article = useMock
    ? generateMockArticle(topic, category)
    : await generateWithGemini(topic, category, apiKey, model);

  const now = new Date();
  const pubDate = now.toISOString().slice(0, 10);
  const createdAt = now.toISOString();
  const filename = `${article.slug}.md`;
  const targetPath = path.join(BLOG_DIR, filename);

  await fs.mkdir(BLOG_DIR, { recursive: true });
  const markdown = buildMarkdown({
    ...article,
    pubDate,
    createdAt,
    draft: opts.draft,
  });

  await fs.writeFile(targetPath, markdown, 'utf8');
  console.log(`✅ 저장 완료: src/content/blog/${filename}`);

  try {
    const ogPath = await generateOgForPost({
      slug: article.slug,
      title: article.title,
      category: article.category,
      description: article.description,
      tags: article.tags || [],
      force: true,
    });
    console.log(`🖼️ 대표 썸네일 생성 완료: ${path.relative(ROOT, ogPath)}`);
  } catch (err) {
    console.log(`⚠️ 대표 썸네일 생성 건너뜀: ${err.message}`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const summaryLines = [
      `## 📝 자동 생성 완료: ${article.title}`,
      `- 파일: \`src/content/blog/${filename}\``,
      `- 대표 썸네일: \`public/images/posts/${article.slug}.png\``,
      '',
    ];
    if (Array.isArray(article.captureGuides) && article.captureGuides.length > 0) {
      summaryLines.push('### 📸 실제 화면 캡처 체크리스트 (선택 추가용)');
      article.captureGuides.forEach((g, idx) => {
        summaryLines.push(`- [ ] **캡처 ${idx + 1}**: [${g.url}](${g.url})`);
        summaryLines.push(`  - 찍을 위치: ${g.area}`);
        summaryLines.push(`  - 저장 파일명: \`${g.filename}\``);
        summaryLines.push(`  - 넣을 소제목 아래: **${g.insertAfterHeading}**`);
        if (g.caption) summaryLines.push(`  - 추천 캡션: ${g.caption}`);
      });
      summaryLines.push('');
    }
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summaryLines.join('\n') + '\n', 'utf8');
  }

  if (queueState && queueState.idx !== -1 && !opts.mock) {
    queueState.topics[queueState.idx].status = 'done';
    queueState.topics[queueState.idx].generatedFile = filename;
    queueState.topics[queueState.idx].generatedAt = pubDate;
    await fs.writeFile(TOPICS_PATH, JSON.stringify(queueState.topics, null, 2) + '\n', 'utf8');
    console.log('📌 scripts/topics.json 상태 업데이트 완료');
  }
}

main().catch((err) => {
  console.error('❌ 글 생성 실패:', err.message);
  process.exitCode = 1;
});
