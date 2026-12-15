import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const BLOG_DIR = path.join(ROOT_DIR, 'src', 'content', 'blog');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const TOPICS_PATH = path.join(__dirname, 'topics.json');
const CATEGORIES_PATH = path.join(__dirname, 'categories.json');
const WORKFLOW_PATH = path.join(ROOT_DIR, '.github', 'workflows', 'auto-post.yml');
const CONSTS_PATH = path.join(ROOT_DIR, 'src', 'consts.ts');
const PORT = Number(process.env.ADMIN_PORT || 4322);

async function readCategories() {
  try {
    const raw = await fs.readFile(CATEGORIES_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return ['AI 툴', '생산성', '업무 자동화', '클라우드 · 호스팅', '보안 · 네트워크'];
  }
}

async function saveCategories(list) {
  const unique = [...new Set(list.map((c) => String(c || '').trim()).filter(Boolean))];
  await fs.writeFile(CATEGORIES_PATH, JSON.stringify(unique, null, 2) + '\n', 'utf8');
  return unique;
}

function kstToUtcCron({ days, hour, minute }) {
  const kstHour = Math.max(0, Math.min(23, Number(hour) || 0));
  const kstMin = Math.max(0, Math.min(59, Number(minute) || 0));
  const utcHour = (kstHour - 9 + 24) % 24;
  const shiftDay = kstHour < 9 ? -1 : 0;

  const cleanDays = Array.isArray(days) ? days.map(Number).filter((d) => d >= 0 && d <= 6) : [];
  if (cleanDays.length === 0 || cleanDays.length === 7) {
    return `${kstMin} ${utcHour} * * *`;
  }
  const utcDays = [...new Set(cleanDays.map((d) => (d + shiftDay + 7) % 7))].sort((a, b) => a - b);
  return `${kstMin} ${utcHour} * * ${utcDays.join(',')}`;
}

async function readScheduleConfig() {
  const defaults = { enabled: true, days: [1, 2, 3, 4, 5, 6, 0], hour: 9, minute: 0 };
  try {
    const raw = await fs.readFile(WORKFLOW_PATH, 'utf8');
    const metaMatch = raw.match(/#\s*kst-config:\s*(\{[^\n]+\})/);
    if (metaMatch) {
      return JSON.parse(metaMatch[1]);
    }
    const cronMatch = raw.match(/-\s*cron:\s*['"]([^'"]+)['"]/);
    if (!cronMatch) return { ...defaults, enabled: false };
    return defaults;
  } catch {
    return { ...defaults, enabled: false };
  }
}

async function saveScheduleConfig({ enabled, days, hour, minute }) {
  const cleanDays = Array.isArray(days) && days.length > 0 ? days.map(Number) : [1, 2, 3, 4, 5, 6, 0];
  const kstHour = Number.isFinite(Number(hour)) ? Number(hour) : 9;
  const kstMinute = Number.isFinite(Number(minute)) ? Number(minute) : 0;
  const config = { enabled: Boolean(enabled), days: cleanDays, hour: kstHour, minute: kstMinute };
  const cron = kstToUtcCron(config);

  const triggerBlock = config.enabled
    ? `on:\n  schedule:\n    # kst-config: ${JSON.stringify(config)}\n    - cron: '${cron}'\n  workflow_dispatch:`
    : `on:\n  # kst-config: ${JSON.stringify(config)}\n  workflow_dispatch:`;

  const yml = `name: Auto Generate Blog Post

${triggerBlock}

permissions:
  contents: write

jobs:
  generate-post:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Random natural delay (1-90 min on schedule)
        if: github.event_name == 'schedule'
        run: sleep \$(( (RANDOM % 90 + 1) * 60 ))

      - name: Generate new article with Gemini
        env:
          GEMINI_API_KEY: \${{ secrets.GEMINI_API_KEY }}
          GEMINI_MODEL: gemini-3.5-flash-lite
        run: node scripts/generate-post.mjs

      - name: Commit and push generated post
        run: |
          git config user.name "ToolNote Bot"
          git config user.email "bot@users.noreply.github.com"
          git add src/content/blog scripts/topics.json
          git diff --cached --quiet || (git commit -m "Auto: generate new blog post" && git push)
`;
  await fs.mkdir(path.dirname(WORKFLOW_PATH), { recursive: true });
  await fs.writeFile(WORKFLOW_PATH, yml, 'utf8');
  return config;
}

async function getPublishStatus() {
  try {
    await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT_DIR });
  } catch {
    return { gitInitialized: false, hasRemote: false, remoteUrl: '', pendingChanges: 0 };
  }

  let remoteUrl = '';
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT_DIR });
    remoteUrl = stdout.trim();
  } catch {
    remoteUrl = '';
  }

  let pendingChanges = 0;
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: ROOT_DIR });
    pendingChanges = stdout.trim() ? stdout.trim().split(/\r?\n/).length : 0;
  } catch {
    pendingChanges = 0;
  }

  return { gitInitialized: true, hasRemote: Boolean(remoteUrl), remoteUrl, pendingChanges };
}

async function publishToGit() {
  const status = await getPublishStatus();
  if (!status.gitInitialized) {
    throw new Error('Git 저장소가 초기화되지 않았습니다. 먼저 GitHub 저장소를 연결해 주세요.');
  }
  if (!status.hasRemote) {
    throw new Error('연결된 GitHub 저장소(origin)가 없습니다. 아래 연결 안내를 참고해 주세요.');
  }

  await execFileAsync('git', ['add', '-A'], { cwd: ROOT_DIR });
  if (status.pendingChanges > 0) {
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    await execFileAsync('git', ['commit', '-m', `Publish blog update (${stamp})`], { cwd: ROOT_DIR });
  }
  await execFileAsync('git', ['push'], { cwd: ROOT_DIR });
  return { ok: true, message: 'GitHub에 발행(Push) 완료! 연결된 호스팅에 자동 반영됩니다.' };
}

async function readAdsenseConfig() {
  let id = '';
  let enabled = false;
  try {
    const raw = await fs.readFile(ENV_PATH, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('PUBLIC_ADSENSE_ID=')) {
        id = t.slice('PUBLIC_ADSENSE_ID='.length).trim();
      } else if (t.startsWith('PUBLIC_ADSENSE_ENABLED=')) {
        enabled = t.slice('PUBLIC_ADSENSE_ENABLED='.length).trim() === 'true';
      }
    }
  } catch {
    // .env 없음
  }
  return { id, enabled };
}

async function saveAdsenseConfig({ id, enabled }) {
  let lines = [];
  try {
    const raw = await fs.readFile(ENV_PATH, 'utf8');
    lines = raw.split(/\r?\n/);
  } catch {
    lines = [];
  }

  const cleanId = String(id || '').trim();
  const cleanEnabled = Boolean(enabled && cleanId) ? 'true' : 'false';

  let foundId = false;
  let foundEnabled = false;
  const updated = lines.map((line) => {
    if (line.trim().startsWith('PUBLIC_ADSENSE_ID=')) {
      foundId = true;
      return `PUBLIC_ADSENSE_ID=${cleanId}`;
    }
    if (line.trim().startsWith('PUBLIC_ADSENSE_ENABLED=')) {
      foundEnabled = true;
      return `PUBLIC_ADSENSE_ENABLED=${cleanEnabled}`;
    }
    return line;
  });

  if (!foundId) updated.push(`PUBLIC_ADSENSE_ID=${cleanId}`);
  if (!foundEnabled) updated.push(`PUBLIC_ADSENSE_ENABLED=${cleanEnabled}`);

  await fs.writeFile(ENV_PATH, updated.join('\n').replace(/\n+$/, '\n'), 'utf8');
  return { id: cleanId, enabled: cleanEnabled === 'true' };
}

async function readSiteConfig() {
  const raw = await fs.readFile(CONSTS_PATH, 'utf8');
  const titleMatch = raw.match(/SITE_TITLE\s*=\s*(['"`])([\s\S]*?)\1/);
  const descMatch = raw.match(/SITE_DESCRIPTION\s*=\s*(['"`])([\s\S]*?)\1/);
  const authorMatch = raw.match(/SITE_AUTHOR\s*=\s*(['"`])([\s\S]*?)\1/);
  return {
    title: titleMatch ? titleMatch[2] : '툴노트 (ToolNote)',
    description: descMatch ? descMatch[2] : '',
    author: authorMatch ? authorMatch[2] : '툴노트 에디터',
  };
}

async function saveSiteConfig({ title, description, author }) {
  const content = `export const SITE_TITLE = ${JSON.stringify(String(title || '툴노트 (ToolNote)'))};
export const SITE_DESCRIPTION = ${JSON.stringify(String(description || ''))};
export const SITE_AUTHOR = ${JSON.stringify(String(author || '툴노트 에디터'))};
export const SITE_LOCALE = 'ko_KR';
export const ADSENSE_CLIENT_ID = import.meta.env.PUBLIC_ADSENSE_ID || '';
export const ADSENSE_ENABLED =
  import.meta.env.PUBLIC_ADSENSE_ENABLED === 'true' && Boolean(ADSENSE_CLIENT_ID);
`;
  await fs.writeFile(CONSTS_PATH, content, 'utf8');
  return { title, description, author };
}

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, extraYaml: '', body: raw };
  }

  const yamlText = match[1];
  const body = match[2].trimStart();
  const meta = {};
  const extraLines = [];

  const lines = yamlText.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^(faq|sources):\s*$/.test(line)) {
      extraLines.push(line);
      i++;
      while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === '')) {
        extraLines.push(lines[i]);
        i++;
      }
      continue;
    }

    const kv = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (kv) {
      const key = kv[1];
      let val = kv[2].trim();
      if (key === 'tags' && val.startsWith('[')) {
        try {
          meta.tags = JSON.parse(val);
        } catch {
          meta.tags = [];
        }
      } else if (key === 'draft') {
        meta.draft = val === 'true';
      } else {
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          try {
            val = JSON.parse(val);
          } catch {
            val = val.slice(1, -1);
          }
        }
        meta[key] = val;
      }
    }
    i++;
  }

  return { meta, extraYaml: extraLines.join('\n').trim(), body };
}

function serializeMarkdown({ title, description, pubDate, createdAt, category, tags, draft, extraYaml, body }) {
  const lines = [
    '---',
    `title: ${JSON.stringify(title || '제목 없음')}`,
    `description: ${JSON.stringify(description || '')}`,
    `pubDate: ${pubDate || new Date().toISOString().slice(0, 10)}`,
    `createdAt: ${JSON.stringify(createdAt || new Date().toISOString())}`,
    `category: ${JSON.stringify(category || 'AI 툴')}`,
    `tags: [${(tags || []).map((t) => JSON.stringify(t)).join(', ')}]`,
    `draft: ${draft ? 'true' : 'false'}`,
  ];

  if (extraYaml) {
    lines.push(extraYaml);
  }

  lines.push('---', '', (body || '').trim(), '');
  return lines.join('\n');
}

function extractSourcesFromYaml(extraYaml) {
  const sources = [];
  if (!extraYaml) return sources;
  const lines = extraYaml.split(/\r?\n/);
  let inSources = false;
  let cur = null;
  for (const line of lines) {
    if (/^sources:\s*$/.test(line)) { inSources = true; continue; }
    if (/^[a-zA-Z0-9_]+:\s*$/.test(line)) { inSources = false; continue; }
    if (!inSources) continue;
    const tMatch = line.match(/^\s*-\s*title:\s*(.+)$/);
    if (tMatch) {
      let t = tMatch[1].trim();
      try { t = JSON.parse(t); } catch {}
      cur = { title: t, url: '' };
      sources.push(cur);
      continue;
    }
    const uMatch = line.match(/^\s*url:\s*(.+)$/);
    if (uMatch && cur) {
      let u = uMatch[1].trim();
      try { u = JSON.parse(u); } catch {}
      cur.url = u;
    }
  }
  return sources.filter((s) => s.url);
}

async function listPosts() {
  await fs.mkdir(BLOG_DIR, { recursive: true });
  const files = (await fs.readdir(BLOG_DIR)).filter((f) => f.endsWith('.md') || f.endsWith('.mdx'));
  const posts = [];

  for (const file of files) {
    const raw = await fs.readFile(path.join(BLOG_DIR, file), 'utf8');
    const { meta, extraYaml, body } = parseFrontmatter(raw);
    posts.push({
      file,
      slug: file.replace(/\.(md|mdx)$/, ''),
      title: meta.title || file,
      description: meta.description || '',
      pubDate: meta.pubDate || '',
      category: meta.category || 'AI 툴',
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      draft: Boolean(meta.draft),
      extraYaml,
      sources: extractSourcesFromYaml(extraYaml),
      body,
    });
  }

  return posts.sort((a, b) => String(b.pubDate).localeCompare(String(a.pubDate)));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 5 * 1024 * 1024) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const ADMIN_HTML = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>툴노트 (ToolNote) 관리자</title>
  <link rel="stylesheet" as="style" crossorigin href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css" />
  <style>
    :root {
      --bg: #f7f7f5; --surface: #ffffff; --ink: #111113; --muted: #71717a;
      --line: #e4e4e7; --accent: #0055ff; --danger: #dc2626; --ok: #16a34a;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: 'Pretendard Variable', Pretendard, -apple-system, sans-serif;
      background: var(--bg); color: var(--ink); line-height: 1.6;
    }
    header {
      background: var(--surface); border-bottom: 1px solid var(--line);
      padding: 0 1.5rem; height: 60px; display: flex; align-items: center; justify-content: space-between;
      position: sticky; top: 0; z-index: 20;
    }
    .brand { font-weight: 800; font-size: 1rem; letter-spacing: -0.03em; }
    .brand span { color: var(--muted); font-weight: 500; font-size: 0.85rem; margin-left: 0.4rem; }
    .layout {
      display: grid; grid-template-columns: 220px minmax(0, 1fr); min-height: calc(100vh - 60px);
    }
    .sidebar {
      background: var(--surface); border-right: 1px solid var(--line); padding: 1.25rem 0.9rem;
      display: flex; flex-direction: column; gap: 0.35rem;
    }
    .nav-label {
      font-size: 0.72rem; font-weight: 700; color: #a1a1aa; text-transform: uppercase;
      letter-spacing: 0.06em; padding: 0.5rem 0.75rem 0.25rem;
    }
    .nav-btn {
      width: 100%; height: 40px; text-align: left; appearance: none; border: none; background: transparent;
      color: #3f3f46; font-family: inherit; font-size: 0.9rem; font-weight: 600;
      padding: 0 0.85rem; border-radius: 8px; cursor: pointer;
      display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; white-space: nowrap;
    }
    .nav-btn:hover { background: #f4f4f2; color: var(--ink); }
    .nav-btn.active { background: var(--ink); color: #ffffff; }
    .nav-pill {
      font-size: 0.74rem; padding: 0.1rem 0.45rem; border-radius: 999px;
      background: rgba(113, 113, 122, 0.14); color: inherit;
    }
    .sub-nav {
      display: none; flex-direction: column; gap: 0.2rem; padding: 0.2rem 0 0.4rem 0.75rem;
      border-left: 1px solid var(--line); margin-left: 0.85rem;
    }
    .sub-nav.open { display: flex; }
    .sub-nav-btn {
      width: 100%; height: 32px; text-align: left; appearance: none; border: none; background: transparent;
      color: #52525b; font-family: inherit; font-size: 0.83rem; font-weight: 500;
      padding: 0 0.65rem; border-radius: 6px; cursor: pointer;
      display: flex; align-items: center; justify-content: space-between; gap: 0.4rem; white-space: nowrap;
    }
    .sub-nav-btn:hover { background: #f4f4f2; color: var(--ink); }
    .sub-nav-btn.active { background: #eff6ff; color: var(--accent); font-weight: 700; }
    .search-bar { display: flex; align-items: center; gap: 0.65rem; margin-bottom: 1rem; }
    .search-input { max-width: 360px; }
    .main { padding: 2rem 2.5rem; max-width: 1080px; }
    .panel { display: none; }
    .panel.active { display: block; }
    .page-head {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 1rem; margin-bottom: 1.5rem;
    }
    .page-title { margin: 0; font-size: 1.4rem; font-weight: 800; letter-spacing: -0.025em; }
    .btn {
      appearance: none; border: 1px solid var(--line); background: var(--surface); color: var(--ink);
      font-family: inherit; font-size: 0.86rem; font-weight: 600; padding: 0.5rem 0.95rem;
      border-radius: 8px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 0.35rem;
    }
    .btn:hover { border-color: #a1a1aa; }
    .btn-primary { background: var(--ink); border-color: var(--ink); color: #fff; }
    .btn-primary:hover { background: #27272a; }
    .btn-accent { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn-accent:hover { background: #0044cc; }
    .btn-danger { color: var(--danger); border-color: #fecaca; }
    .btn-danger:hover { background: #fef2f2; }
    .stats-grid {
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 1rem; margin-bottom: 1.75rem;
    }
    .stat-card {
      background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 1.15rem 1.25rem;
    }
    .stat-label { font-size: 0.8rem; color: var(--muted); font-weight: 600; }
    .stat-val { font-size: 1.55rem; font-weight: 800; margin-top: 0.25rem; letter-spacing: -0.02em; }
    .card {
      background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 1.5rem;
      margin-bottom: 1.25rem;
    }
    .table-list { width: 100%; border-collapse: collapse; }
    .table-list th, .table-list td {
      text-align: left; padding: 0.85rem 0.75rem; border-bottom: 1px solid var(--line); font-size: 0.9rem;
    }
    .table-list th { font-size: 0.78rem; color: var(--muted); font-weight: 700; }
    .table-list tr:last-child td { border-bottom: none; }
    .badge {
      display: inline-block; font-size: 0.74rem; font-weight: 700; padding: 0.15rem 0.55rem; border-radius: 999px;
    }
    .badge-pub { background: #dcfce7; color: #15803d; }
    .badge-draft { background: #fef3c7; color: #b45309; }
    .field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin-bottom: 1rem; align-items: start; }
    .field { display: flex; flex-direction: column; gap: 0.35rem; margin-bottom: 1rem; }
    label { font-size: 0.82rem; font-weight: 700; color: #3f3f46; }
    input[type="text"], input[type="date"], select, textarea {
      width: 100%; border: 1px solid var(--line); background: var(--surface); color: var(--ink);
      font-family: inherit; font-size: 0.94rem; padding: 0.6rem 0.75rem; border-radius: 8px;
    }
    /* 실시간 미리보기 에디터 분할 */
    .editor-split {
      display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; align-items: stretch;
    }
    .editor-split.edit-only { grid-template-columns: 1fr; }
    .editor-split.edit-only .preview-pane { display: none; }
    textarea.body-editor {
      min-height: 460px; font-family: 'Pretendard Variable', monospace; line-height: 1.7; resize: vertical;
    }
    .preview-pane {
      border: 1px solid var(--line); background: #fafaf9; border-radius: 8px; padding: 1.15rem 1.35rem;
      min-height: 460px; max-height: 640px; overflow-y: auto; font-size: 0.94rem; line-height: 1.75; color: #3f3f46;
    }
    .preview-pane h2 { font-size: 1.25rem; color: var(--ink); margin: 1.25rem 0 0.5rem; }
    .preview-pane h3 { font-size: 1.06rem; color: var(--ink); margin: 1rem 0 0.4rem; }
    .preview-pane table { width: 100%; border-collapse: collapse; margin: 1rem 0; font-size: 0.85rem; }
    .preview-pane th, .preview-pane td { border-bottom: 1px solid var(--line); padding: 0.5rem; text-align: left; }
    .preview-pane th { border-top: 1.5px solid var(--ink); font-weight: 700; color: var(--ink); }
    .preview-pane blockquote { margin: 0.85rem 0; padding-left: 0.9rem; border-left: 2px solid var(--ink); }
    .day-pills { display: flex; flex-wrap: wrap; gap: 0.45rem; }
    .day-pill {
      display: inline-flex; align-items: center; justify-content: center;
      width: 40px; height: 36px; border: 1px solid var(--line); border-radius: 8px;
      font-size: 0.86rem; font-weight: 600; cursor: pointer; user-select: none;
      background: var(--surface); color: var(--ink);
    }
    .day-pill.selected { background: var(--ink); border-color: var(--ink); color: #fff; }
    .toast {
      position: fixed; bottom: 1.5rem; right: 1.5rem; background: var(--ink); color: #fff;
      padding: 0.75rem 1.15rem; border-radius: 10px; font-size: 0.88rem; font-weight: 600;
      display: none; z-index: 50; box-shadow: 0 10px 25px rgba(0,0,0,0.15);
    }
    .toast.show { display: block; }
    @media (max-width: 860px) {
      .editor-split { grid-template-columns: 1fr; }
    }
    @media (max-width: 680px) {
      .layout { grid-template-columns: 1fr; }
      .sidebar {
        flex-direction: row; flex-wrap: wrap; align-items: center;
        border-right: none; border-bottom: 1px solid var(--line); padding: 0.75rem 1rem;
      }
      .nav-label, .sub-nav { display: none !important; }
      .nav-btn { width: auto; height: 36px; padding: 0 0.8rem; font-size: 0.85rem; }
      .stats-grid { grid-template-columns: repeat(2, 1fr); }
      .field-grid { grid-template-columns: 1fr; }
      .main { padding: 1.25rem; }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">TOOLNOTE. <span>관리자 센터</span></div>
    <div style="display:flex;gap:0.65rem;">
      <button type="button" class="btn btn-accent" id="quick-ai-btn">AI 글 생성</button>
      <a href="http://localhost:4321/" target="_blank" class="btn">블로그 보기 ↗</a>
    </div>
  </header>

  <div class="layout">
    <aside class="sidebar">
      <div class="nav-label">메뉴</div>
      <button type="button" class="nav-btn active" data-tab="dashboard">대시보드</button>
      <button type="button" class="nav-btn" data-tab="posts" id="nav-posts-btn">
        <span>글 관리</span>
        <span class="nav-pill" id="nav-post-count">0</span>
      </button>
      <div class="sub-nav" id="sidebar-cat-list"></div>
      <button type="button" class="nav-btn" data-tab="ai">AI 자동 작성</button>
      <button type="button" class="nav-btn" data-tab="categories">카테고리 관리</button>
      <div class="nav-label">운영 · 설정</div>
      <button type="button" class="nav-btn" data-tab="deploy">배포 · 자동 예약</button>
      <button type="button" class="nav-btn" data-tab="ads">
        <span>광고 (AdSense)</span>
        <span class="nav-pill" id="nav-ads-badge">숨김</span>
      </button>
      <button type="button" class="nav-btn" data-tab="settings">블로그 설정</button>
    </aside>

    <main class="main">
      <!-- 1. 대시보드 -->
      <section class="panel active" id="panel-dashboard">
        <div class="page-head">
          <h1 class="page-title">대시보드</h1>
          <div style="display:flex;gap:0.5rem;">
            <button type="button" class="btn btn-primary" id="dash-new-post">+ 직접 새 글 쓰기</button>
            <button type="button" class="btn btn-accent" id="dash-go-ai">AI로 글 쓰기</button>
          </div>
        </div>
        <div class="stats-grid">
          <div class="stat-card"><div class="stat-label">전체 글</div><div class="stat-val" id="stat-total">0</div></div>
          <div class="stat-card"><div class="stat-label">발행됨</div><div class="stat-val" id="stat-pub">0</div></div>
          <div class="stat-card"><div class="stat-label">임시저장</div><div class="stat-val" id="stat-draft">0</div></div>
          <div class="stat-card"><div class="stat-label">광고 상태</div><div class="stat-val" id="stat-ads" style="font-size:1.15rem;margin-top:0.5rem;">숨김</div></div>
        </div>
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;">
            <strong>최근 글</strong>
            <button type="button" class="btn" onclick="switchTab('posts')">전체 글 관리 →</button>
          </div>
          <table class="table-list">
            <thead><tr><th>제목</th><th>카테고리</th><th>발행일</th><th>상태</th><th></th></tr></thead>
            <tbody id="dash-recent-tbody"></tbody>
          </table>
        </div>
      </section>

      <!-- 2. 글 관리 (목록) -->
      <section class="panel" id="panel-posts">
        <div class="page-head">
          <h1 class="page-title" id="posts-page-title">글 관리</h1>
          <button type="button" class="btn btn-primary" id="posts-new-btn">+ 직접 새 글 쓰기</button>
        </div>
        <div class="search-bar">
          <input type="text" id="posts-search" class="search-input" placeholder="글 제목 또는 내용으로 검색..." />
          <span style="font-size:0.84rem;color:var(--muted);" id="posts-filter-count"></span>
        </div>
        <div class="card" style="padding:0.5rem 1.25rem;">
          <table class="table-list">
            <thead><tr><th>제목</th><th>카테고리</th><th>발행일</th><th>상태</th><th style="text-align:right;">작업</th></tr></thead>
            <tbody id="posts-tbody"></tbody>
          </table>
        </div>
      </section>

      <!-- 2-1. 글 수정 에디터 (+ 실시간 미리보기) -->
      <section class="panel" id="panel-editor">
        <div class="page-head">
          <div style="display:flex;align-items:center;gap:0.75rem;">
            <button type="button" class="btn" onclick="switchTab('posts')">← 목록으로</button>
            <h1 class="page-title" style="font-size:1.2rem;">글 수정</h1>
          </div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            <button type="button" class="btn" id="copy-naver-btn">네이버용 서식 복사</button>
            <button type="button" class="btn" id="toggle-preview-btn">미리보기 켜기/끄기</button>
            <button type="button" class="btn btn-danger" id="delete-btn">삭제</button>
            <button type="button" class="btn btn-primary" id="save-btn">저장하기 (Ctrl+S)</button>
          </div>
        </div>
        <div class="card">
          <div class="field"><label for="f-title">제목</label><input type="text" id="f-title" /></div>
          <div class="field"><label for="f-desc">요약 설명 (검색엔진 표시용)</label><input type="text" id="f-desc" /></div>
          <div class="field-grid">
            <div class="field"><label for="f-category">카테고리</label><select id="f-category"></select></div>
            <div class="field"><label for="f-date">발행일</label><input type="date" id="f-date" /></div>
          </div>
          <div class="field-grid">
            <div class="field"><label for="f-tags">태그 (쉼표로 구분)</label><input type="text" id="f-tags" /></div>
            <div class="field" style="justify-content:center;">
              <label style="display:flex;align-items:center;gap:0.5rem;cursor:pointer;margin-top:1rem;">
                <input type="checkbox" id="f-draft" /> 임시저장 (블로그에 숨기기)
              </label>
            </div>
          </div>
          <div class="field" style="margin-bottom:0;">
            <div id="capture-sources-box" style="display:none;background:#f4f4f2;border:1px solid var(--line);border-radius:8px;padding:0.85rem 1rem;margin-bottom:0.85rem;">
              <div style="font-size:0.82rem;font-weight:700;margin-bottom:0.45rem;">캡처 추천 공식 페이지 (열어서 Win+Shift+S 캡처 후 아래 본문에 Ctrl+V 하세요)</div>
              <div id="capture-sources-links" style="display:flex;flex-wrap:wrap;gap:0.45rem;"></div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.35rem;gap:0.5rem;flex-wrap:wrap;">
              <label for="f-body" style="margin:0;">본문 (Markdown) — 캡처 후 Ctrl+V로 이미지 바로 삽입</label>
              <div style="display:flex;gap:0.5rem;align-items:center;">
                <input type="file" id="img-upload-input" accept="image/*" style="display:none;" />
                <button type="button" class="btn" id="img-upload-btn" style="padding:0.3rem 0.65rem;font-size:0.8rem;">+ 이미지 파일 올리기</button>
              </div>
            </div>
            <div class="editor-split" id="editor-split">
              <textarea id="f-body" class="body-editor"></textarea>
              <div class="preview-pane" id="f-preview"></div>
            </div>
          </div>
        </div>
      </section>

      <!-- 3. AI 자동 작성 -->
      <section class="panel" id="panel-ai">
        <div class="page-head"><h1 class="page-title">AI 자동 작성</h1></div>
        <div class="card">
          <div class="field-grid">
            <div class="field">
              <label for="ai-topic">작성할 주제</label>
              <input type="text" id="ai-topic" placeholder="비워두면 대기 목록에서 자동 선택" />
            </div>
            <div class="field">
              <label for="ai-category">카테고리</label>
              <select id="ai-category"></select>
            </div>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <label style="display:flex;align-items:center;gap:0.45rem;font-weight:500;cursor:pointer;">
              <input type="checkbox" id="ai-draft" /> 임시저장(비공개) 상태로 생성
            </label>
            <button type="button" class="btn btn-accent" id="run-ai-btn">AI로 새 글 생성하기</button>
          </div>
        </div>
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.85rem;gap:0.5rem;flex-wrap:wrap;">
            <strong>대기 중인 주제 목록 (topics.json)</strong>
            <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
              <button type="button" class="btn btn-danger" id="clear-pending-topics-btn">대기 중 비우기</button>
              <button type="button" class="btn btn-accent" id="suggest-topics-btn">AI로 주제 5개 자동 채우기</button>
            </div>
          </div>
          <div style="display:flex;gap:0.5rem;margin-bottom:1rem;">
            <input type="text" id="new-topic-input" placeholder="새로 예약할 주제를 입력하세요..." />
            <select id="new-topic-cat" style="max-width:170px;"></select>
            <button type="button" class="btn btn-primary" id="add-topic-btn" style="white-space:nowrap;">목록에 추가</button>
          </div>
          <table class="table-list">
            <thead><tr><th>주제</th><th>카테고리</th><th>상태</th><th style="text-align:right;">삭제</th></tr></thead>
            <tbody id="topics-tbody"></tbody>
          </table>
        </div>
      </section>

      <!-- 4. 카테고리 관리 -->
      <section class="panel" id="panel-categories">
        <div class="page-head"><h1 class="page-title">카테고리 관리</h1></div>
        <div class="card">
          <p style="margin-top:0;color:var(--muted);font-size:0.9rem;">
            여기에 등록된 카테고리가 글 수정 및 AI 자동 작성 드롭다운 목록에 나타납니다.
          </p>
          <div style="display:flex;gap:0.5rem;margin-bottom:1.25rem;max-width:440px;">
            <input type="text" id="new-cat-name" placeholder="새 카테고리 이름 (예: 디자인 툴)" />
            <button type="button" class="btn btn-primary" id="add-cat-btn" style="white-space:nowrap;">추가</button>
          </div>
          <table class="table-list">
            <thead><tr><th>카테고리 이름</th><th style="text-align:right;">삭제</th></tr></thead>
            <tbody id="cat-manage-tbody"></tbody>
          </table>
        </div>
      </section>

      <!-- 5. 배포 · 자동 예약 -->
      <section class="panel" id="panel-deploy">
        <div class="page-head"><h1 class="page-title">배포 · 자동 예약</h1></div>
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:1rem;">
            <div>
              <strong style="font-size:1.05rem;">인터넷에 발행하기 (GitHub Push)</strong>
              <p id="deploy-status-text" style="margin:0.35rem 0 0;color:var(--muted);font-size:0.9rem;">상태 확인 중...</p>
            </div>
            <button type="button" class="btn btn-accent" id="publish-btn">지금 인터넷에 발행하기</button>
          </div>
        </div>
        <div class="card">
          <strong style="font-size:1.05rem;">자동 예약 작성 스케줄 (GitHub Actions)</strong>
          <p style="margin:0.35rem 0 1rem;color:var(--muted);font-size:0.9rem;">
            GitHub에 연결한 뒤 Repository Settings → Secrets에 <code>GEMINI_API_KEY</code>를 등록하면 아래 설정한 요일과 시간에 자동으로 새 글을 작성해 발행합니다.
          </p>
          <div class="field">
            <label style="display:flex;align-items:center;gap:0.5rem;cursor:pointer;">
              <input type="checkbox" id="schedule-enabled" checked /> 자동 예약 작성 활성화
            </label>
          </div>
          <div id="schedule-controls">
            <div class="field">
              <label>실행 요일 (복수 선택 가능)</label>
              <div class="day-pills" id="day-pills">
                <button type="button" class="day-pill" data-day="1">월</button>
                <button type="button" class="day-pill" data-day="2">화</button>
                <button type="button" class="day-pill" data-day="3">수</button>
                <button type="button" class="day-pill" data-day="4">목</button>
                <button type="button" class="day-pill" data-day="5">금</button>
                <button type="button" class="day-pill" data-day="6">토</button>
                <button type="button" class="day-pill" data-day="0">일</button>
              </div>
            </div>
            <div class="field-grid" style="max-width:340px;">
              <div class="field" style="margin-bottom:0;">
                <label for="schedule-hour">실행 시간 (한국시간)</label>
                <select id="schedule-hour"></select>
              </div>
              <div class="field" style="margin-bottom:0;">
                <label for="schedule-minute">분</label>
                <select id="schedule-minute">
                  <option value="0">00분</option>
                  <option value="30">30분</option>
                </select>
              </div>
            </div>
          </div>
          <p id="schedule-summary" style="margin:1rem 0;font-size:0.88rem;font-weight:600;color:var(--accent);"></p>
          <button type="button" class="btn btn-primary" id="save-schedule-btn">예약 설정 저장</button>
        </div>
      </section>

      <!-- 6. 광고 (AdSense) 설정 -->
      <section class="panel" id="panel-ads">
        <div class="page-head"><h1 class="page-title">광고 (Google AdSense) 설정</h1></div>
        <div class="card">
          <p style="margin-top:0;color:var(--muted);font-size:0.92rem;">
            아직 애드센스 승인을 받기 전이라면 광고를 <strong>숨김</strong> 상태로 두세요. 승인 후 발급받은 ID를 입력하고 체크하시면 블로그에 광고가 자동으로 표시됩니다.
          </p>
          <div class="field">
            <label for="ads-id">애드센스 퍼블리셔 ID (예: ca-pub-1234567890123456)</label>
            <input type="text" id="ads-id" placeholder="ca-pub-..." />
          </div>
          <div class="field">
            <label style="display:flex;align-items:center;gap:0.5rem;cursor:pointer;">
              <input type="checkbox" id="ads-enabled" /> 블로그에 광고 표시하기 (체크 해제 시 완전 숨김)
            </label>
          </div>
          <button type="button" class="btn btn-primary" id="save-ads-btn">광고 설정 저장</button>
        </div>
      </section>

      <!-- 7. 블로그 설정 -->
      <section class="panel" id="panel-settings">
        <div class="page-head"><h1 class="page-title">블로그 기본 설정</h1></div>
        <div class="card">
          <div class="field"><label for="site-title">블로그 이름</label><input type="text" id="site-title" /></div>
          <div class="field"><label for="site-desc">블로그 한 줄 소개</label><input type="text" id="site-desc" /></div>
          <div class="field"><label for="site-author">작성자 이름</label><input type="text" id="site-author" /></div>
          <button type="button" class="btn btn-primary" id="save-site-btn">설정 저장</button>
        </div>
      </section>
    </main>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    let posts = [];
    let categories = [];
    let currentFile = null;
    let selectedCategory = '전체';
    let searchQuery = '';
    const el = (id) => document.getElementById(id);

    function toast(msg, isErr = false) {
      const t = el('toast');
      t.textContent = msg;
      t.style.background = isErr ? '#dc2626' : '#111113';
      t.classList.add('show');
      setTimeout(() => t.classList.remove('show'), 3200);
    }

    function escapeHtml(str) {
      return String(str || '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    /** Lightweight Markdown renderer for live preview. */
    function renderMarkdownPreview(md) {
      const lines = String(md || '').split(/\\r?\\n/);
      let html = '';
      let inUl = false;
      let inTable = false;
      let tableHeadDone = false;

      const inlineFmt = (s) => escapeHtml(s)
        .replace(/!\\[([^\\]]*)\\]\\(([^)]+)\\)/g, '<img src="$2" alt="$1" style="max-width:100%;border-radius:8px;margin:0.75rem 0;border:1px solid #e4e4e7;" />')
        .replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>')
        .replace(/\`([^\`]+)\`/g, '<code>$1</code>')
        .replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, '<a href="$2" target="_blank">$1</a>');

      const closeLists = () => {
        if (inUl) { html += '</ul>'; inUl = false; }
        if (inTable) { html += '</tbody></table>'; inTable = false; tableHeadDone = false; }
      };

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) { closeLists(); continue; }

        if (line.startsWith('|') && line.endsWith('|')) {
          if (inUl) { html += '</ul>'; inUl = false; }
          const cells = line.slice(1, -1).split('|').map((c) => c.trim());
          if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
          if (!inTable) {
            html += '<table><thead><tr>' + cells.map((c) => '<th>' + inlineFmt(c) + '</th>').join('') + '</tr></thead><tbody>';
            inTable = true;
            tableHeadDone = true;
          } else {
            html += '<tr>' + cells.map((c) => '<td>' + inlineFmt(c) + '</td>').join('') + '</tr>';
          }
          continue;
        }
        if (inTable) { html += '</tbody></table>'; inTable = false; tableHeadDone = false; }

        if (line.startsWith('### ')) { closeLists(); html += '<h3>' + inlineFmt(line.slice(4)) + '</h3>'; continue; }
        if (line.startsWith('## ')) { closeLists(); html += '<h2>' + inlineFmt(line.slice(3)) + '</h2>'; continue; }
        if (line.startsWith('> ')) { closeLists(); html += '<blockquote>' + inlineFmt(line.slice(2)) + '</blockquote>'; continue; }
        if (/^[-*]\\s+/.test(line) || /^\\d+\\.\\s+/.test(line)) {
          if (!inUl) { html += '<ul>'; inUl = true; }
          html += '<li>' + inlineFmt(line.replace(/^([-*]|\\d+\\.)\\s+/, '')) + '</li>';
          continue;
        }
        closeLists();
        html += '<p>' + inlineFmt(line) + '</p>';
      }
      closeLists();
      return html;
    }

    function updatePreview() {
      el('f-preview').innerHTML = renderMarkdownPreview(el('f-body').value);
    }

    function switchTab(tab) {
      document.querySelectorAll('.nav-btn').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-tab') === tab || (tab === 'editor' && b.getAttribute('data-tab') === 'posts'));
      });
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      const target = el('panel-' + tab);
      if (target) target.classList.add('active');
      if (tab === 'posts' || tab === 'editor') {
        el('sidebar-cat-list').classList.add('open');
      }
      if (tab === 'deploy') loadDeployStatus();
    }

    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-tab');
        if (tab === 'posts') {
          if (el('panel-posts').classList.contains('active')) {
            el('sidebar-cat-list').classList.toggle('open');
            return;
          }
          selectedCategory = '전체';
          renderSidebarCategories();
          renderPostsTable();
        }
        switchTab(tab);
      });
    });

    function renderSidebarCategories() {
      const counts = new Map();
      for (const p of posts) {
        const c = p.category || '기타';
        counts.set(c, (counts.get(c) || 0) + 1);
      }
      const list = [['전체', posts.length], ...counts.entries()];
      el('sidebar-cat-list').innerHTML = list.map(([cat, cnt]) =>
        '<button type="button" class="sub-nav-btn ' + (selectedCategory === cat ? 'active' : '') + '" data-cat="' + escapeHtml(cat) + '">' +
          '<span>' + escapeHtml(cat) + '</span>' +
          '<span style="font-size:0.74rem;opacity:0.75;">' + cnt + '</span>' +
        '</button>'
      ).join('');

      el('sidebar-cat-list').querySelectorAll('.sub-nav-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          selectedCategory = btn.getAttribute('data-cat');
          renderSidebarCategories();
          renderPostsTable();
          switchTab('posts');
        });
      });
    }

    function renderPostsTable() {
      const q = searchQuery.trim().toLowerCase();
      const filtered = posts.filter((p) => {
        const matchCat = selectedCategory === '전체' || p.category === selectedCategory;
        if (!matchCat) return false;
        if (!q) return true;
        return (
          (p.title || '').toLowerCase().includes(q) ||
          (p.description || '').toLowerCase().includes(q) ||
          (p.body || '').toLowerCase().includes(q)
        );
      });

      el('posts-page-title').textContent = selectedCategory === '전체' ? '글 관리' : '글 관리 · ' + selectedCategory;
      el('posts-filter-count').textContent = filtered.length + '개의 글';

      if (filtered.length === 0) {
        el('posts-tbody').innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:2rem;">검색 결과가 없습니다.</td></tr>';
        return;
      }

      el('posts-tbody').innerHTML = filtered.map((p) =>
        '<tr>' +
          '<td><strong>' + escapeHtml(p.title) + '</strong></td>' +
          '<td>' + escapeHtml(p.category) + '</td>' +
          '<td>' + escapeHtml(p.pubDate) + '</td>' +
          '<td><span class="badge ' + (p.draft ? 'badge-draft' : 'badge-pub') + '">' + (p.draft ? '임시저장' : '발행됨') + '</span></td>' +
          '<td style="text-align:right;white-space:nowrap;">' +
            '<button class="btn" onclick="openEditor(\\'' + escapeHtml(p.file) + '\\')">수정</button> ' +
            '<button class="btn btn-danger" onclick="deletePost(\\'' + escapeHtml(p.file) + '\\')">삭제</button>' +
          '</td>' +
        '</tr>'
      ).join('');
    }

    async function loadCategories() {
      const res = await fetch('/api/categories');
      categories = await res.json();
      const optsHtml = categories.map((c) => '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '</option>').join('');
      el('f-category').innerHTML = optsHtml;
      el('ai-category').innerHTML = optsHtml;
      el('new-topic-cat').innerHTML = optsHtml;
      el('cat-manage-tbody').innerHTML = categories.map((c) =>
        '<tr><td><strong>' + escapeHtml(c) + '</strong></td>' +
        '<td style="text-align:right;"><button class="btn btn-danger" onclick="deleteCategory(\\'' + escapeHtml(c) + '\\')">삭제</button></td></tr>'
      ).join('');
    }

    el('add-cat-btn').onclick = async () => {
      const name = el('new-cat-name').value.trim();
      if (!name) return;
      const res = await fetch('/api/categories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (res.ok) {
        el('new-cat-name').value = '';
        await loadCategories();
        toast('카테고리가 추가되었습니다.');
      }
    };

    window.deleteCategory = async (name) => {
      if (!confirm('"' + name + '" 카테고리를 목록에서 삭제할까요?')) return;
      const res = await fetch('/api/categories?name=' + encodeURIComponent(name), { method: 'DELETE' });
      if (res.ok) {
        await loadCategories();
        toast('카테고리가 삭제되었습니다.');
      }
    };

    async function loadPosts() {
      const res = await fetch('/api/posts');
      posts = await res.json();
      el('nav-post-count').textContent = posts.length;
      el('stat-total').textContent = posts.length;
      el('stat-pub').textContent = posts.filter((p) => !p.draft).length;
      el('stat-draft').textContent = posts.filter((p) => p.draft).length;

      el('dash-recent-tbody').innerHTML = posts.slice(0, 4).map((p) =>
        '<tr>' +
          '<td><strong>' + escapeHtml(p.title) + '</strong></td>' +
          '<td>' + escapeHtml(p.category) + '</td>' +
          '<td>' + escapeHtml(p.pubDate) + '</td>' +
          '<td><span class="badge ' + (p.draft ? 'badge-draft' : 'badge-pub') + '">' + (p.draft ? '임시저장' : '발행됨') + '</span></td>' +
          '<td style="text-align:right;"><button class="btn" onclick="openEditor(\\'' + escapeHtml(p.file) + '\\')">수정</button></td>' +
        '</tr>'
      ).join('');

      renderSidebarCategories();
      renderPostsTable();
    }

    el('posts-search').addEventListener('input', (e) => {
      searchQuery = e.target.value;
      renderPostsTable();
    });

    window.openEditor = (file) => {
      const p = posts.find((x) => x.file === file);
      if (!p) return;
      currentFile = p.file;
      el('f-title').value = p.title;
      el('f-desc').value = p.description;
      const catSelect = el('f-category');
      if (p.category && !Array.from(catSelect.options).some((o) => o.value === p.category)) {
        const opt = document.createElement('option');
        opt.value = p.category;
        opt.textContent = p.category;
        catSelect.appendChild(opt);
      }
      catSelect.value = p.category;
      el('f-date').value = p.pubDate;
      el('f-tags').value = (p.tags || []).join(', ');
      el('f-draft').checked = p.draft;
      el('f-body').value = p.body;
      const srcBox = el('capture-sources-box');
      const srcLinks = el('capture-sources-links');
      if (Array.isArray(p.sources) && p.sources.length > 0) {
        srcBox.style.display = 'block';
        srcLinks.innerHTML = p.sources.map((s) =>
          '<div style="display:inline-flex;align-items:center;gap:0.25rem;background:#fff;border:1px solid var(--line);border-radius:7px;padding:0.2rem 0.35rem;">' +
            '<a href="' + escapeHtml(s.url) + '" target="_blank" rel="noopener noreferrer" style="font-size:0.8rem;font-weight:600;color:var(--ink);padding:0.15rem 0.35rem;">' + escapeHtml(s.title) + ' ↗</a>' +
            '<button type="button" class="btn btn-accent" style="padding:0.2rem 0.5rem;font-size:0.75rem;" onclick="fetchOgImage(\\'' + escapeHtml(s.url) + '\\', \\'' + escapeHtml(s.title) + '\\', this)">+ 이미지 가져오기</button>' +
          '</div>'
        ).join('');
      } else {
        srcBox.style.display = 'none';
        srcLinks.innerHTML = '';
      }
      updatePreview();
      switchTab('editor');
    };

    window.fetchOgImage = async (pageUrl, hintTitle, btn) => {
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = '가져오는 중...';
      try {
        const res = await fetch('/api/fetch-og-image', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: pageUrl }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '가져오기 실패');
        insertImageSmartly(el('f-body'), '![' + (hintTitle || '공식 참고 이미지') + '](' + data.url + ')', hintTitle);
        toast('해당 서비스 설명 위치에 이미지를 넣었습니다!');
      } catch (e) {
        toast(e.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    };

    function insertImageSmartly(textarea, imgMd, hintTitle = '') {
      const lines = textarea.value.split(/\\r?\\n/);
      const keywords = String(hintTitle || '')
        .replace(/\\([^)]*\\)/g, ' ')
        .split(/[\\s,·/]+/)
        .map((w) => w.trim().toLowerCase())
        .filter((w) => w.length >= 2 && !['공식', '홈페이지', '요금제', '가이드', '소개', '가격', '안내'].includes(w));

      if (keywords.length > 0) {
        for (let i = 0; i < lines.length; i++) {
          const t = lines[i].trim();
          if (t.startsWith('### ') || t.startsWith('## ')) {
            const lower = t.toLowerCase();
            if (keywords.some((kw) => lower.includes(kw))) {
              lines.splice(i + 1, 0, '', imgMd.trim(), '');
              textarea.value = lines.join('\\n').replace(/\\n{3,}/g, '\\n\\n');
              updatePreview();
              return;
            }
          }
        }
      }

      const existingImgs = (textarea.value.match(/!\\[[^\\]]*\\]\\([^)]+\\)/g) || []).length;

      if (existingImgs === 0) {
        let lastTableLine = -1;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) {
            lastTableLine = i;
          } else if (lastTableLine !== -1) {
            break;
          }
        }
        if (lastTableLine !== -1) {
          lines.splice(lastTableLine + 1, 0, '', imgMd.trim(), '');
          textarea.value = lines.join('\\n').replace(/\\n{3,}/g, '\\n\\n');
          updatePreview();
          return;
        }
      }

      let h2Count = 0;
      const targetH2 = existingImgs + 1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().startsWith('## ')) {
          h2Count++;
          if (h2Count >= targetH2) {
            let insertAt = i + 1;
            while (insertAt < lines.length && lines[insertAt].trim() === '') insertAt++;
            while (insertAt < lines.length && lines[insertAt].trim() !== '' && !lines[insertAt].trim().startsWith('#')) insertAt++;
            lines.splice(insertAt, 0, '', imgMd.trim(), '');
            textarea.value = lines.join('\\n').replace(/\\n{3,}/g, '\\n\\n');
            updatePreview();
            return;
          }
        }
      }

      textarea.value = textarea.value.trimEnd() + '\\n\\n' + imgMd.trim() + '\\n';
      updatePreview();
    }

    async function uploadImageFile(file) {
      toast('이미지 저장 중...');
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const base64 = String(reader.result || '').split(',')[1] || '';
          const ext = (file.type && file.type.split('/')[1]) || 'png';
          const res = await fetch('/api/upload-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ base64, ext }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || '업로드 실패');
          insertImageSmartly(el('f-body'), '![공식 화면 참고 이미지](' + data.url + ')');
          toast('가장 알맞은 위치에 이미지가 자동 배치되었습니다!');
        } catch (e) {
          toast(e.message, true);
        }
      };
      reader.readAsDataURL(file);
    }

    el('img-upload-btn').onclick = () => el('img-upload-input').click();
    el('img-upload-input').onchange = (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) uploadImageFile(file);
      e.target.value = '';
    };
    el('f-body').addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          e.preventDefault();
          const file = item.getAsFile();
          if (file) uploadImageFile(file);
          break;
        }
      }
    });

    el('f-body').addEventListener('input', updatePreview);
    el('toggle-preview-btn').onclick = () => el('editor-split').classList.toggle('edit-only');

    el('copy-naver-btn').onclick = async () => {
      updatePreview();
      const titleHtml = '<h1>' + escapeHtml(el('f-title').value) + '</h1>';
      const bodyHtml = el('f-preview').innerHTML;
      const html = titleHtml + bodyHtml;
      const plain = el('f-title').value + '\\n\\n' + el('f-preview').innerText;
      try {
        if (navigator.clipboard && window.ClipboardItem) {
          await navigator.clipboard.write([
            new ClipboardItem({
              'text/html': new Blob([html], { type: 'text/html' }),
              'text/plain': new Blob([plain], { type: 'text/plain' }),
            }),
          ]);
        } else {
          await navigator.clipboard.writeText(plain);
        }
        toast('네이버 블로그용 서식으로 복사되었습니다! 에디터에 Ctrl+V 하세요.');
      } catch {
        toast('복사 권한이 필요합니다. 미리보기 영역을 드래그해 복사해 주세요.', true);
      }
    };

    window.deletePost = async (file) => {
      if (!confirm('정말 이 글을 삭제할까요?')) return;
      const res = await fetch('/api/posts?file=' + encodeURIComponent(file), { method: 'DELETE' });
      if (res.ok) {
        await loadPosts();
        switchTab('posts');
        toast('삭제되었습니다.');
      }
    };

    async function createNewBlankPost() {
      const slug = 'post-' + Date.now() + '.md';
      const today = new Date().toISOString().slice(0, 10);
      await fetch('/api/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file: slug,
          title: '새 아티클 제목을 입력하세요',
          description: '글 요약 설명을 입력하세요.',
          category: categories[0] || 'AI 툴',
          pubDate: today,
          tags: ['가이드'],
          draft: true,
          body: '## 소제목\\n\\n여기에 본문을 작성하세요.',
        }),
      });
      await loadPosts();
      openEditor(slug);
      toast('새 임시저장 글이 만들어졌습니다.');
    }

    async function saveCurrentPost() {
      if (!currentFile) return;
      const existing = posts.find((p) => p.file === currentFile);
      const res = await fetch('/api/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file: currentFile,
          title: el('f-title').value,
          description: el('f-desc').value,
          category: el('f-category').value,
          pubDate: el('f-date').value,
          tags: el('f-tags').value.split(',').map((t) => t.trim()).filter(Boolean),
          draft: el('f-draft').checked,
          extraYaml: existing ? existing.extraYaml : '',
          body: el('f-body').value,
        }),
      });
      if (res.ok) {
        await loadPosts();
        toast('저장 완료! 블로그에 즉시 반영됩니다.');
      } else {
        toast('저장 실패', true);
      }
    }

    el('save-btn').onclick = saveCurrentPost;
    el('delete-btn').onclick = () => currentFile && deletePost(currentFile);
    el('dash-new-post').onclick = createNewBlankPost;
    el('posts-new-btn').onclick = createNewBlankPost;
    el('dash-go-ai').onclick = () => switchTab('ai');
    el('quick-ai-btn').onclick = () => switchTab('ai');

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && el('panel-editor').classList.contains('active')) {
        e.preventDefault();
        saveCurrentPost();
      }
    });

    async function loadTopics() {
      const res = await fetch('/api/topics');
      if (!res.ok) return;
      const topics = await res.json();
      const pending = topics
        .map((t, idx) => ({ ...t, idx }))
        .filter((t) => t.status !== 'done');
      if (pending.length === 0) {
        el('topics-tbody').innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:1.5rem;">대기 중인 주제가 없습니다. 위에서 추가하거나 "AI로 주제 5개 자동 채우기"를 눌러보세요.</td></tr>';
        return;
      }
      el('topics-tbody').innerHTML = pending.map((t) =>
        '<tr>' +
          '<td>' + escapeHtml(t.topic) + '</td>' +
          '<td>' + escapeHtml(t.category) + '</td>' +
          '<td><span class="badge badge-draft">대기 중</span></td>' +
          '<td style="text-align:right;"><button class="btn btn-danger" onclick="deleteTopic(' + t.idx + ')">삭제</button></td>' +
        '</tr>'
      ).join('');
    }

    window.deleteTopic = async (idx) => {
      const res = await fetch('/api/topics?index=' + idx, { method: 'DELETE' });
      if (res.ok) {
        await loadTopics();
        toast('주제가 삭제되었습니다.');
      }
    };

    el('clear-pending-topics-btn').onclick = async () => {
      if (!confirm('대기 중인 주제를 모두 비울까요? (이미 작성 완료된 기록은 유지됩니다)')) return;
      const res = await fetch('/api/topics?mode=pending', { method: 'DELETE' });
      if (res.ok) {
        await loadTopics();
        toast('대기 중인 주제를 모두 비웠습니다.');
      }
    };

    el('add-topic-btn').onclick = async () => {
      const topic = el('new-topic-input').value.trim();
      const category = el('new-topic-cat').value || 'AI 툴';
      if (!topic) return;
      const res = await fetch('/api/topics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, category }),
      });
      if (res.ok) {
        el('new-topic-input').value = '';
        await loadTopics();
        toast('주제가 대기 목록에 추가되었습니다.');
      }
    };

    el('suggest-topics-btn').onclick = async () => {
      const btn = el('suggest-topics-btn');
      btn.disabled = true;
      btn.textContent = '주제 5개 찾는 중...';
      try {
        const res = await fetch('/api/suggest-topics', { method: 'POST' });
        const data = await res.json();
        if (res.ok) {
          await loadTopics();
          toast('새로운 고단가 주제 ' + (data.addedCount || 5) + '개가 추가되었습니다!');
        } else {
          toast(data.error || '추천 실패', true);
        }
      } finally {
        btn.disabled = false;
        btn.textContent = 'AI로 주제 5개 자동 채우기';
      }
    };

    el('run-ai-btn').onclick = async () => {
      el('run-ai-btn').disabled = true;
      el('run-ai-btn').textContent = 'AI가 작성 중... (10~15초)';
      try {
        const res = await fetch('/api/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            topic: el('ai-topic').value.trim(),
            category: el('ai-category').value || 'AI 툴',
            draft: el('ai-draft').checked,
          }),
        });
        const data = await res.json();
        if (res.ok && data.file) {
          el('ai-topic').value = '';
          await loadPosts();
          await loadTopics();
          openEditor(data.file);
          toast('AI 새 글이 생성되었습니다!');
        } else {
          toast(data.error || '생성 실패', true);
        }
      } finally {
        el('run-ai-btn').disabled = false;
        el('run-ai-btn').textContent = 'AI로 새 글 생성하기';
      }
    };

    const dayNames = { 1: '월', 2: '화', 3: '수', 4: '목', 5: '금', 6: '토', 0: '일' };
    el('schedule-hour').innerHTML = Array.from({ length: 24 }, (_, h) =>
      '<option value="' + h + '">' + String(h).padStart(2, '0') + '시</option>'
    ).join('');

    function getSelectedDays() {
      return Array.from(document.querySelectorAll('#day-pills .day-pill.selected'))
        .map((b) => Number(b.getAttribute('data-day')));
    }

    function updateScheduleSummary() {
      const enabled = el('schedule-enabled').checked;
      el('schedule-controls').style.opacity = enabled ? '1' : '0.45';
      el('schedule-controls').style.pointerEvents = enabled ? 'auto' : 'none';
      if (!enabled) {
        el('schedule-summary').textContent = '현재 설정: 자동 예약 꺼짐 (수동으로만 생성)';
        return;
      }
      const days = getSelectedDays();
      const dayText = days.length === 7 || days.length === 0
        ? '매일'
        : '매주 ' + days.map((d) => dayNames[d]).join('·') + '요일';
      const hh = String(el('schedule-hour').value).padStart(2, '0');
      const mm = String(el('schedule-minute').value).padStart(2, '0');
      el('schedule-summary').textContent = '현재 설정: ' + dayText + ' ' + hh + ':' + mm + ' (+1~90분 랜덤, 한국시간)에 자동 작성';
    }

    document.querySelectorAll('#day-pills .day-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        btn.classList.toggle('selected');
        updateScheduleSummary();
      });
    });
    el('schedule-enabled').addEventListener('change', updateScheduleSummary);
    el('schedule-hour').addEventListener('change', updateScheduleSummary);
    el('schedule-minute').addEventListener('change', updateScheduleSummary);

    async function loadDeployStatus() {
      const [pubRes, schRes] = await Promise.all([fetch('/api/publish-status'), fetch('/api/schedule')]);
      if (pubRes.ok) {
        const st = await pubRes.json();
        if (!st.gitInitialized) {
          el('deploy-status-text').textContent = '아직 GitHub 저장소가 연결되지 않았습니다. (배포 준비 시 연결하면 원클릭 발행 가능)';
        } else if (!st.hasRemote) {
          el('deploy-status-text').textContent = 'Git은 준비되었으나 GitHub 원격 주소(origin)가 아직 연결되지 않았습니다.';
        } else {
          el('deploy-status-text').textContent = '연결됨: ' + st.remoteUrl + ' (변경된 파일 ' + st.pendingChanges + '개)';
        }
      }
      if (schRes.ok) {
        const sch = await schRes.json();
        el('schedule-enabled').checked = Boolean(sch.enabled);
        el('schedule-hour').value = String(sch.hour ?? 9);
        el('schedule-minute').value = String(sch.minute ?? 0);
        const activeDays = new Set(Array.isArray(sch.days) ? sch.days.map(Number) : [1, 2, 3, 4, 5, 6, 0]);
        document.querySelectorAll('#day-pills .day-pill').forEach((b) => {
          b.classList.toggle('selected', activeDays.has(Number(b.getAttribute('data-day'))));
        });
        updateScheduleSummary();
      }
    }

    el('publish-btn').onclick = async () => {
      el('publish-btn').disabled = true;
      try {
        const res = await fetch('/api/publish', { method: 'POST' });
        const data = await res.json();
        if (res.ok) {
          toast(data.message);
          loadDeployStatus();
        } else {
          toast(data.error || '발행 실패', true);
        }
      } finally {
        el('publish-btn').disabled = false;
      }
    };

    el('save-schedule-btn').onclick = async () => {
      const days = getSelectedDays();
      const res = await fetch('/api/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: el('schedule-enabled').checked,
          days: days.length > 0 ? days : [1, 2, 3, 4, 5, 6, 0],
          hour: Number(el('schedule-hour').value),
          minute: Number(el('schedule-minute').value),
        }),
      });
      if (res.ok) toast('자동 예약 스케줄이 저장되었습니다.');
    };

    async function loadAdsense() {
      const res = await fetch('/api/adsense');
      if (!res.ok) return;
      const cfg = await res.json();
      el('ads-id').value = cfg.id || '';
      el('ads-enabled').checked = Boolean(cfg.enabled);
      const label = cfg.enabled ? '표시 중' : '숨김';
      el('nav-ads-badge').textContent = label;
      el('stat-ads').textContent = label;
    }

    el('save-ads-btn').onclick = async () => {
      const res = await fetch('/api/adsense', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: el('ads-id').value.trim(), enabled: el('ads-enabled').checked }),
      });
      if (res.ok) {
        await loadAdsense();
        toast('광고 설정이 저장되었습니다.');
      }
    };

    async function loadSite() {
      const res = await fetch('/api/site');
      if (!res.ok) return;
      const cfg = await res.json();
      el('site-title').value = cfg.title || '';
      el('site-desc').value = cfg.description || '';
      el('site-author').value = cfg.author || '';
    }

    el('save-site-btn').onclick = async () => {
      const res = await fetch('/api/site', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: el('site-title').value.trim(),
          description: el('site-desc').value.trim(),
          author: el('site-author').value.trim(),
        }),
      });
      if (res.ok) toast('블로그 기본 설정이 저장되었습니다.');
    };

    loadCategories().then(loadPosts);
    loadTopics();
    loadAdsense();
    loadSite();
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ADMIN_HTML);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/posts') {
      return sendJson(res, 200, await listPosts());
    }

    if (req.method === 'POST' && url.pathname === '/api/posts') {
      const body = await readJsonBody(req);
      const safeFile = path.basename(body.file || `post-${Date.now()}.md`);
      await fs.writeFile(path.join(BLOG_DIR, safeFile), serializeMarkdown(body), 'utf8');
      return sendJson(res, 200, { ok: true, file: safeFile });
    }

    if (req.method === 'DELETE' && url.pathname === '/api/posts') {
      const file = path.basename(url.searchParams.get('file') || '');
      if (!file) return sendJson(res, 400, { error: 'Missing file' });
      await fs.unlink(path.join(BLOG_DIR, file));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/categories') {
      return sendJson(res, 200, await readCategories());
    }

    if (req.method === 'POST' && url.pathname === '/api/categories') {
      const body = await readJsonBody(req);
      const list = await readCategories();
      if (body.name) list.push(body.name);
      return sendJson(res, 200, await saveCategories(list));
    }

    if (req.method === 'DELETE' && url.pathname === '/api/categories') {
      const name = url.searchParams.get('name') || '';
      const list = (await readCategories()).filter((c) => c !== name);
      return sendJson(res, 200, await saveCategories(list));
    }

    if (req.method === 'GET' && url.pathname === '/api/topics') {
      const raw = await fs.readFile(TOPICS_PATH, 'utf8');
      return sendJson(res, 200, JSON.parse(raw));
    }

    if (req.method === 'POST' && url.pathname === '/api/topics') {
      const body = await readJsonBody(req);
      const raw = await fs.readFile(TOPICS_PATH, 'utf8');
      const topics = JSON.parse(raw);
      topics.push({ topic: body.topic, category: body.category || 'AI 툴', status: 'pending' });
      await fs.writeFile(TOPICS_PATH, JSON.stringify(topics, null, 2) + '\n', 'utf8');
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'DELETE' && url.pathname === '/api/topics') {
      const mode = url.searchParams.get('mode');
      const idx = Number(url.searchParams.get('index'));
      let topics = JSON.parse(await fs.readFile(TOPICS_PATH, 'utf8'));
      if (mode === 'pending') {
        topics = topics.filter((t) => t.status !== 'pending');
      } else if (Number.isInteger(idx) && idx >= 0 && idx < topics.length) {
        topics.splice(idx, 1);
      }
      await fs.writeFile(TOPICS_PATH, JSON.stringify(topics, null, 2) + '\n', 'utf8');
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/publish-status') {
      return sendJson(res, 200, await getPublishStatus());
    }

    if (req.method === 'POST' && url.pathname === '/api/publish') {
      return sendJson(res, 200, await publishToGit());
    }

    if (req.method === 'GET' && url.pathname === '/api/schedule') {
      return sendJson(res, 200, await readScheduleConfig());
    }

    if (req.method === 'POST' && url.pathname === '/api/schedule') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await saveScheduleConfig(body));
    }

    if (req.method === 'GET' && url.pathname === '/api/adsense') {
      return sendJson(res, 200, await readAdsenseConfig());
    }

    if (req.method === 'POST' && url.pathname === '/api/adsense') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await saveAdsenseConfig(body));
    }

    if (req.method === 'GET' && url.pathname === '/api/site') {
      return sendJson(res, 200, await readSiteConfig());
    }

    if (req.method === 'POST' && url.pathname === '/api/site') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await saveSiteConfig(body));
    }

    if (req.method === 'POST' && url.pathname === '/api/suggest-topics') {
      let envKey = process.env.GEMINI_API_KEY || '';
      let envModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
      try {
        const envRaw = await fs.readFile(ENV_PATH, 'utf8');
        for (const l of envRaw.split(/\r?\n/)) {
          if (l.startsWith('GEMINI_API_KEY=')) envKey = l.slice(15).trim();
          if (l.startsWith('GEMINI_MODEL=')) envModel = l.slice(13).trim() || envModel;
        }
      } catch {}
      if (!envKey) return sendJson(res, 400, { error: '.env에 GEMINI_API_KEY가 없습니다.' });

      const topics = JSON.parse(await fs.readFile(TOPICS_PATH, 'utf8'));
      const cats = await readCategories();
      const existingText = topics.map((t) => `- ${t.topic}`).join('\n');
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(envModel)}:generateContent?key=${encodeURIComponent(envKey)}`;
      const apiRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `한국 직장인·소상공인·크리에이터가 한국(네이버·구글 코리아)에서 실제로 많이 검색하고 애드센스 단가(CPC)도 높은 블로그 주제 5개를 추천해 주세요. (국내 활용성, 한국어 지원, 가성비 중심)\n카테고리 목록: ${cats.join(', ')}\n중복 제외:\n${existingText}` }] }],
          generationConfig: {
            temperature: 0.85,
            responseMimeType: 'application/json',
            responseSchema: { type: 'ARRAY', items: { type: 'OBJECT', properties: { topic: { type: 'STRING' }, category: { type: 'STRING' } }, required: ['topic', 'category'] } },
          },
        }),
      });
      if (!apiRes.ok) return sendJson(res, 500, { error: await apiRes.text() });
      const apiData = await apiRes.json();
      const suggested = JSON.parse(apiData?.candidates?.[0]?.content?.parts?.[0]?.text || '[]');
      const seen = new Set(topics.map((t) => t.topic));
      let addedCount = 0;
      for (const item of suggested) {
        if (item?.topic && !seen.has(item.topic)) {
          topics.push({ topic: item.topic, category: cats.includes(item.category) ? item.category : cats[0] || 'AI 툴', status: 'pending' });
          addedCount++;
        }
      }
      await fs.writeFile(TOPICS_PATH, JSON.stringify(topics, null, 2) + '\n', 'utf8');
      return sendJson(res, 200, { ok: true, addedCount });
    }

    if (req.method === 'POST' && url.pathname === '/api/upload-image') {
      const body = await readJsonBody(req);
      const ext = String(body.ext || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
      const filename = `img-${Date.now()}.${ext}`;
      const imgDir = path.join(ROOT_DIR, 'public', 'images');
      await fs.mkdir(imgDir, { recursive: true });
      await fs.writeFile(path.join(imgDir, filename), Buffer.from(String(body.base64 || ''), 'base64'));
      return sendJson(res, 200, { ok: true, url: `/images/${filename}` });
    }

    if (req.method === 'POST' && url.pathname === '/api/fetch-og-image') {
      const body = await readJsonBody(req);
      const targetUrl = String(body.url || '').trim();
      if (!/^https?:\/\//i.test(targetUrl)) return sendJson(res, 400, { error: '올바른 URL이 아닙니다.' });

      const pageRes = await fetch(targetUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ToolNoteBot/1.0)' } });
      if (!pageRes.ok) return sendJson(res, 400, { error: `페이지를 열 수 없습니다 (${pageRes.status}).` });
      const html = await pageRes.text();

      const ogMatch =
        html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i);
      if (!ogMatch || !ogMatch[1]) {
        return sendJson(res, 404, { error: '이 페이지에는 공개 대표 이미지가 없습니다.' });
      }

      const imgUrl = new URL(ogMatch[1].replace(/&amp;/g, '&'), targetUrl).toString();
      const imgRes = await fetch(imgUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ToolNoteBot/1.0)' } });
      if (!imgRes.ok) return sendJson(res, 400, { error: '이미지 다운로드가 차단되었습니다.' });

      const ct = (imgRes.headers.get('content-type') || 'image/png').toLowerCase();
      const ext = ct.includes('jpeg') || ct.includes('jpg') ? 'jpg' : ct.includes('webp') ? 'webp' : 'png';
      const filename = `og-${Date.now()}.${ext}`;
      const imgDir = path.join(ROOT_DIR, 'public', 'images');
      await fs.mkdir(imgDir, { recursive: true });
      await fs.writeFile(path.join(imgDir, filename), Buffer.from(await imgRes.arrayBuffer()));
      return sendJson(res, 200, { ok: true, url: `/images/${filename}` });
    }

    if (req.method === 'POST' && url.pathname === '/api/generate') {
      const body = await readJsonBody(req);
      const args = [path.join(__dirname, 'generate-post.mjs')];
      if (body.topic) args.push('--topic', body.topic);
      if (body.category) args.push('--category', body.category);
      if (body.draft) args.push('--draft');

      const { stdout } = await execFileAsync(process.execPath, args, { cwd: ROOT_DIR });
      const match = stdout.match(/src\/content\/blog\/([^\s]+\.md)/);
      return sendJson(res, 200, { ok: true, file: match ? match[1] : null, log: stdout });
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`✅ 툴노트 관리자 센터 실행 중: http://localhost:${PORT}`);
});
