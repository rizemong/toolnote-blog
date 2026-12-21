const REPO_OWNER = 'rizemong';
const REPO_NAME = 'toolnote-blog';
const REPO_BRANCH = 'main';
const COOKIE_NAME = 'toolnote_admin_session';
const MEMORY_VOTES = {};
let MEMORY_INQUIRIES = [];

async function hashPin(pin) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(pin || '')));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readInquiries(env) {
  if (env.BLOG_KV) {
    const stored = await env.BLOG_KV.get('inquiries', 'json');
    return Array.isArray(stored) ? stored : [];
  }
  return MEMORY_INQUIRIES;
}

async function writeInquiries(list, env) {
  if (env.BLOG_KV) {
    await env.BLOG_KV.put('inquiries', JSON.stringify(list));
  } else {
    MEMORY_INQUIRIES = list;
  }
}

let MEMORY_STATS = {};

async function readStats(env) {
  if (env.BLOG_KV) {
    const stored = await env.BLOG_KV.get('stats', 'json');
    return stored && typeof stored === 'object' ? stored : {};
  }
  return MEMORY_STATS;
}

async function writeStats(stats, env) {
  if (env.BLOG_KV) {
    await env.BLOG_KV.put('stats', JSON.stringify(stats));
  } else {
    MEMORY_STATS = stats;
  }
}

async function readAllVotes(env) {
  if (env.BLOG_KV) {
    const stored = await env.BLOG_KV.get('votes', 'json');
    return stored && typeof stored === 'object' ? stored : {};
  }
  return MEMORY_VOTES;
}

async function writeAllVotes(votes, env) {
  if (env.BLOG_KV) {
    await env.BLOG_KV.put('votes', JSON.stringify(votes));
  } else {
    Object.assign(MEMORY_VOTES, votes);
  }
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fromBase64Utf8(b64) {
  const clean = b64.replace(/\s+/g, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function signToken(payload, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${payload}.${hex}`;
}

function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

async function verifyToken(token, secret) {
  if (!token || !secret) return false;
  const dot = token.lastIndexOf('.');
  if (dot === -1) return false;
  const payload = token.slice(0, dot);
  const expected = await signToken(payload, secret);
  const expTs = Number(payload);
  return Number.isFinite(expTs) && expTs > Date.now() && safeEqual(token, expected);
}

function getCookie(req, name) {
  const raw = req.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

async function ghFetch(path, env, options = {}) {
  if (!env.GITHUB_TOKEN) {
    throw new Error('Cloudflare 설정에 GITHUB_TOKEN이 등록되지 않았습니다.');
  }
  const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ToolNote-Admin-Worker',
      ...(options.headers || {}),
    },
  });
  return res;
}

async function ghGetFile(path, env) {
  const res = await ghFetch(`${path}?ref=${REPO_BRANCH}`, env);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub 조회 오류 (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return { sha: data.sha, content: fromBase64Utf8(data.content || '') };
}

async function ghPutFile(path, content, message, env, sha = undefined) {
  let targetSha = sha;
  if (!targetSha) {
    const existing = await ghGetFile(path, env);
    if (existing) targetSha = existing.sha;
  }
  const body = {
    message,
    content: toBase64Utf8(content),
    branch: REPO_BRANCH,
  };
  if (targetSha) body.sha = targetSha;

  const res = await ghFetch(path, env, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`GitHub 저장 오류 (${res.status}): ${await res.text()}`);
  return res.json();
}

async function ghDeleteFile(path, message, env) {
  const existing = await ghGetFile(path, env);
  if (!existing) return;
  const res = await ghFetch(path, env, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha: existing.sha, branch: REPO_BRANCH }),
  });
  if (!res.ok) throw new Error(`GitHub 삭제 오류 (${res.status}): ${await res.text()}`);
}

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, extraYaml: '', body: raw };

  const yamlText = match[1];
  const body = match[2].trimStart();
  const meta = {};
  const extraLines = [];

  const lines = yamlText.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^(faq|sources|infographic|captureGuides):\s*$/.test(line)) {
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
      if ((key === 'tags' || key === 'coverNodes') && val.startsWith('[')) {
        try {
          meta[key] = JSON.parse(val);
        } catch {
          meta[key] = [];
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

function rebuildExtraYaml(extraYaml, { faq, sources, infographic }) {
  const replaceFaq = Array.isArray(faq);
  const replaceSources = Array.isArray(sources);
  const replaceInfo = infographic !== undefined;
  const lines = String(extraYaml || '').split(/\r?\n/);
  const kept = [];
  let skipBlock = false;
  for (const line of lines) {
    if (/^faq:\s*$/.test(line)) { skipBlock = replaceFaq; if (!skipBlock) kept.push(line); continue; }
    if (/^sources:\s*$/.test(line)) { skipBlock = replaceSources; if (!skipBlock) kept.push(line); continue; }
    if (/^infographic:\s*$/.test(line)) { skipBlock = replaceInfo; if (!skipBlock) kept.push(line); continue; }
    if (/^[a-zA-Z0-9_]+:\s*$/.test(line)) { skipBlock = false; }
    if (!skipBlock) kept.push(line);
  }
  if (replaceFaq) {
    const cleanFaq = faq
      .map((q) => ({ question: String(q?.question || '').trim(), answer: String(q?.answer || '').trim() }))
      .filter((q) => q.question && q.answer);
    if (cleanFaq.length > 0) {
      kept.push('faq:');
      for (const q of cleanFaq) {
        kept.push(`  - question: ${JSON.stringify(q.question)}`);
        kept.push(`    answer: ${JSON.stringify(q.answer)}`);
      }
    }
  }
  if (replaceSources) {
    const cleanSources = sources
      .map((s) => ({ title: String(s?.title || '').trim(), url: String(s?.url || '').trim() }))
      .filter((s) => /^https?:\/\//i.test(s.url));
    if (cleanSources.length > 0) {
      kept.push('sources:');
      for (const s of cleanSources) {
        kept.push(`  - title: ${JSON.stringify(s.title || s.url)}`);
        kept.push(`    url: ${JSON.stringify(s.url)}`);
      }
    }
  }
  if (replaceInfo && infographic && typeof infographic === 'object') {
    const metrics = (Array.isArray(infographic.metrics) ? infographic.metrics : [])
      .map((m) => ({
        label: String(m?.label || '').trim(),
        score: Math.max(0, Math.min(100, Math.round(Number(m?.score) || 70))),
        value: String(m?.value || '').trim(),
      }))
      .filter((m) => m.label)
      .slice(0, 4);
    const pros = (Array.isArray(infographic.pros) ? infographic.pros : [])
      .map((s) => String(s || '').trim()).filter(Boolean).slice(0, 3);
    const cons = (Array.isArray(infographic.cons) ? infographic.cons : [])
      .map((s) => String(s || '').trim()).filter(Boolean).slice(0, 3);
    const picks = (Array.isArray(infographic.picks) ? infographic.picks : [])
      .map((p) => ({
        audience: String(p?.audience || '').trim(),
        recommendation: String(p?.recommendation || '').trim(),
      }))
      .filter((p) => p.audience && p.recommendation)
      .slice(0, 3);
    if (metrics.length || pros.length || cons.length || picks.length) {
      kept.push('infographic:');
      if (metrics.length) {
        kept.push('  metrics:');
        for (const m of metrics) {
          kept.push(`    - label: ${JSON.stringify(m.label)}`);
          kept.push(`      score: ${m.score}`);
          kept.push(`      value: ${JSON.stringify(m.value)}`);
        }
      }
      if (pros.length) {
        kept.push('  pros:');
        for (const p of pros) kept.push(`    - ${JSON.stringify(p)}`);
      }
      if (cons.length) {
        kept.push('  cons:');
        for (const c of cons) kept.push(`    - ${JSON.stringify(c)}`);
      }
      if (picks.length) {
        kept.push('  picks:');
        for (const pk of picks) {
          kept.push(`    - audience: ${JSON.stringify(pk.audience)}`);
          kept.push(`      recommendation: ${JSON.stringify(pk.recommendation)}`);
        }
      }
    }
  }
  return kept.join('\n').trim();
}

function serializeMarkdown({ title, description, pubDate, createdAt, category, tags, coverNodes, draft, extraYaml, faq, sources, infographic, body }) {
  const cleanCoverNodes = (Array.isArray(coverNodes) ? coverNodes : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .slice(0, 3);
  const lines = [
    '---',
    `title: ${JSON.stringify(title || '제목 없음')}`,
    `description: ${JSON.stringify(description || '')}`,
    `pubDate: ${pubDate || new Date().toISOString().slice(0, 10)}`,
    `createdAt: ${JSON.stringify(createdAt || new Date().toISOString())}`,
    `category: ${JSON.stringify(category || 'AI 툴')}`,
    `tags: [${(tags || []).map((t) => JSON.stringify(t)).join(', ')}]`,
  ];
  if (cleanCoverNodes.length > 0) {
    lines.push(`coverNodes: [${cleanCoverNodes.map((n) => JSON.stringify(n)).join(', ')}]`);
  }
  lines.push(`draft: ${draft ? 'true' : 'false'}`);
  const finalExtra = Array.isArray(faq) || Array.isArray(sources) || infographic !== undefined
    ? rebuildExtraYaml(extraYaml, { faq, sources, infographic })
    : extraYaml;
  if (finalExtra) lines.push(finalExtra);
  lines.push('---', '', (body || '').trim(), '');
  return lines.join('\n');
}

function extractInfographicFromYaml(extraYaml) {
  const result = { metrics: [], pros: [], cons: [], picks: [] };
  if (!extraYaml) return result;
  const lines = extraYaml.split(/\r?\n/);
  let inInfo = false;
  let sub = '';
  let cur = null;
  const unq = (s) => {
    const t = String(s || '').trim();
    try { return JSON.parse(t); } catch { return t.replace(/^['"]|['"]$/g, ''); }
  };
  for (const line of lines) {
    if (/^infographic:\s*$/.test(line)) { inInfo = true; sub = ''; cur = null; continue; }
    if (/^[a-zA-Z0-9_]+:\s*$/.test(line)) { inInfo = false; continue; }
    if (!inInfo) continue;
    const subM = line.match(/^\s{2}(metrics|pros|cons|picks):\s*$/);
    if (subM) { sub = subM[1]; cur = null; continue; }
    if (sub === 'pros' || sub === 'cons') {
      const li = line.match(/^\s*-\s+(.+)$/);
      if (li) result[sub].push(String(unq(li[1])));
    } else if (sub === 'metrics') {
      const lm = line.match(/^\s*-\s*label:\s*(.+)$/);
      if (lm) { cur = { label: String(unq(lm[1])), score: 70, value: '' }; result.metrics.push(cur); continue; }
      const sm = line.match(/^\s*score:\s*(\d+)/);
      if (sm && cur) { cur.score = Number(sm[1]); continue; }
      const vm = line.match(/^\s*value:\s*(.+)$/);
      if (vm && cur) { cur.value = String(unq(vm[1])); }
    } else if (sub === 'picks') {
      const am = line.match(/^\s*-\s*audience:\s*(.+)$/);
      if (am) { cur = { audience: String(unq(am[1])), recommendation: '' }; result.picks.push(cur); continue; }
      const rm = line.match(/^\s*recommendation:\s*(.+)$/);
      if (rm && cur) { cur.recommendation = String(unq(rm[1])); }
    }
  }
  return result;
}

function extractFaqFromYaml(extraYaml) {
  const list = [];
  if (!extraYaml) return list;
  const lines = extraYaml.split(/\r?\n/);
  let inFaq = false;
  let cur = null;
  for (const line of lines) {
    if (/^faq:\s*$/.test(line)) { inFaq = true; continue; }
    if (/^[a-zA-Z0-9_]+:\s*$/.test(line)) { inFaq = false; continue; }
    if (!inFaq) continue;
    const qMatch = line.match(/^\s*-\s*question:\s*(.+)$/);
    if (qMatch) {
      let q = qMatch[1].trim();
      try { q = JSON.parse(q); } catch {}
      cur = { question: q, answer: '' };
      list.push(cur);
      continue;
    }
    const aMatch = line.match(/^\s*answer:\s*(.+)$/);
    if (aMatch && cur) {
      let a = aMatch[1].trim();
      try { a = JSON.parse(a); } catch {}
      cur.answer = a;
    }
  }
  return list.filter((q) => q.question);
}

function extractCaptureGuidesFromYaml(extraYaml) {
  const list = [];
  if (!extraYaml) return list;
  const lines = extraYaml.split(/\r?\n/);
  let inCg = false;
  let cur = null;
  const unq = (s) => {
    const t = String(s || '').trim();
    try { return JSON.parse(t); } catch { return t.replace(/^['"]|['"]$/g, ''); }
  };
  for (const line of lines) {
    if (/^captureGuides:\s*$/.test(line)) { inCg = true; continue; }
    if (/^[a-zA-Z0-9_]+:\s*$/.test(line)) { inCg = false; continue; }
    if (!inCg) continue;
    const uMatch = line.match(/^\s*-\s*url:\s*(.+)$/);
    if (uMatch) {
      cur = { url: String(unq(uMatch[1])), area: '', caption: '', filename: '', insertAfterHeading: '' };
      list.push(cur);
      continue;
    }
    const kv = line.match(/^\s*(area|caption|filename|insertAfterHeading):\s*(.+)$/);
    if (kv && cur) cur[kv[1]] = String(unq(kv[2]));
  }
  return list.filter((g) => g.url && g.area);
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

async function listBlogPosts(env) {
  const res = await ghFetch(`src/content/blog?ref=${REPO_BRANCH}`, env);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`글 목록 조회 실패 (${res.status})`);
  const items = await res.json();
  const mdFiles = items.filter((it) => it.type === 'file' && (it.name.endsWith('.md') || it.name.endsWith('.mdx')));

  const posts = await Promise.all(
    mdFiles.map(async (f) => {
      const fileData = await ghGetFile(`src/content/blog/${f.name}`, env);
      const { meta, extraYaml, body } = parseFrontmatter(fileData?.content || '');
      return {
        file: f.name,
        slug: f.name.replace(/\.(md|mdx)$/, ''),
        title: meta.title || f.name,
        description: meta.description || '',
        pubDate: meta.pubDate || '',
        category: meta.category || 'AI 툴',
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        coverNodes: Array.isArray(meta.coverNodes) ? meta.coverNodes : [],
        draft: Boolean(meta.draft),
        extraYaml,
        faq: extractFaqFromYaml(extraYaml),
        sources: extractSourcesFromYaml(extraYaml),
        captureGuides: extractCaptureGuidesFromYaml(extraYaml),
        infographic: extractInfographicFromYaml(extraYaml),
        body,
      };
    })
  );

  return posts.sort((a, b) => String(b.pubDate).localeCompare(String(a.pubDate)));
}

function kstToUtcCron({ days, hour, minute }) {
  const kstHour = Math.max(0, Math.min(23, Number(hour) || 0));
  let kstMin = Math.max(0, Math.min(59, Number(minute) || 0));
  // GitHub 정각(:00/:30) 혼잡 누락 회피를 위해 7분 오프셋 적용
  if (kstMin === 0) kstMin = 7;
  else if (kstMin === 30) kstMin = 37;
  const utcHour = (kstHour - 9 + 24) % 24;
  const shiftDay = kstHour < 9 ? -1 : 0;
  const cleanDays = Array.isArray(days) ? days.map(Number).filter((d) => d >= 0 && d <= 6) : [];
  if (cleanDays.length === 0 || cleanDays.length === 7) return `${kstMin} ${utcHour} * * *`;
  const utcDays = [...new Set(cleanDays.map((d) => (d + shiftDay + 7) % 7))].sort((a, b) => a - b);
  return `${kstMin} ${utcHour} * * ${utcDays.join(',')}`;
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
  // 긴 단일 문단(240자 이상)을 2~3문장 단위로 자연스럽게 문단 분리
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

async function callGeminiWithFallback(payload, apiKey, primaryModel = 'gemini-3.5-flash') {
  const candidates = [...new Set([primaryModel, 'gemini-3.5-flash', 'gemini-3.5-flash-lite'])];
  const retryDelays = [1500, 3000, 5000];
  let lastError = '';

  for (const model of candidates) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    for (let attempt = 0; attempt < 3; attempt++) {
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
              lastError = `Gemini JSON 파싱 오류 (${model})`;
            }
          } else if (txt) {
            return data;
          }
        } else {
          lastError = `Gemini API 오류 (${res.status}): ${await res.text()}`;
          if (![429, 500, 502, 503, 504].includes(res.status)) throw new Error(lastError);
        }
      } catch (err) {
        if (String(err.message || '').startsWith('Gemini API 오류 (')) throw err;
        lastError = `네트워크 오류 (${model}): ${err.message}`;
      }
      await new Promise((r) => setTimeout(r, retryDelays[attempt] || 2000));
    }
  }
  throw new Error(lastError || 'Gemini API가 일시적으로 혼잡합니다. 잠시 후 다시 시도해 주세요.');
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

  // 1) 정부·공공·교육기관 공식 도메인
  if (/\.(go\.kr|gov|or\.kr|re\.kr|ac\.kr|edu)$/.test(host)) return true;

  // 2) 언론사·뉴스·위키·블로그·커뮤니티·쇼핑몰·대리점·광고 링크 엄격 제외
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

async function researchWithGoogleSearch(topic, _apiKey, _model = 'gemini-3.5-flash', userNotes = '', tavilyKey = '') {
  const userUrls = [...String(userNotes || '').matchAll(/https?:\/\/[^\s<>"')\]]+/gi)].map((m) => m[0]);
  const sources = [];
  const seen = new Set();
  for (const u of userUrls) {
    if (seen.has(u)) continue;
    seen.add(u);
    let host = '';
    try { host = new URL(u).hostname; } catch {}
    sources.push({ title: host ? `참고 링크 (${host})` : u, url: u });
    if (sources.length >= 2) break;
  }

  // 1) Tavily AI 검색 API가 설정되어 있으면 최우선 사용 (공식 홈페이지 + 뉴스 + 본문)
  if (tavilyKey) {
    const tv = await searchWithTavily(topic, tavilyKey);
    if (tv && tv.notes) {
      for (const s of tv.sources) {
        if (seen.has(s.url) || sources.length >= 4) break;
        seen.add(s.url);
        sources.push(s);
      }
      return { notes: tv.notes, sources };
    }
  }

  // 2) Tavily 키가 없거나 실패하면 무료 Google 뉴스 한국어 RSS로 자동 대체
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

  // Google 뉴스 RSS는 팩트 조사(notes)에만 활용하고, 공식 사이트 전용 정책에 따라 출처 링크에는 추가하지 않음
  const notes = items
    .map((it, i) => `${i + 1}. [${it.source || '뉴스'}] ${it.title} (${it.pubDate})\n   요약: ${it.desc.slice(0, 260)}`)
    .join('\n');

  return { notes, sources };
}

async function generatePostWithGemini({ topic, category, draft, notes }, env) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('Cloudflare 설정에 GEMINI_API_KEY가 등록되지 않았습니다.');
  }

  let targetTopic = (topic || '').trim();
  let targetCategory = (category || 'AI 툴').trim();
  let topicsData = null;
  let topicIdx = -1;

  if (!targetTopic) {
    const tFile = await ghGetFile('scripts/topics.json', env);
    topicsData = tFile ? JSON.parse(tFile.content) : [];
    const pendingIndices = topicsData
      .map((t, i) => (t.status === 'pending' ? i : -1))
      .filter((i) => i !== -1);
    if (pendingIndices.length === 0) {
      throw new Error('대기 중인 주제가 없습니다. 주제를 직접 입력하거나 대기 목록에 추가해 주세요.');
    }
    topicIdx = pendingIndices[Math.floor(Math.random() * pendingIndices.length)];
    targetTopic = topicsData[topicIdx].topic;
    targetCategory = topicsData[topicIdx].category || targetCategory;
  }

  const model = env.GEMINI_MODEL || 'gemini-3.5-flash';
  const userNotes = String(notes || '').trim().slice(0, 6000);
  const research = await researchWithGoogleSearch(targetTopic, env.GEMINI_API_KEY, model, userNotes, env.TAVILY_API_KEY || '');
  const userNotesBlock = userNotes
    ? `\n\n[사용자 제공 참고 자료 / 핵심 팩트 - 아래 내용을 최우선 사실로 반영하고, 주제에 언급된 고유 서비스/제품을 다른 의미로 오해하지 마세요]\n${userNotes}\n`
    : '';
  const researchBlock = research.notes
    ? `\n\n[실시간 웹 검색 조사 결과 - 아래 최신 수치와 팩트를 반드시 우선 반영하세요]\n${research.notes}\n`
    : '';

  const todayKst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const prompt = `당신은 10년 경력의 한국어 IT·AI·생산성 소프트웨어 전문 매거진 '툴노트(ToolNote)'의 수석 에디터입니다.
단순 요약이나 뻔한 입문 설명을 피하고, 실무자가 의사결정할 때 바로 써먹을 수 있는 전문가 수준의 심층 비교 아티클을 작성하세요.

오늘 날짜: ${todayKst} (한국시간) — 이미 지난 날짜의 일정을 "출시 예정"이나 "목표로 하고 있다"처럼 미래형으로 쓰지 말고, 오늘 날짜(${todayKst}) 시점에 맞춰 최신 사실 기준으로 서술하세요.
주제: ${targetTopic}
카테고리: ${targetCategory}${userNotesBlock}${researchBlock}
작성 규칙:
1. 분량: 본문(body)은 한국어 공백 포함 **2,600자 ~ 4,000자** 정도로 충실하되 중간에 끊기지 않고 완결되게 작성하세요. (확인되지 않은 최신 가격·수치만 지어내지 말라는 뜻이며, 검증된 기본 개념·동작 원리·선택 기준·실무 체크리스트는 전문가 수준으로 풍부하게 설명하세요.)
2. **절대 사실 원칙 & 주제-제목 일치 (가장 중요)**:
   - 위 [사용자 제공 참고 자료]와 [실시간 웹 검색 조사 결과]에 근거한 사실만 작성하세요.
   - 검색 결과에 **주제와 무관한 기업 홍보·기부 캠페인·마라톤·단순 행사 보도자료**가 섞여 있으면 **과감히 제외**하고, 원래 주제(기능·스펙·요금·도입/활용법)에 직접 관련된 내용만 다루세요.
   - **제목(title) 작성 규칙**: 공백 포함 **28~40자(최대 48자 엄수)**로 간결하게 짓고, 반드시 본문에서 실제로 다룬 핵심 내용과 100% 일치하게 작성하세요. 본문에 없는 내용을 제목에 과장해 넣지 마세요.
   - **AI 상투어 금지**: "급변하는 시대에", "결론부터 말씀드리면", "~에 대해 알아보겠습니다", "전문가 시각에서 정밀 분석", "완벽 가이드", "완벽 비교", "총정리", "필수 불가결", "다양한 혜택을 누릴 수 있습니다" 같은 기계적 상투어를 제목·도입부·본문 어디에도 쓰지 마세요.
   - 확인되지 않은 요금(예: 없는 API 단가, 가상의 구독료), 근거 없는 퍼센트(%) 수치, 존재하지 않는 웹사이트 주소(URL)는 **절대 지어내지 마세요**.
   - 무료 서비스나 공공/대국민 서비스에 가상의 유료 B2B 요금제나 기업 비용 시나리오를 억지로 만들지 마세요.
   - 실제로 확인된 가격·기능·출시일·이용 방법·초기 이슈(장단점) 중심으로 구체적이고 솔직하게 정리하세요.
   - **자료 충돌 시 우선순위 & 위아래 수치 통일**: 검색 결과끼리 가격·한도·일정이 다르면 ① 사용자 참고 메모 → ② 공식 홈페이지·정부/기관 발표 → ③ 오늘 날짜에 가장 가까운 최신 언론 기사 순으로 채택하고(과장·홍보성 수치는 배제), 도입부·비교표·본문·FAQ 전체에서 반드시 동일한 수치로 통일하세요.
3. 구조 (본문에는 H1(#)을 쓰지 말고 H2(##)와 H3(###)만 사용):
   - 매번 똑같은 4단 틀을 반복하지 말고, 주제 성격에 맞춰 소제목과 흐름을 자연스럽게 변주하세요:
     * **비교형**: 선택 기준 요약 → 핵심 스펙·요금 비교표 → 각 서비스별 장단점과 실무 체감 차이 → 도입 전 확인 사항
     * **뉴스·출시형**: 무엇이 바뀌었는지 핵심 배경 → 실제 이용 방법·지원 범위 → 초기 반응 및 아쉬운 점 → 지금 써볼 만한지 판단 기준
     * **실전 가이드형**: 자주 겪는 문제 상황 → 단계별 세팅·활용 흐름 → 비용·한도 주의점 → 실수 방지 체크리스트
   - 주의: '상황별 추천'은 하단 인포그래픽 카드로 별도 표시되므로 본문 끝에 같은 추천 목록을 중복 작성하지 마세요.
4. FAQ: 독자가 실제로 궁금해할 구체적인 질문과 답변 4개를 faq 배열에 작성하세요.
5. 중요: body 문자열 안에는 문단, 소제목(##, ###), 표 각 행 사이에 반드시 줄바꿈(\\n)을 포함해 작성하고, 본문 중간에 독자가 꼭 봐야 할 내용 1~2개는 인용 콜아웃으로 강조하되 "핵심 포인트"만 반복하지 말고 \`> **실전 팁:**\`, \`> **주의할 점:**\`, \`> **체크 기준:**\`, \`> **비용 함정:**\` 등 문맥에 맞게 라벨을 다양화하세요. 본문 안에 확인되지 않은 URL을 임의로 적지 마세요.
6. 인포그래픽(infographic): 글의 핵심을 시각화할 수 있도록 metrics(3~4개 항목, 0~100 상대 점수 및 짧은 요약값), pros(핵심 장점 3개), cons(주의할 점·한계 3개), picks(상황별 추천 3개)를 반드시 채우세요.
7. 실제 화면 캡처 가이드(captureGuides): 본문 중간에 넣으면 좋은 실제 화면 캡처 1~2곳을 제안하세요. url은 반드시 위 [실시간 웹 검색 조사 결과]에 실제로 등장한 공식 페이지 주소만 사용하고, 없는 URL은 절대 만들지 마세요. (적합한 공식 URL이 없으면 빈 배열 [])`;

  const data = await callGeminiWithFallback(
    {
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
            description: { type: 'STRING' },
            tags: { type: 'ARRAY', items: { type: 'STRING' } },
            coverNodes: { type: 'ARRAY', items: { type: 'STRING' }, description: '비교 글일 경우 상단 VS 박스에 표시할 핵심 비교 대상 2~3개 (예: ["네이버페이", "카카오페이"]). 비교 글이 아니면 빈 배열 []' },
            faq: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: { question: { type: 'STRING' }, answer: { type: 'STRING' } },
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
                      label: { type: 'STRING', description: '비교 항목명 (예: 무료 한도, 한글 지원, 가성비)' },
                      score: { type: 'INTEGER', description: '시각화 막대 길이 20~100 정수' },
                      value: { type: 'STRING', description: '짧은 핵심 수치/평가 (예: 월 0원~2만원, 매우 우수)' },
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
                      audience: { type: 'STRING', description: '독자 상황 (예: 1인 입문자)' },
                      recommendation: { type: 'STRING', description: '한 줄 추천 요약' },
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
                  url: { type: 'STRING' },
                  area: { type: 'STRING' },
                  caption: { type: 'STRING' },
                  filename: { type: 'STRING' },
                  insertAfterHeading: { type: 'STRING' },
                },
                required: ['url', 'area', 'caption', 'filename', 'insertAfterHeading'],
              },
            },
            body: { type: 'STRING' },
          },
          required: ['slug', 'title', 'description', 'tags', 'faq', 'infographic', 'captureGuides', 'body'],
        },
      },
    },
    env.GEMINI_API_KEY,
    model
  );
  const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawJson) throw new Error('AI 응답에서 본문을 찾을 수 없습니다.');

  const parsed = JSON.parse(rawJson);
  const slug =
    String(parsed.slug || '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .split('-')
      .filter(Boolean)
      .slice(0, 3)
      .join('-')
      .slice(0, 32) || `post-${Date.now()}`;
  const filename = `${slug}.md`;
  const now = new Date();
  const pubDate = now.toISOString().slice(0, 10);
  const createdAt = now.toISOString();

  const mdLines = [
    '---',
    `title: ${JSON.stringify(parsed.title)}`,
    `description: ${JSON.stringify(parsed.description)}`,
    `pubDate: ${pubDate}`,
    `createdAt: ${JSON.stringify(createdAt)}`,
    `category: ${JSON.stringify(targetCategory)}`,
    `tags: [${(parsed.tags || []).map((t) => JSON.stringify(t)).join(', ')}]`,
    ...(Array.isArray(parsed.coverNodes) && parsed.coverNodes.length >= 2
      ? [`coverNodes: [${parsed.coverNodes.slice(0, 3).map((n) => JSON.stringify(n)).join(', ')}]`]
      : []),
    `draft: ${draft ? 'true' : 'false'}`,
  ];
  if (Array.isArray(parsed.faq) && parsed.faq.length > 0) {
    mdLines.push('faq:');
    for (const q of parsed.faq) {
      mdLines.push(`  - question: ${JSON.stringify(q.question)}`);
      mdLines.push(`    answer: ${JSON.stringify(q.answer)}`);
    }
  }
  const finalSources = research.sources;
  if (finalSources.length > 0) {
    mdLines.push('sources:');
    for (const s of finalSources) {
      mdLines.push(`  - title: ${JSON.stringify(s.title)}`);
      mdLines.push(`    url: ${JSON.stringify(s.url)}`);
    }
  }
  const allowedUrls = new Set(finalSources.map((s) => s.url));
  const cleanGuides = (Array.isArray(parsed.captureGuides) ? parsed.captureGuides : [])
    .filter((g) => g && typeof g.url === 'string' && /^https?:\/\//i.test(g.url) && isOfficialSourceUrl(g.url) && (allowedUrls.size === 0 || allowedUrls.has(g.url) || research.notes.includes(g.url)))
    .slice(0, 2)
    .map((g, idx) => ({
      url: g.url.trim(),
      area: String(g.area || '').trim(),
      caption: String(g.caption || '').trim(),
      filename: `public/images/posts/${slug}-${idx + 1}.png`,
      insertAfterHeading: String(g.insertAfterHeading || '').trim(),
    }))
    .filter((g) => g.area);
  if (cleanGuides.length > 0) {
    mdLines.push('captureGuides:');
    for (const cg of cleanGuides) {
      mdLines.push(`  - url: ${JSON.stringify(cg.url)}`);
      mdLines.push(`    area: ${JSON.stringify(cg.area)}`);
      mdLines.push(`    caption: ${JSON.stringify(cg.caption)}`);
      mdLines.push(`    filename: ${JSON.stringify(cg.filename)}`);
      mdLines.push(`    insertAfterHeading: ${JSON.stringify(cg.insertAfterHeading)}`);
    }
  }
  if (parsed.infographic && typeof parsed.infographic === 'object') {
    const info = parsed.infographic;
    mdLines.push('infographic:');
    if (Array.isArray(info.metrics) && info.metrics.length > 0) {
      mdLines.push('  metrics:');
      for (const m of info.metrics.slice(0, 4)) {
        mdLines.push(`    - label: ${JSON.stringify(m.label || '')}`);
        mdLines.push(`      score: ${Math.max(10, Math.min(100, Number(m.score) || 70))}`);
        mdLines.push(`      value: ${JSON.stringify(m.value || '')}`);
      }
    }
    if (Array.isArray(info.pros) && info.pros.length > 0) {
      mdLines.push('  pros:');
      for (const p of info.pros.slice(0, 3)) mdLines.push(`    - ${JSON.stringify(p)}`);
    }
    if (Array.isArray(info.cons) && info.cons.length > 0) {
      mdLines.push('  cons:');
      for (const c of info.cons.slice(0, 3)) mdLines.push(`    - ${JSON.stringify(c)}`);
    }
    if (Array.isArray(info.picks) && info.picks.length > 0) {
      mdLines.push('  picks:');
      for (const pk of info.picks.slice(0, 3)) {
        mdLines.push(`    - audience: ${JSON.stringify(pk.audience || '')}`);
        mdLines.push(`      recommendation: ${JSON.stringify(pk.recommendation || '')}`);
      }
    }
  }
  mdLines.push('---', '', normalizeMarkdownBody(parsed.body), '');

  await ghPutFile(`src/content/blog/${filename}`, mdLines.join('\n'), `AI: generate ${filename}`, env);

  if (topicsData && topicIdx !== -1) {
    topicsData[topicIdx].status = 'done';
    topicsData[topicIdx].generatedFile = filename;
    topicsData[topicIdx].generatedAt = pubDate;
    await ghPutFile('scripts/topics.json', JSON.stringify(topicsData, null, 2) + '\n', `Update topics queue`, env);
  }

  return { ok: true, file: filename };
}

async function suggestTopicsWithGemini(env) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('Cloudflare 설정에 GEMINI_API_KEY가 등록되지 않았습니다.');
  }
  const [tFile, cFile] = await Promise.all([
    ghGetFile('scripts/topics.json', env),
    ghGetFile('scripts/categories.json', env),
  ]);
  const topics = tFile ? JSON.parse(tFile.content) : [];
  const categories = cFile ? JSON.parse(cFile.content) : ['AI 툴', '생산성', '업무 자동화', '클라우드 · 호스팅', '보안 · 네트워크'];
  const existingText = topics.map((t) => `- ${t.topic}`).join('\n');

  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const data = await callGeminiWithFallback(
    {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `당신은 한국어 IT·AI·생산성 소프트웨어 매거진 '툴노트'의 편집장입니다.
한국의 직장인, 소상공인, 대학생, 1인 크리에이터가 실제로 한국(네이버·구글 코리아)에서 많이 검색하고 애드센스 단가(CPC)도 높은 새로운 블로그 주제 5개를 추천해 주세요.
한국 실정(국내 협업/결제, 스마트스토어·카카오톡 연동, 한국어 지원, 원화 가성비 등)에 맞는 주제를 우선하세요.
카테고리 목록 중에서만 고르세요: ${categories.join(', ')}
이미 아래 목록에 있는 주제와 중복되지 않게 선정하세요:\n${existingText}`,
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.85,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              topic: { type: 'STRING' },
              category: { type: 'STRING' },
            },
            required: ['topic', 'category'],
          },
        },
      },
    },
    env.GEMINI_API_KEY,
    model
  );
  const suggested = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || '[]');
  const existingSet = new Set(topics.map((t) => t.topic));
  const added = [];
  for (const item of suggested) {
    if (item?.topic && !existingSet.has(item.topic)) {
      const entry = {
        topic: item.topic,
        category: categories.includes(item.category) ? item.category : categories[0] || 'AI 툴',
        status: 'pending',
      };
      topics.push(entry);
      added.push(entry);
    }
  }
  await ghPutFile('scripts/topics.json', JSON.stringify(topics, null, 2) + '\n', 'AI: add suggested topics', env, tFile?.sha);
  return { ok: true, addedCount: added.length };
}

const LOGIN_HTML = (hasPassword) => `<!doctype html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex" />
  <title>툴노트 (ToolNote) 관리자 로그인</title>
  <link rel="stylesheet" as="style" crossorigin href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css" />
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f7f7f5;
      font-family: 'Pretendard Variable', Pretendard, sans-serif; color: #111113; padding: 1.5rem; }
    .box { width: 100%; max-width: 400px; background: #fff; border: 1px solid #e4e4e7; border-radius: 14px; padding: 2rem; }
    h1 { margin: 0 0 0.4rem; font-size: 1.25rem; font-weight: 800; letter-spacing: -0.03em; }
    p { margin: 0 0 1.25rem; font-size: 0.9rem; color: #71717a; line-height: 1.6; }
    input { width: 100%; box-sizing: border-box; border: 1px solid #e4e4e7; border-radius: 8px;
      padding: 0.65rem 0.85rem; font-size: 0.95rem; font-family: inherit; margin-bottom: 0.85rem; }
    button { width: 100%; border: none; background: #111113; color: #fff; border-radius: 8px;
      padding: 0.7rem; font-size: 0.95rem; font-weight: 700; cursor: pointer; font-family: inherit; }
    .err { color: #dc2626; font-size: 0.85rem; margin-top: 0.75rem; min-height: 1.2em; }
    .setup { background: #f4f4f2; padding: 1rem; border-radius: 8px; font-size: 0.85rem; color: #3f3f46; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="box">
    <h1>TOOLNOTE. 관리자 센터</h1>
    ${
      hasPassword
        ? `<p>관리자 비밀번호를 입력해 로그인하세요.</p>
           <form id="login-form">
             <input type="password" id="pw" placeholder="비밀번호 입력" required autofocus />
             <button type="submit">로그인</button>
             <div class="err" id="err"></div>
           </form>
           <script>
             document.getElementById('login-form').onsubmit = async (e) => {
               e.preventDefault();
               const res = await fetch('/api/admin/login', {
                 method: 'POST',
                 headers: { 'Content-Type': 'application/json' },
                 body: JSON.stringify({ password: document.getElementById('pw').value })
               });
               if (res.ok) location.reload();
               else document.getElementById('err').textContent = '비밀번호가 올바르지 않습니다.';
             };
           </script>`
        : `<div class="setup">
             <strong>초기 설정이 필요합니다.</strong><br/>
             Cloudflare Workers 대시보드 → <b>Settings → Variables and Secrets</b>에서 아래 3가지 Secret을 등록해 주세요:<br/>
             • <code>ADMIN_PASSWORD</code> (원하는 비밀번호)<br/>
             • <code>GITHUB_TOKEN</code> (GitHub 토큰)<br/>
             • <code>GEMINI_API_KEY</code> (Gemini API 키)
           </div>`
    }
  </div>
</body>
</html>`;

const ADMIN_HTML = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex" />
  <title>툴노트 (ToolNote) 관리자</title>
  <link rel="stylesheet" as="style" crossorigin href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css" />
  <style>
    :root {
      --bg: #f7f7f5; --surface: #ffffff; --ink: #111113; --muted: #71717a;
      --line: #e4e4e7; --accent: #0055ff; --danger: #dc2626; --ok: #16a34a;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: 'Pretendard Variable', Pretendard, -apple-system, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.6; }
    header { background: var(--surface); border-bottom: 1px solid var(--line); padding: 0 1.5rem; height: 60px; display: flex; align-items: center; justify-content: space-between; position: sticky; top: 0; z-index: 20; }
    .brand { font-weight: 800; font-size: 1rem; letter-spacing: -0.03em; }
    .brand span { color: var(--muted); font-weight: 500; font-size: 0.85rem; margin-left: 0.4rem; }
    .layout { display: grid; grid-template-columns: 220px minmax(0, 1fr); min-height: calc(100vh - 60px); }
    .sidebar { background: var(--surface); border-right: 1px solid var(--line); padding: 1.25rem 0.9rem; display: flex; flex-direction: column; gap: 0.35rem; }
    .nav-label { font-size: 0.72rem; font-weight: 700; color: #a1a1aa; text-transform: uppercase; letter-spacing: 0.06em; padding: 0.5rem 0.75rem 0.25rem; }
    .nav-btn { width: 100%; height: 40px; text-align: left; appearance: none; border: none; background: transparent; color: #3f3f46; font-family: inherit; font-size: 0.9rem; font-weight: 600; padding: 0 0.85rem; border-radius: 8px; cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; white-space: nowrap; }
    .nav-btn:hover { background: #f4f4f2; color: var(--ink); }
    .nav-btn.active { background: var(--ink); color: #ffffff; }
    .nav-pill { font-size: 0.74rem; padding: 0.1rem 0.45rem; border-radius: 999px; background: rgba(113, 113, 122, 0.14); color: inherit; }
    .sub-nav { display: none; flex-direction: column; gap: 0.2rem; padding: 0.2rem 0 0.4rem 0.75rem; border-left: 1px solid var(--line); margin-left: 0.85rem; }
    .sub-nav.open { display: flex; }
    .sub-nav-btn { width: 100%; height: 32px; text-align: left; appearance: none; border: none; background: transparent; color: #52525b; font-family: inherit; font-size: 0.83rem; font-weight: 500; padding: 0 0.65rem; border-radius: 6px; cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 0.4rem; white-space: nowrap; }
    .sub-nav-btn:hover { background: #f4f4f2; color: var(--ink); }
    .sub-nav-btn.active { background: #eff6ff; color: var(--accent); font-weight: 700; }
    .search-bar { display: flex; align-items: center; gap: 0.65rem; margin-bottom: 1rem; }
    .search-input { max-width: 360px; }
    .main { padding: 2rem 2.5rem; max-width: 1080px; }
    .panel { display: none; }
    .panel.active { display: block; }
    .page-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: 1.5rem; }
    .page-title { margin: 0; font-size: 1.4rem; font-weight: 800; letter-spacing: -0.025em; }
    .btn { appearance: none; border: 1px solid var(--line); background: var(--surface); color: var(--ink); font-family: inherit; font-size: 0.86rem; font-weight: 600; padding: 0.5rem 0.95rem; border-radius: 8px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 0.35rem; }
    .btn:hover { border-color: #a1a1aa; }
    .btn-primary { background: var(--ink); border-color: var(--ink); color: #fff; }
    .btn-primary:hover { background: #27272a; }
    .btn-accent { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn-accent:hover { background: #0044cc; }
    .btn-danger { color: var(--danger); border-color: #fecaca; }
    .btn-danger:hover { background: #fef2f2; }
    .stats-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 1rem; margin-bottom: 1.75rem; }
    .stat-card { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 1.15rem 1.25rem; }
    .stat-label { font-size: 0.8rem; color: var(--muted); font-weight: 600; }
    .stat-val { font-size: 1.55rem; font-weight: 800; margin-top: 0.25rem; letter-spacing: -0.02em; }
    .card { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 1.5rem; margin-bottom: 1.25rem; }
    .table-list { width: 100%; border-collapse: collapse; }
    .table-list th, .table-list td { text-align: left; padding: 0.85rem 0.75rem; border-bottom: 1px solid var(--line); font-size: 0.9rem; }
    .table-list th { font-size: 0.78rem; color: var(--muted); font-weight: 700; }
    .table-list tr:last-child td { border-bottom: none; }
    .badge { display: inline-block; font-size: 0.74rem; font-weight: 700; padding: 0.15rem 0.55rem; border-radius: 999px; }
    .badge-pub { background: #dcfce7; color: #15803d; }
    .badge-draft { background: #fef3c7; color: #b45309; }
    .field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin-bottom: 1rem; align-items: start; }
    .field { display: flex; flex-direction: column; gap: 0.35rem; margin-bottom: 1rem; }
    label { font-size: 0.82rem; font-weight: 700; color: #3f3f46; }
    input[type="text"], input[type="date"], select, textarea { width: 100%; border: 1px solid var(--line); background: var(--surface); color: var(--ink); font-family: inherit; font-size: 0.94rem; padding: 0.6rem 0.75rem; border-radius: 8px; }
    .editor-split { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; align-items: stretch; }
    .editor-split.edit-only { grid-template-columns: 1fr; }
    .editor-split.edit-only .preview-pane { display: none; }
    textarea.body-editor { min-height: 460px; font-family: 'Pretendard Variable', monospace; line-height: 1.7; resize: vertical; }
    .preview-pane { border: 1px solid var(--line); background: #fafaf9; border-radius: 8px; padding: 1.15rem 1.35rem; min-height: 460px; max-height: 640px; overflow-y: auto; font-size: 0.94rem; line-height: 1.75; color: #3f3f46; }
    .preview-pane h2 { font-size: 1.25rem; color: var(--ink); margin: 1.25rem 0 0.5rem; }
    .preview-pane h3 { font-size: 1.06rem; color: var(--ink); margin: 1rem 0 0.4rem; }
    .preview-pane table { width: 100%; border-collapse: collapse; margin: 1rem 0; font-size: 0.85rem; }
    .preview-pane th, .preview-pane td { border-bottom: 1px solid var(--line); padding: 0.5rem; text-align: left; }
    .preview-pane th { border-top: 1.5px solid var(--ink); font-weight: 700; color: var(--ink); }
    .preview-pane blockquote { margin: 0.85rem 0; padding-left: 0.9rem; border-left: 2px solid var(--ink); }
    .day-pills { display: flex; flex-wrap: wrap; gap: 0.45rem; }
    .day-pill { display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 36px; border: 1px solid var(--line); border-radius: 8px; font-size: 0.86rem; font-weight: 600; cursor: pointer; user-select: none; background: var(--surface); color: var(--ink); }
    .day-pill.selected { background: var(--ink); border-color: var(--ink); color: #fff; }
    .toast { position: fixed; bottom: 1.5rem; right: 1.5rem; background: var(--ink); color: #fff; padding: 0.75rem 1.15rem; border-radius: 10px; font-size: 0.88rem; font-weight: 600; display: none; z-index: 50; box-shadow: 0 10px 25px rgba(0,0,0,0.15); }
    .toast.show { display: block; }
    @media (max-width: 860px) { .editor-split { grid-template-columns: 1fr; } }
    @media (max-width: 680px) {
      .layout { grid-template-columns: 1fr; }
      .sidebar { flex-direction: row; flex-wrap: wrap; align-items: center; border-right: none; border-bottom: 1px solid var(--line); padding: 0.75rem 1rem; }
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
      <a href="/" target="_blank" class="btn">블로그 보기 ↗</a>
      <button type="button" class="btn" id="logout-btn">로그아웃</button>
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
      <button type="button" class="nav-btn" data-tab="inquiries">
        <span>문의 · 방명록</span>
        <span class="nav-pill" id="nav-inq-count">0</span>
      </button>
      <div class="nav-label">운영 · 설정</div>
      <button type="button" class="nav-btn" data-tab="deploy">자동 예약 설정</button>
      <button type="button" class="nav-btn" data-tab="ads">
        <span>광고 (AdSense)</span>
        <span class="nav-pill" id="nav-ads-badge">숨김</span>
      </button>
      <button type="button" class="nav-btn" data-tab="settings">블로그 설정</button>
    </aside>

    <main class="main">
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
          <div class="stat-card"><div class="stat-label">총 조회수</div><div class="stat-val" id="stat-views">0</div></div>
          <div class="stat-card"><div class="stat-label">검색 유입</div><div class="stat-val" id="stat-search" style="color:var(--accent);">0</div></div>
          <div class="stat-card"><div class="stat-label">광고 상태</div><div class="stat-val" id="stat-ads" style="font-size:1.15rem;margin-top:0.5rem;">숨김</div></div>
        </div>
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;">
            <strong>인기 글 · 검색 유입 현황</strong>
            <button type="button" class="btn" onclick="switchTab('posts')">전체 글 관리 →</button>
          </div>
          <table class="table-list">
            <thead><tr><th>제목</th><th>카테고리</th><th>조회수</th><th>검색 유입 (구글·네이버)</th><th></th></tr></thead>
            <tbody id="dash-recent-tbody"></tbody>
          </table>
        </div>
        <div class="card" id="dash-capture-card" style="display:none;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;">
            <strong>최근 글 실제 화면 캡처 가이드</strong>
            <span style="font-size:0.8rem;color:var(--muted);">공개 글에는 숨겨지며, 직접 캡처 후 본문에 넣으면 신뢰도가 높아집니다</span>
          </div>
          <div id="dash-capture-list" style="display:grid;gap:0.75rem;"></div>
        </div>
      </section>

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
            <button type="button" class="btn btn-primary" id="save-btn">저장 및 발행 (Ctrl+S)</button>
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
            <div class="field"><label for="f-cover-nodes">상단 이미지 VS 항목 (2~3개 입력 시 VS 카드, 비우면 기하학 일러스트)</label><input type="text" id="f-cover-nodes" placeholder="예: 에이닷올, 이음큐브, 톡톡박사" /></div>
          </div>
          <div class="field" style="margin-bottom:0.85rem;">
            <label style="display:flex;align-items:center;gap:0.5rem;cursor:pointer;">
              <input type="checkbox" id="f-draft" /> 임시저장 (블로그에 숨기기)
            </label>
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
          <div class="field" style="margin-top:1.25rem;margin-bottom:0;border-top:1px solid var(--line);padding-top:1.1rem;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.55rem;gap:0.5rem;flex-wrap:wrap;">
              <label style="margin:0;">QUICK PICK — 상황별 한눈에 추천 (최대 3개 직접 수정/삭제/추가)</label>
              <button type="button" class="btn" id="add-pick-row-btn" style="padding:0.28rem 0.65rem;font-size:0.8rem;">+ 추천 추가</button>
            </div>
            <div id="picks-editor-list" style="display:grid;gap:0.5rem;"></div>
          </div>
          <div class="field" style="margin-top:1.25rem;margin-bottom:0;border-top:1px solid var(--line);padding-top:1.1rem;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.55rem;gap:0.5rem;flex-wrap:wrap;">
              <label style="margin:0;">30초 핵심 요약 인포그래픽 (막대그래프 · 핵심 장점 · 주의할 점)</label>
              <button type="button" class="btn" id="add-metric-row-btn" style="padding:0.28rem 0.65rem;font-size:0.8rem;">+ 그래프 항목 추가</button>
            </div>
            <div id="metrics-editor-list" style="display:grid;gap:0.45rem;margin-bottom:0.75rem;"></div>
            <div class="field-grid" style="margin-bottom:0;">
              <div class="field" style="margin-bottom:0;"><label for="f-info-pros">핵심 장점 (한 줄에 하나씩, 최대 3개)</label><textarea id="f-info-pros" rows="3" placeholder="장점 1&#10;장점 2&#10;장점 3"></textarea></div>
              <div class="field" style="margin-bottom:0;"><label for="f-info-cons">주의할 점 · 한계 (한 줄에 하나씩, 최대 3개)</label><textarea id="f-info-cons" rows="3" placeholder="주의할 점 1&#10;주의할 점 2&#10;주의할 점 3"></textarea></div>
            </div>
          </div>
          <div class="field" style="margin-top:1.25rem;margin-bottom:0;border-top:1px solid var(--line);padding-top:1.1rem;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.55rem;gap:0.5rem;flex-wrap:wrap;">
              <label style="margin:0;">자주 묻는 질문 (FAQ — 질문·답변 직접 수정, 삭제, 추가 가능)</label>
              <button type="button" class="btn" id="add-faq-row-btn" style="padding:0.28rem 0.65rem;font-size:0.8rem;">+ 질문 추가</button>
            </div>
            <div id="faq-editor-list" style="display:grid;gap:0.65rem;"></div>
          </div>
          <div class="field" style="margin-top:1.25rem;margin-bottom:0;border-top:1px solid var(--line);padding-top:1.1rem;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.55rem;gap:0.5rem;flex-wrap:wrap;">
              <label style="margin:0;">참고 자료 및 출처 (제목·URL 직접 수정, 삭제, 추가 가능)</label>
              <button type="button" class="btn" id="add-source-row-btn" style="padding:0.28rem 0.65rem;font-size:0.8rem;">+ 출처 추가</button>
            </div>
            <div id="sources-editor-list" style="display:grid;gap:0.5rem;"></div>
          </div>
        </div>
      </section>

      <section class="panel" id="panel-ai">
        <div class="page-head"><h1 class="page-title">AI 자동 작성</h1></div>
        <div class="card">
          <div class="field-grid">
            <div class="field"><label for="ai-topic">작성할 주제</label><input type="text" id="ai-topic" placeholder="비워두면 대기 목록에서 자동 선택" /></div>
            <div class="field"><label for="ai-category">카테고리</label><select id="ai-category"></select></div>
          </div>
          <div class="field">
            <label for="ai-notes">참고 메모 / 뉴스 기사 붙여넣기 (선택 — 최신 출시·신제품은 여기에 기사나 핵심 내용을 붙여넣으면 정확도가 높아집니다)</label>
            <textarea id="ai-notes" rows="4" placeholder="예: 최신 뉴스 기사 내용, 공식 발표 스펙, 꼭 다루고 싶은 장단점을 붙여넣어 주세요. 비워두면 AI가 실시간 구글 검색으로 자동 조사합니다."></textarea>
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

      <section class="panel" id="panel-categories">
        <div class="page-head"><h1 class="page-title">카테고리 관리</h1></div>
        <div class="card">
          <p style="margin-top:0;color:var(--muted);font-size:0.9rem;">등록된 카테고리가 글 수정 및 AI 자동 작성 드롭다운 목록에 나타납니다.</p>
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

      <section class="panel" id="panel-inquiries">
        <div class="page-head"><h1 class="page-title">문의 · 방명록 관리</h1></div>
        <div id="admin-inquiries-list" style="display:grid;gap:1rem;"></div>
      </section>

      <section class="panel" id="panel-deploy">
        <div class="page-head"><h1 class="page-title">자동 예약 설정</h1></div>
        <div class="card">
          <strong style="font-size:1.05rem;">자동 예약 작성 스케줄 (GitHub Actions)</strong>
          <p style="margin:0.35rem 0 1rem;color:var(--muted);font-size:0.9rem;">
            설정한 요일과 시간마다 GitHub가 자동으로 새 글을 작성해 블로그에 올립니다. (저장 시 약 1분 내 반영)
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
              <div class="field" style="margin-bottom:0;"><label for="schedule-hour">실행 시간 (한국시간)</label><select id="schedule-hour"></select></div>
              <div class="field" style="margin-bottom:0;"><label for="schedule-minute">분</label><select id="schedule-minute"><option value="0">00분</option><option value="30">30분</option></select></div>
            </div>
          </div>
          <p id="schedule-summary" style="margin:1rem 0;font-size:0.88rem;font-weight:600;color:var(--accent);"></p>
          <button type="button" class="btn btn-primary" id="save-schedule-btn">예약 설정 저장</button>
        </div>

        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.85rem;">
            <strong style="font-size:1.05rem;">최근 자동 발행 실행 상태</strong>
            <div style="display:flex;gap:0.45rem;">
              <button type="button" class="btn" id="refresh-runs-btn">상태 새로고침</button>
              <button type="button" class="btn btn-accent" id="trigger-run-btn">지금 즉시 테스트 실행</button>
            </div>
          </div>
          <p style="margin:0 0 0.85rem;color:var(--muted);font-size:0.86rem;">
            GitHub 정각 혼잡을 피하기 위해 선택한 시각에서 +7분에 시작되며, 약 1~2분 내 자동 작성·발행됩니다.
          </p>
          <table class="table-list">
            <thead><tr><th>상태</th><th>실행 방식</th><th>시작 시각 (한국시간)</th><th style="text-align:right;">상세</th></tr></thead>
            <tbody id="runs-tbody"><tr><td colspan="4" style="color:var(--muted);text-align:center;">불러오는 중...</td></tr></tbody>
          </table>
        </div>
      </section>

      <section class="panel" id="panel-ads">
        <div class="page-head"><h1 class="page-title">광고 (Google AdSense) 설정</h1></div>
        <div class="card">
          <p style="margin-top:0;color:var(--muted);font-size:0.92rem;">
            승인 전에는 <strong>숨김</strong> 상태로 두세요. 승인 후 발급받은 ID를 입력하고 저장하면 약 1분 뒤 실제 블로그에 광고가 표시됩니다.
          </p>
          <div class="field"><label for="ads-id">애드센스 퍼블리셔 ID (예: ca-pub-1234567890123456)</label><input type="text" id="ads-id" placeholder="ca-pub-..." /></div>
          <div class="field">
            <label style="display:flex;align-items:center;gap:0.5rem;cursor:pointer;">
              <input type="checkbox" id="ads-enabled" /> 블로그에 광고 표시하기 (체크 해제 시 완전 숨김)
            </label>
          </div>
          <button type="button" class="btn btn-primary" id="save-ads-btn">광고 설정 저장</button>
        </div>
      </section>

      <section class="panel" id="panel-settings">
        <div class="page-head"><h1 class="page-title">블로그 기본 설정</h1></div>
        <div class="card">
          <div class="field"><label for="site-title">블로그 이름</label><input type="text" id="site-title" /></div>
          <div class="field"><label for="site-desc">블로그 한 줄 소개</label><input type="text" id="site-desc" /></div>
          <div class="field"><label for="site-author">작성자 이름</label><input type="text" id="site-author" /></div>
          <div style="border-top:1px solid var(--line);margin:1.25rem 0 1rem;padding-top:1rem;">
            <strong style="font-size:0.95rem;">구글 · 네이버 검색 등록 (소유권 인증)</strong>
            <p style="margin:0.25rem 0 0.85rem;font-size:0.84rem;color:var(--muted);">
              구글 서치콘솔·네이버 서치어드바이저에서 받은 HTML 메타 태그 통째로 또는 content 코드만 붙여넣으세요. (사이트맵: <code>/sitemap-index.xml</code>, RSS: <code>/rss.xml</code>)
            </p>
            <div class="field"><label for="site-google-verify">구글 서치콘솔 인증 코드 (google-site-verification)</label><input type="text" id="site-google-verify" placeholder="예: abc123... 또는 <meta name=...>" /></div>
            <div class="field"><label for="site-naver-verify">네이버 서치어드바이저 인증 코드 (naver-site-verification)</label><input type="text" id="site-naver-verify" placeholder="예: 1234abcd... 또는 <meta name=...>" /></div>
          </div>
          <button type="button" class="btn btn-primary" id="save-site-btn">설정 저장</button>
        </div>
      </section>
    </main>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    const API = '/api/admin';
    let posts = [];
    let categories = [];
    let statsMap = {};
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

    function renderMarkdownPreview(md) {
      const lines = String(md || '').split(/\\r?\\n/);
      let html = '', inUl = false, inTable = false;
      const inlineFmt = (s) => escapeHtml(s)
        .replace(/!\\[([^\\]]*)\\]\\(([^)]+)\\)/g, '<img src="$2" alt="$1" style="max-width:100%;border-radius:8px;margin:0.75rem 0;border:1px solid #e4e4e7;" />')
        .replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>')
        .replace(/\`([^\`]+)\`/g, '<code>$1</code>')
        .replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, '<a href="$2" target="_blank">$1</a>');
      const closeLists = () => {
        if (inUl) { html += '</ul>'; inUl = false; }
        if (inTable) { html += '</tbody></table>'; inTable = false; }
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
          } else {
            html += '<tr>' + cells.map((c) => '<td>' + inlineFmt(c) + '</td>').join('') + '</tr>';
          }
          continue;
        }
        if (inTable) { html += '</tbody></table>'; inTable = false; }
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

    function updatePreview() { el('f-preview').innerHTML = renderMarkdownPreview(el('f-body').value); }

    function switchTab(tab) {
      document.querySelectorAll('.nav-btn').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-tab') === tab || (tab === 'editor' && b.getAttribute('data-tab') === 'posts'));
      });
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      const target = el('panel-' + tab);
      if (target) target.classList.add('active');
      if (tab === 'posts' || tab === 'editor') el('sidebar-cat-list').classList.add('open');
      if (tab === 'deploy') loadSchedule();
    }

    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-tab');
        if (tab === 'posts') {
          if (el('panel-posts').classList.contains('active')) { el('sidebar-cat-list').classList.toggle('open'); return; }
          selectedCategory = '전체';
          renderSidebarCategories();
          renderPostsTable();
        }
        switchTab(tab);
      });
    });

    function renderSidebarCategories() {
      const counts = new Map();
      for (const p of posts) { const c = p.category || '기타'; counts.set(c, (counts.get(c) || 0) + 1); }
      const list = [['전체', posts.length], ...counts.entries()];
      el('sidebar-cat-list').innerHTML = list.map(([cat, cnt]) =>
        '<button type="button" class="sub-nav-btn ' + (selectedCategory === cat ? 'active' : '') + '" data-cat="' + escapeHtml(cat) + '">' +
        '<span>' + escapeHtml(cat) + '</span><span style="font-size:0.74rem;opacity:0.75;">' + cnt + '</span></button>'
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
        if (selectedCategory !== '전체' && p.category !== selectedCategory) return false;
        if (!q) return true;
        return (p.title || '').toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q) || (p.body || '').toLowerCase().includes(q);
      });
      el('posts-page-title').textContent = selectedCategory === '전체' ? '글 관리' : '글 관리 · ' + selectedCategory;
      el('posts-filter-count').textContent = filtered.length + '개의 글';
      if (filtered.length === 0) {
        el('posts-tbody').innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:2rem;">검색 결과가 없습니다.</td></tr>';
        return;
      }
      el('posts-tbody').innerHTML = filtered.map((p) =>
        '<tr><td><strong>' + escapeHtml(p.title) + '</strong></td><td>' + escapeHtml(p.category) + '</td><td>' + escapeHtml(p.pubDate) + '</td>' +
        '<td><span class="badge ' + (p.draft ? 'badge-draft' : 'badge-pub') + '">' + (p.draft ? '임시저장' : '발행됨') + '</span></td>' +
        '<td style="text-align:right;white-space:nowrap;"><button class="btn" onclick="openEditor(\\'' + escapeHtml(p.file) + '\\')">수정</button> ' +
        '<button class="btn btn-danger" onclick="deletePost(\\'' + escapeHtml(p.file) + '\\')">삭제</button></td></tr>'
      ).join('');
    }

    async function apiJson(url, opts) {
      const res = await fetch(API + url, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '요청 실패');
      return data;
    }

    async function loadCategories() {
      categories = await apiJson('/categories');
      const optsHtml = categories.map((c) => '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '</option>').join('');
      el('f-category').innerHTML = optsHtml;
      el('ai-category').innerHTML = optsHtml;
      el('new-topic-cat').innerHTML = optsHtml;
      el('cat-manage-tbody').innerHTML = categories.map((c) =>
        '<tr><td><strong>' + escapeHtml(c) + '</strong></td><td style="text-align:right;"><button class="btn btn-danger" onclick="deleteCategory(\\'' + escapeHtml(c) + '\\')">삭제</button></td></tr>'
      ).join('');
    }

    el('add-cat-btn').onclick = async () => {
      const name = el('new-cat-name').value.trim();
      if (!name) return;
      try {
        await apiJson('/categories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
        el('new-cat-name').value = '';
        await loadCategories();
        toast('카테고리가 추가되었습니다.');
      } catch (e) { toast(e.message, true); }
    };

    window.deleteCategory = async (name) => {
      if (!confirm('"' + name + '" 카테고리를 삭제할까요?')) return;
      try {
        await apiJson('/categories?name=' + encodeURIComponent(name), { method: 'DELETE' });
        await loadCategories();
        toast('카테고리가 삭제되었습니다.');
      } catch (e) { toast(e.message, true); }
    };

    async function loadPosts() {
      const [postList, stats] = await Promise.all([
        apiJson('/posts'),
        apiJson('/stats').catch(() => ({})),
      ]);
      posts = postList;
      statsMap = stats || {};
      el('nav-post-count').textContent = posts.length;
      el('stat-total').textContent = posts.length;

      let totalViews = 0;
      let totalSearch = 0;
      for (const p of posts) {
        const st = statsMap[p.slug] || { views: 0, google: 0, naver: 0, otherSearch: 0 };
        totalViews += st.views || 0;
        totalSearch += (st.google || 0) + (st.naver || 0) + (st.otherSearch || 0);
      }
      el('stat-views').textContent = totalViews.toLocaleString();
      el('stat-search').textContent = totalSearch.toLocaleString();

      const ranked = [...posts].sort((a, b) => {
        const aS = statsMap[a.slug] || {};
        const bS = statsMap[b.slug] || {};
        return ((bS.views || 0) - (aS.views || 0));
      });

      el('dash-recent-tbody').innerHTML = ranked.slice(0, 6).map((p) => {
        const st = statsMap[p.slug] || { views: 0, google: 0, naver: 0, otherSearch: 0 };
        const searchSum = (st.google || 0) + (st.naver || 0) + (st.otherSearch || 0);
        return '<tr><td><strong>' + escapeHtml(p.title) + '</strong></td><td>' + escapeHtml(p.category) + '</td>' +
          '<td><strong>' + (st.views || 0) + '</strong></td>' +
          '<td>' + searchSum + ' <span style="font-size:0.78rem;color:var(--muted);">(구글 ' + (st.google || 0) + ' · 네이버 ' + (st.naver || 0) + ')</span></td>' +
          '<td style="text-align:right;"><button class="btn" onclick="openEditor(\\'' + escapeHtml(p.file) + '\\')">수정</button></td></tr>';
      }).join('');
      renderSidebarCategories();
      renderPostsTable();

      const capturePosts = posts.filter((p) => Array.isArray(p.captureGuides) && p.captureGuides.length > 0).slice(0, 5);
      const capCard = el('dash-capture-card');
      const capList = el('dash-capture-list');
      if (capCard && capList) {
        if (capturePosts.length === 0) {
          capCard.style.display = 'none';
        } else {
          capCard.style.display = 'block';
          capList.innerHTML = capturePosts.map((p) =>
            '<div style="border:1px solid var(--line);border-radius:9px;padding:0.85rem 1rem;background:#fafaf9;">' +
              '<div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;margin-bottom:0.45rem;">' +
                '<strong>' + escapeHtml(p.title) + '</strong>' +
                '<button class="btn" style="padding:0.25rem 0.6rem;font-size:0.78rem;" onclick="openEditor(\\'' + escapeHtml(p.file) + '\\')">글 수정 →</button>' +
              '</div>' +
              p.captureGuides.map((g, i) =>
                '<div style="font-size:0.84rem;color:#3f3f46;padding:0.35rem 0;border-top:1px dashed var(--line);">' +
                  '<strong>캡처 ' + (i + 1) + ':</strong> <a href="' + escapeHtml(g.url) + '" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600;">' + escapeHtml(g.url) + ' ↗</a><br/>' +
                  '• 찍을 위치: ' + escapeHtml(g.area) + '<br/>' +
                  '• 넣을 소제목 아래: <b>' + escapeHtml(g.insertAfterHeading) + '</b> · 파일명: <code>' + escapeHtml(g.filename) + '</code>' +
                '</div>'
              ).join('') +
            '</div>'
          ).join('');
        }
      }
    }

    el('posts-search').addEventListener('input', (e) => { searchQuery = e.target.value; renderPostsTable(); });

    window.openEditor = (file) => {
      const p = posts.find((x) => x.file === file);
      if (!p) return;
      currentFile = p.file;
      el('f-title').value = p.title;
      el('f-desc').value = p.description;
      const catSelect = el('f-category');
      if (p.category && !Array.from(catSelect.options).some((o) => o.value === p.category)) {
        const opt = document.createElement('option'); opt.value = p.category; opt.textContent = p.category; catSelect.appendChild(opt);
      }
      catSelect.value = p.category;
      el('f-date').value = p.pubDate;
      el('f-tags').value = (p.tags || []).join(', ');
      el('f-cover-nodes').value = (p.coverNodes || []).join(', ');
      el('f-draft').checked = p.draft;
      el('f-body').value = p.body;
      const srcBox = el('capture-sources-box');
      const srcLinks = el('capture-sources-links');
      const hasSources = Array.isArray(p.sources) && p.sources.length > 0;
      const hasGuides = Array.isArray(p.captureGuides) && p.captureGuides.length > 0;
      if (hasSources || hasGuides) {
        srcBox.style.display = 'block';
        let boxHtml = '';
        if (hasGuides) {
          boxHtml += '<div style="width:100%;display:grid;gap:0.4rem;margin-bottom:' + (hasSources ? '0.6rem' : '0') + ';">' +
            p.captureGuides.map((g, i) =>
              '<div style="background:#fff;border:1px solid #bfdbfe;border-radius:7px;padding:0.5rem 0.7rem;font-size:0.8rem;line-height:1.5;">' +
                '<strong>📸 추천 캡처 ' + (i + 1) + ':</strong> <a href="' + escapeHtml(g.url) + '" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:700;">' + escapeHtml(g.url) + ' ↗</a><br/>' +
                '찍을 영역: ' + escapeHtml(g.area) + ' · 위치: <b>' + escapeHtml(g.insertAfterHeading) + '</b> 아래 · 파일명: <code>' + escapeHtml(g.filename) + '</code>' +
              '</div>'
            ).join('') + '</div>';
        }
        if (hasSources) {
          boxHtml += p.sources.map((s) =>
            '<div style="display:inline-flex;align-items:center;gap:0.25rem;background:#fff;border:1px solid var(--line);border-radius:7px;padding:0.2rem 0.35rem;">' +
              '<a href="' + escapeHtml(s.url) + '" target="_blank" rel="noopener noreferrer" style="font-size:0.8rem;font-weight:600;color:var(--ink);padding:0.15rem 0.35rem;">' + escapeHtml(s.title) + ' ↗</a>' +
              '<button type="button" class="btn btn-accent" style="padding:0.2rem 0.5rem;font-size:0.75rem;" onclick="fetchOgImage(\\'' + escapeHtml(s.url) + '\\', \\'' + escapeHtml(s.title) + '\\', this)">+ 이미지 가져오기</button>' +
            '</div>'
          ).join('');
        }
        srcLinks.innerHTML = boxHtml;
      } else {
        srcBox.style.display = 'none';
        srcLinks.innerHTML = '';
      }
      renderInfographicEditor(p.infographic || {});
      renderFaqEditor(Array.isArray(p.faq) ? p.faq : []);
      renderSourcesEditor(Array.isArray(p.sources) ? p.sources : []);
      updatePreview();
      switchTab('editor');
    };

    function renderInfographicEditor(info) {
      const picksBox = el('picks-editor-list');
      picksBox.innerHTML = '';
      const picks = Array.isArray(info?.picks) ? info.picks : [];
      if (picks.length === 0) {
        picksBox.innerHTML = '<div class="picks-empty" style="font-size:0.84rem;color:var(--muted);padding:0.3rem 0;">등록된 상황별 추천이 없습니다. "+ 추천 추가" 버튼으로 넣을 수 있습니다.</div>';
      } else {
        picks.forEach((pk) => appendPickRow(pk.audience || '', pk.recommendation || ''));
      }

      const metricsBox = el('metrics-editor-list');
      metricsBox.innerHTML = '';
      const metrics = Array.isArray(info?.metrics) ? info.metrics : [];
      if (metrics.length === 0) {
        metricsBox.innerHTML = '<div class="metrics-empty" style="font-size:0.84rem;color:var(--muted);padding:0.2rem 0;">등록된 그래프 항목이 없습니다.</div>';
      } else {
        metrics.forEach((m) => appendMetricRow(m.label || '', m.score ?? 80, m.value || ''));
      }

      el('f-info-pros').value = (Array.isArray(info?.pros) ? info.pros : []).join('\\n');
      el('f-info-cons').value = (Array.isArray(info?.cons) ? info.cons : []).join('\\n');
    }

    function appendPickRow(audience = '', recommendation = '') {
      const box = el('picks-editor-list');
      const empty = box.querySelector('.picks-empty');
      if (empty) empty.remove();
      const row = document.createElement('div');
      row.className = 'pick-edit-row';
      row.style.cssText = 'display:grid;grid-template-columns:1fr 1.6fr auto;gap:0.5rem;align-items:center;';
      row.innerHTML =
        '<input type="text" class="pk-aud" placeholder="대상/상황 (예: 1인 자취 가구)" value="' + escapeHtml(audience) + '" />' +
        '<input type="text" class="pk-rec" placeholder="추천 내용 한 줄 요약" value="' + escapeHtml(recommendation) + '" />' +
        '<button type="button" class="btn btn-danger" style="padding:0.45rem 0.7rem;white-space:nowrap;">삭제</button>';
      row.querySelector('button').onclick = () => {
        row.remove();
        if (box.querySelectorAll('.pick-edit-row').length === 0) {
          box.innerHTML = '<div class="picks-empty" style="font-size:0.84rem;color:var(--muted);padding:0.3rem 0;">등록된 상황별 추천이 없습니다. "+ 추천 추가" 버튼으로 넣을 수 있습니다.</div>';
        }
      };
      box.appendChild(row);
    }

    function appendMetricRow(label = '', score = 80, value = '') {
      const box = el('metrics-editor-list');
      const empty = box.querySelector('.metrics-empty');
      if (empty) empty.remove();
      const row = document.createElement('div');
      row.className = 'metric-edit-row';
      row.style.cssText = 'display:grid;grid-template-columns:1fr 86px 1.2fr auto;gap:0.5rem;align-items:center;';
      row.innerHTML =
        '<input type="text" class="mt-lbl" placeholder="항목명 (예: 가성비)" value="' + escapeHtml(label) + '" />' +
        '<input type="text" class="mt-sc" placeholder="0~100" value="' + escapeHtml(String(score)) + '" />' +
        '<input type="text" class="mt-val" placeholder="요약값 (예: 월 1만원대)" value="' + escapeHtml(value) + '" />' +
        '<button type="button" class="btn btn-danger" style="padding:0.45rem 0.7rem;white-space:nowrap;">삭제</button>';
      row.querySelector('button').onclick = () => {
        row.remove();
        if (box.querySelectorAll('.metric-edit-row').length === 0) {
          box.innerHTML = '<div class="metrics-empty" style="font-size:0.84rem;color:var(--muted);padding:0.2rem 0;">등록된 그래프 항목이 없습니다.</div>';
        }
      };
      box.appendChild(row);
    }

    function collectInfographicFromEditor() {
      const picks = Array.from(el('picks-editor-list').querySelectorAll('.pick-edit-row'))
        .map((r) => ({ audience: r.querySelector('.pk-aud').value.trim(), recommendation: r.querySelector('.pk-rec').value.trim() }))
        .filter((p) => p.audience && p.recommendation)
        .slice(0, 3);
      const metrics = Array.from(el('metrics-editor-list').querySelectorAll('.metric-edit-row'))
        .map((r) => ({ label: r.querySelector('.mt-lbl').value.trim(), score: Number(r.querySelector('.mt-sc').value) || 70, value: r.querySelector('.mt-val').value.trim() }))
        .filter((m) => m.label)
        .slice(0, 4);
      const pros = el('f-info-pros').value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean).slice(0, 3);
      const cons = el('f-info-cons').value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean).slice(0, 3);
      return { metrics, pros, cons, picks };
    }

    el('add-pick-row-btn').onclick = () => appendPickRow('', '');
    el('add-metric-row-btn').onclick = () => appendMetricRow('', 80, '');

    function renderFaqEditor(list) {
      const box = el('faq-editor-list');
      box.innerHTML = '';
      if (!list || list.length === 0) {
        box.innerHTML = '<div class="faq-empty" style="font-size:0.84rem;color:var(--muted);padding:0.4rem 0;">등록된 자주 묻는 질문이 없습니다. 오른쪽 위 "+ 질문 추가" 버튼으로 넣을 수 있습니다.</div>';
        return;
      }
      list.forEach((item) => appendFaqRow(item.question || '', item.answer || ''));
    }

    function appendFaqRow(question = '', answer = '') {
      const box = el('faq-editor-list');
      const empty = box.querySelector('.faq-empty');
      if (empty) empty.remove();
      const row = document.createElement('div');
      row.className = 'faq-edit-row';
      row.style.cssText = 'background:#fafaf9;border:1px solid var(--line);border-radius:8px;padding:0.75rem;display:grid;gap:0.45rem;';
      row.innerHTML =
        '<div style="display:flex;gap:0.5rem;align-items:center;">' +
          '<input type="text" class="faq-q" placeholder="질문을 입력하세요 (예: 무료로 이용할 수 있나요?)" value="' + escapeHtml(question) + '" />' +
          '<button type="button" class="btn btn-danger" style="padding:0.45rem 0.7rem;white-space:nowrap;">삭제</button>' +
        '</div>' +
        '<textarea class="faq-a" rows="2" placeholder="답변을 입력하세요...">' + escapeHtml(answer) + '</textarea>';
      row.querySelector('button').onclick = () => {
        row.remove();
        if (box.querySelectorAll('.faq-edit-row').length === 0) renderFaqEditor([]);
      };
      box.appendChild(row);
    }

    function collectFaqFromEditor() {
      return Array.from(el('faq-editor-list').querySelectorAll('.faq-edit-row'))
        .map((row) => ({
          question: row.querySelector('.faq-q').value.trim(),
          answer: row.querySelector('.faq-a').value.trim(),
        }))
        .filter((q) => q.question && q.answer);
    }

    el('add-faq-row-btn').onclick = () => appendFaqRow('', '');

    function renderSourcesEditor(list) {
      const box = el('sources-editor-list');
      box.innerHTML = '';
      if (!list || list.length === 0) {
        box.innerHTML = '<div class="sources-empty" style="font-size:0.84rem;color:var(--muted);padding:0.4rem 0;">등록된 출처가 없습니다. 오른쪽 위 "+ 출처 추가" 버튼으로 넣을 수 있습니다.</div>';
        return;
      }
      list.forEach((s) => appendSourceRow(s.title || '', s.url || ''));
    }

    function appendSourceRow(title = '', url = '') {
      const box = el('sources-editor-list');
      const empty = box.querySelector('.sources-empty');
      if (empty) empty.remove();
      const row = document.createElement('div');
      row.className = 'source-edit-row';
      row.style.cssText = 'display:grid;grid-template-columns:1fr 1.3fr auto;gap:0.5rem;align-items:center;';
      row.innerHTML =
        '<input type="text" class="src-title" placeholder="출처 제목 (예: 공식 홈페이지)" value="' + escapeHtml(title) + '" />' +
        '<input type="text" class="src-url" placeholder="https://..." value="' + escapeHtml(url) + '" />' +
        '<button type="button" class="btn btn-danger" style="padding:0.45rem 0.7rem;white-space:nowrap;">삭제</button>';
      row.querySelector('button').onclick = () => {
        row.remove();
        if (box.querySelectorAll('.source-edit-row').length === 0) renderSourcesEditor([]);
      };
      box.appendChild(row);
    }

    function collectSourcesFromEditor() {
      return Array.from(el('sources-editor-list').querySelectorAll('.source-edit-row'))
        .map((row) => ({
          title: row.querySelector('.src-title').value.trim(),
          url: row.querySelector('.src-url').value.trim(),
        }))
        .filter((s) => /^https?:\\/\\//i.test(s.url));
    }

    el('add-source-row-btn').onclick = () => appendSourceRow('', '');

    window.fetchOgImage = async (pageUrl, hintTitle, btn) => {
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = '가져오는 중...';
      try {
        const res = await apiJson('/fetch-og-image', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: pageUrl }),
        });
        insertImageSmartly(el('f-body'), '![' + (hintTitle || '공식 참고 이미지') + '](' + res.url + ')', hintTitle);
        toast('해당 서비스 설명 위치에 이미지를 넣었습니다! 저장하시면 반영됩니다.');
      } catch (e) {
        toast(e.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    };

    function insertImageSmartly(textarea, imgMd, hintTitle = '') {
      const lines = textarea.value.split(/\\r?\\n/);

      // 1) 출처 제목(예: '캔바', '미리캔버스', 'Notion')과 일치하는 소제목(## 또는 ###) 바로 아래에 배치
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

      // 2) 일치하는 소제목이 없을 때: 첫 번째 이미지는 비교표 바로 아래에 배치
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

      // 3) 그 외에는 순서대로 ## 섹션 첫 문단 아래에 배치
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
      toast('이미지 업로드 중...');
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const base64 = String(reader.result || '').split(',')[1] || '';
          const ext = (file.type && file.type.split('/')[1]) || 'png';
          const res = await apiJson('/upload-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ base64, ext }),
          });
          insertImageSmartly(el('f-body'), '![공식 화면 참고 이미지](' + res.url + ')');
          toast('가장 알맞은 위치에 이미지가 자동 배치되었습니다! 저장하시면 반영됩니다.');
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
      try {
        await apiJson('/posts?file=' + encodeURIComponent(file), { method: 'DELETE' });
        await loadPosts();
        switchTab('posts');
        toast('삭제되었습니다. (약 1분 내 사이트 반영)');
      } catch (e) { toast(e.message, true); }
    };

    async function createNewBlankPost() {
      const slug = 'post-' + Date.now() + '.md';
      const today = new Date().toISOString().slice(0, 10);
      try {
        await apiJson('/posts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file: slug, title: '새 아티클 제목을 입력하세요', description: '글 요약 설명을 입력하세요.', category: categories[0] || 'AI 툴', pubDate: today, tags: ['가이드'], draft: true, body: '## 소제목\\n\\n여기에 본문을 작성하세요.' }),
        });
        await loadPosts();
        openEditor(slug);
        toast('새 임시저장 글이 만들어졌습니다.');
      } catch (e) { toast(e.message, true); }
    }

    async function saveCurrentPost() {
      if (!currentFile) return;
      const existing = posts.find((p) => p.file === currentFile);
      try {
        await apiJson('/posts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            file: currentFile, title: el('f-title').value, description: el('f-desc').value, category: el('f-category').value,
            pubDate: el('f-date').value, tags: el('f-tags').value.split(',').map((t) => t.trim()).filter(Boolean),
            coverNodes: el('f-cover-nodes').value.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 3),
            draft: el('f-draft').checked, extraYaml: existing ? existing.extraYaml : '', faq: collectFaqFromEditor(), sources: collectSourcesFromEditor(), infographic: collectInfographicFromEditor(), body: el('f-body').value,
          }),
        });
        await loadPosts();
        toast('저장 및 발행 요청 완료! 약 1분 뒤 블로그에 반영됩니다.');
      } catch (e) { toast(e.message, true); }
    }

    el('save-btn').onclick = saveCurrentPost;
    el('delete-btn').onclick = () => currentFile && deletePost(currentFile);
    el('dash-new-post').onclick = createNewBlankPost;
    el('posts-new-btn').onclick = createNewBlankPost;
    el('dash-go-ai').onclick = () => switchTab('ai');
    el('quick-ai-btn').onclick = () => switchTab('ai');
    el('logout-btn').onclick = async () => { await fetch(API + '/logout', { method: 'POST' }); location.reload(); };

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && el('panel-editor').classList.contains('active')) {
        e.preventDefault();
        saveCurrentPost();
      }
    });

    async function loadTopics() {
      const topics = await apiJson('/topics');
      const pending = topics
        .map((t, idx) => ({ ...t, idx }))
        .filter((t) => t.status !== 'done');
      if (pending.length === 0) {
        el('topics-tbody').innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:1.5rem;">대기 중인 주제가 없습니다. 위에서 추가하거나 "AI로 주제 5개 자동 채우기"를 눌러보세요.</td></tr>';
        return;
      }
      el('topics-tbody').innerHTML = pending.map((t) =>
        '<tr><td>' + escapeHtml(t.topic) + '</td><td>' + escapeHtml(t.category) + '</td>' +
        '<td><span class="badge badge-draft">대기 중</span></td>' +
        '<td style="text-align:right;"><button class="btn btn-danger" onclick="deleteTopic(' + t.idx + ')">삭제</button></td></tr>'
      ).join('');
    }

    window.deleteTopic = async (idx) => {
      try {
        await apiJson('/topics?index=' + idx, { method: 'DELETE' });
        await loadTopics();
        toast('주제가 삭제되었습니다.');
      } catch (e) { toast(e.message, true); }
    };

    el('clear-pending-topics-btn').onclick = async () => {
      if (!confirm('대기 중인 주제를 모두 비울까요? (이미 작성 완료된 기록은 유지됩니다)')) return;
      try {
        await apiJson('/topics?mode=pending', { method: 'DELETE' });
        await loadTopics();
        toast('대기 중인 주제를 모두 비웠습니다.');
      } catch (e) { toast(e.message, true); }
    };

    el('add-topic-btn').onclick = async () => {
      const topic = el('new-topic-input').value.trim();
      const category = el('new-topic-cat').value || 'AI 툴';
      if (!topic) return;
      try {
        await apiJson('/topics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic, category }) });
        el('new-topic-input').value = '';
        await loadTopics();
        toast('주제가 대기 목록에 추가되었습니다.');
      } catch (e) { toast(e.message, true); }
    };

    el('suggest-topics-btn').onclick = async () => {
      const btn = el('suggest-topics-btn');
      btn.disabled = true;
      btn.textContent = '주제 5개 찾는 중...';
      try {
        const res = await apiJson('/suggest-topics', { method: 'POST' });
        await loadTopics();
        toast('새로운 고단가 주제 ' + (res.addedCount || 5) + '개가 대기 목록에 추가되었습니다!');
      } catch (e) { toast(e.message, true); }
      finally {
        btn.disabled = false;
        btn.textContent = 'AI로 주제 5개 자동 채우기';
      }
    };

    el('run-ai-btn').onclick = async () => {
      el('run-ai-btn').disabled = true;
      el('run-ai-btn').textContent = 'AI가 작성 중... (10~15초)';
      try {
        const data = await apiJson('/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ topic: el('ai-topic').value.trim(), category: el('ai-category').value || 'AI 툴', draft: el('ai-draft').checked, notes: el('ai-notes').value.trim() }),
        });
        el('ai-topic').value = '';
        el('ai-notes').value = '';
        await loadPosts();
        await loadTopics();
        if (data.file) openEditor(data.file);
        toast('AI 새 글 생성 완료! (약 1분 내 사이트 반영)');
      } catch (e) { toast(e.message, true); }
      finally {
        el('run-ai-btn').disabled = false;
        el('run-ai-btn').textContent = 'AI로 새 글 생성하기';
      }
    };

    const dayNames = { 1: '월', 2: '화', 3: '수', 4: '목', 5: '금', 6: '토', 0: '일' };
    el('schedule-hour').innerHTML = Array.from({ length: 24 }, (_, h) => '<option value="' + h + '">' + String(h).padStart(2, '0') + '시</option>').join('');
    function getSelectedDays() { return Array.from(document.querySelectorAll('#day-pills .day-pill.selected')).map((b) => Number(b.getAttribute('data-day'))); }
    function updateScheduleSummary() {
      const enabled = el('schedule-enabled').checked;
      el('schedule-controls').style.opacity = enabled ? '1' : '0.45';
      el('schedule-controls').style.pointerEvents = enabled ? 'auto' : 'none';
      if (!enabled) { el('schedule-summary').textContent = '현재 설정: 자동 예약 꺼짐'; return; }
      const days = getSelectedDays();
      const dayText = days.length === 7 || days.length === 0 ? '매일' : '매주 ' + days.map((d) => dayNames[d]).join('·') + '요일';
      el('schedule-summary').textContent = '현재 설정: ' + dayText + ' ' + String(el('schedule-hour').value).padStart(2, '0') + ':' + String(el('schedule-minute').value).padStart(2, '0') + ' (+7분, 한국시간)에 자동 작성';
    }
    document.querySelectorAll('#day-pills .day-pill').forEach((btn) => { btn.addEventListener('click', () => { btn.classList.toggle('selected'); updateScheduleSummary(); }); });
    el('schedule-enabled').addEventListener('change', updateScheduleSummary);
    el('schedule-hour').addEventListener('change', updateScheduleSummary);
    el('schedule-minute').addEventListener('change', updateScheduleSummary);

    async function loadWorkflowRuns() {
      try {
        const data = await apiJson('/workflow-runs');
        const runs = data.runs || [];
        if (runs.length === 0) {
          el('runs-tbody').innerHTML = '<tr><td colspan="4" style="color:var(--muted);text-align:center;padding:1.25rem;">아직 실행 기록이 없습니다. 오른쪽 위 "지금 즉시 테스트 실행"으로 동작을 확인해 보세요.</td></tr>';
          return;
        }
        el('runs-tbody').innerHTML = runs.map((r) => {
          const isRunning = r.status === 'in_progress' || r.status === 'queued';
          const isOk = r.conclusion === 'success';
          const badgeClass = isRunning ? 'badge-draft' : isOk ? 'badge-pub' : 'badge-draft';
          const statusLabel = isRunning ? '진행 중 (대기/작성)' : isOk ? '발행 완료' : (r.conclusion || r.status);
          const evLabel = r.event === 'schedule' ? '자동 예약' : '수동 테스트';
          const dt = new Date(r.created_at).toLocaleString('ko-KR');
          return '<tr><td><span class="badge ' + badgeClass + '">' + escapeHtml(statusLabel) + '</span></td>' +
            '<td>' + escapeHtml(evLabel) + '</td><td>' + escapeHtml(dt) + '</td>' +
            '<td style="text-align:right;"><a href="' + escapeHtml(r.html_url) + '" target="_blank" class="btn" style="padding:0.2rem 0.55rem;font-size:0.78rem;">로그 보기 ↗</a></td></tr>';
        }).join('');
      } catch (e) {
        el('runs-tbody').innerHTML = '<tr><td colspan="4" style="color:#dc2626;text-align:center;">' + escapeHtml(e.message) + '</td></tr>';
      }
    }

    el('refresh-runs-btn').onclick = loadWorkflowRuns;
    el('trigger-run-btn').onclick = async () => {
      const btn = el('trigger-run-btn');
      btn.disabled = true;
      try {
        await apiJson('/workflow-trigger', { method: 'POST' });
        toast('자동 작성 테스트를 시작했습니다! 10초 뒤 상태 새로고침을 눌러 확인하세요.');
        setTimeout(loadWorkflowRuns, 4000);
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; }
    };

    async function loadSchedule() {
      const sch = await apiJson('/schedule');
      el('schedule-enabled').checked = Boolean(sch.enabled);
      el('schedule-hour').value = String(sch.hour ?? 9);
      el('schedule-minute').value = String(sch.minute ?? 0);
      const activeDays = new Set(Array.isArray(sch.days) ? sch.days.map(Number) : [1, 2, 3, 4, 5, 6, 0]);
      document.querySelectorAll('#day-pills .day-pill').forEach((b) => { b.classList.toggle('selected', activeDays.has(Number(b.getAttribute('data-day')))); });
      updateScheduleSummary();
      loadWorkflowRuns();
    }

    el('save-schedule-btn').onclick = async () => {
      const days = getSelectedDays();
      try {
        await apiJson('/schedule', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: el('schedule-enabled').checked, days: days.length ? days : [1,2,3,4,5,6,0], hour: Number(el('schedule-hour').value), minute: Number(el('schedule-minute').value) }),
        });
        toast('자동 예약 스케줄이 저장되었습니다.');
      } catch (e) { toast(e.message, true); }
    };

    async function loadSiteAndAds() {
      const cfg = await apiJson('/site');
      el('site-title').value = cfg.title || '';
      el('site-desc').value = cfg.description || '';
      el('site-author').value = cfg.author || '';
      el('site-google-verify').value = cfg.googleVerify || '';
      el('site-naver-verify').value = cfg.naverVerify || '';
      el('ads-id').value = cfg.adsenseId || '';
      el('ads-enabled').checked = Boolean(cfg.adsenseEnabled);
      const label = cfg.adsenseEnabled ? '표시 중' : '숨김';
      el('nav-ads-badge').textContent = label;
      el('stat-ads').textContent = label;
    }

    function extractMetaContent(v) {
      const s = String(v || '').trim();
      const m = s.match(/content\\s*=\\s*["']([^"']+)["']/i);
      return m ? m[1].trim() : s;
    }

    el('save-ads-btn').onclick = async () => {
      try {
        await apiJson('/site', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: el('site-title').value, description: el('site-desc').value, author: el('site-author').value,
            googleVerify: extractMetaContent(el('site-google-verify').value),
            naverVerify: extractMetaContent(el('site-naver-verify').value),
            adsenseId: el('ads-id').value.trim(), adsenseEnabled: el('ads-enabled').checked,
          }),
        });
        await loadSiteAndAds();
        toast('광고 설정이 저장되었습니다. (약 1분 내 반영)');
      } catch (e) { toast(e.message, true); }
    };

    el('save-site-btn').onclick = async () => {
      try {
        await apiJson('/site', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: el('site-title').value.trim(), description: el('site-desc').value.trim(), author: el('site-author').value.trim(),
            googleVerify: extractMetaContent(el('site-google-verify').value),
            naverVerify: extractMetaContent(el('site-naver-verify').value),
            adsenseId: el('ads-id').value.trim(), adsenseEnabled: el('ads-enabled').checked,
          }),
        });
        await loadSiteAndAds();
        toast('블로그 및 검색 인증 설정이 저장되었습니다. (약 1분 내 반영)');
      } catch (e) { toast(e.message, true); }
    };

    async function loadInquiries() {
      const list = await apiJson('/inquiries');
      el('nav-inq-count').textContent = list.length;
      const box = el('admin-inquiries-list');
      if (list.length === 0) {
        box.innerHTML = '<div class="card" style="color:var(--muted);">아직 접수된 문의나 방명록이 없습니다.</div>';
        return;
      }
      box.innerHTML = list.map((it) => {
        const dt = new Date(it.createdAt).toLocaleString('ko-KR');
        return '<div class="card">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;margin-bottom:0.5rem;flex-wrap:wrap;">' +
            '<div><strong>' + escapeHtml(it.name) + '</strong>' +
            (it.contact ? ' <span style="color:var(--muted);font-size:0.84rem;">(' + escapeHtml(it.contact) + ')</span>' : '') +
            (it.isPrivate ? ' <span class="badge badge-draft">비공개</span>' : ' <span class="badge badge-pub">공개</span>') +
            '</div>' +
            '<div style="display:flex;align-items:center;gap:0.5rem;">' +
              '<span style="font-size:0.8rem;color:var(--muted);">' + escapeHtml(dt) + '</span>' +
              '<button class="btn btn-danger" style="padding:0.25rem 0.6rem;font-size:0.78rem;" onclick="deleteInquiry(\\'' + escapeHtml(it.id) + '\\')">삭제</button>' +
            '</div>' +
          '</div>' +
          '<p style="margin:0 0 0.85rem;white-space:pre-wrap;">' + escapeHtml(it.message) + '</p>' +
          '<div style="display:flex;gap:0.5rem;">' +
            '<input type="text" id="reply-' + escapeHtml(it.id) + '" value="' + escapeHtml(it.reply || '') + '" placeholder="답변을 입력하세요..." />' +
            '<button class="btn btn-primary" style="white-space:nowrap;" onclick="saveInquiryReply(\\'' + escapeHtml(it.id) + '\\')">답변 저장</button>' +
          '</div>' +
        '</div>';
      }).join('');
    }

    window.saveInquiryReply = async (id) => {
      try {
        const reply = el('reply-' + id).value.trim();
        await apiJson('/inquiries/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, reply }),
        });
        await loadInquiries();
        toast('답변이 저장되었습니다.');
      } catch (e) { toast(e.message, true); }
    };

    window.deleteInquiry = async (id) => {
      if (!confirm('이 문의/방명록을 삭제할까요?')) return;
      try {
        await apiJson('/inquiries?id=' + encodeURIComponent(id), { method: 'DELETE' });
        await loadInquiries();
        toast('삭제되었습니다.');
      } catch (e) { toast(e.message, true); }
    };

    Promise.all([loadCategories().then(loadPosts), loadTopics(), loadSiteAndAds(), loadInquiries()]).catch((e) => toast(e.message, true));
  </script>
</body>
</html>`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === '/sitemap.xml') {
      return Response.redirect(new URL('/sitemap-index.xml', url.origin).toString(), 301);
    }

    if (pathname === '/api/track' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const slug = String(body.slug || '').trim();
      const ref = String(body.referrer || '').toLowerCase();
      if (!slug) return jsonResponse({ ok: false }, 400);

      const stats = await readStats(env);
      const cur = stats[slug] || { views: 0, google: 0, naver: 0, otherSearch: 0 };
      cur.views += 1;
      if (ref.includes('google.')) cur.google += 1;
      else if (ref.includes('naver.')) cur.naver += 1;
      else if (ref.includes('daum.') || ref.includes('bing.') || ref.includes('yahoo.') || ref.includes('duckduckgo.')) cur.otherSearch += 1;
      stats[slug] = cur;
      await writeStats(stats, env);
      return jsonResponse({ ok: true });
    }

    if (pathname === '/api/votes' && request.method === 'GET') {
      const votes = await readAllVotes(env);
      return jsonResponse(votes);
    }

    if (pathname === '/api/votes' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const slug = String(body.slug || '').trim();
      const action = body.action; // 'like' | 'dislike' | 'unlike' | 'undislike'
      const prev = body.prev; // 'like' | 'dislike' | null
      if (!slug) return jsonResponse({ error: 'Missing slug' }, 400);

      const votes = await readAllVotes(env);
      const cur = votes[slug] || { likes: 0, dislikes: 0 };

      if (prev === 'like' && cur.likes > 0) cur.likes -= 1;
      if (prev === 'dislike' && cur.dislikes > 0) cur.dislikes -= 1;
      if (action === 'like') cur.likes += 1;
      if (action === 'dislike') cur.dislikes += 1;

      votes[slug] = cur;
      await writeAllVotes(votes, env);
      return jsonResponse({ slug, ...cur });
    }

    if (pathname === '/api/inquiries' && request.method === 'GET') {
      const list = await readInquiries(env);
      const publicOnly = list
        .filter((it) => !it.isPrivate)
        .map(({ id, name, message, createdAt, reply }) => ({ id, name, message, createdAt, reply }));
      return jsonResponse(publicOnly);
    }

    if (pathname === '/api/inquiries' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));

      // 1) 허니팟(숨김 필드) 또는 2초 미만 초고속 전송 봇 차단
      if (body.hp || (typeof body.elapsedMs === 'number' && body.elapsedMs < 2000)) {
        return jsonResponse({ error: '자동 봇 요청으로 판단되어 차단되었습니다.' }, 403);
      }

      // 2) 동일 IP 단기 도배 차단 (60초 내 2회 제한)
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (env.BLOG_KV && ip !== 'unknown') {
        const rateKey = `rate_inq_${ip}`;
        const count = Number((await env.BLOG_KV.get(rateKey)) || 0);
        if (count >= 2) {
          return jsonResponse({ error: '잠시 후(1분 뒤)에 다시 작성해 주세요.' }, 429);
        }
        await env.BLOG_KV.put(rateKey, String(count + 1), { expirationTtl: 60 });
      }

      const name = String(body.name || '').trim().slice(0, 30);
      const contact = String(body.contact || '').trim().slice(0, 80);
      const message = String(body.message || '').trim().slice(0, 1000);
      const pin = String(body.pin || '');
      if (!name || !message || pin.length < 4) {
        return jsonResponse({ error: '이름, 내용, 비밀번호(4자 이상)를 입력해 주세요.' }, 400);
      }

      // 3) 광고성 URL 과다 포함 스팸 차단
      const urlCount = (message.match(/https?:\/\//gi) || []).length;
      if (urlCount >= 3) {
        return jsonResponse({ error: '스팸 방지를 위해 링크를 2개 이하로 줄여주세요.' }, 400);
      }

      const list = await readInquiries(env);
      const item = {
        id: String(Date.now()),
        name,
        contact,
        pinHash: await hashPin(pin),
        message,
        isPrivate: Boolean(body.isPrivate),
        createdAt: new Date().toISOString(),
        reply: '',
      };
      list.unshift(item);
      await writeInquiries(list.slice(0, 200), env);
      return jsonResponse({ ok: true });
    }

    if (pathname === '/api/inquiries' && request.method === 'DELETE') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id || '');
      const pin = String(body.pin || '');
      if (!id || !pin) return jsonResponse({ error: '비밀번호를 입력해 주세요.' }, 400);

      const list = await readInquiries(env);
      const target = list.find((it) => it.id === id);
      if (!target) return jsonResponse({ error: '글을 찾을 수 없습니다.' }, 404);
      if (!target.pinHash || target.pinHash !== (await hashPin(pin))) {
        return jsonResponse({ error: '비밀번호가 일치하지 않습니다.' }, 403);
      }
      await writeInquiries(list.filter((it) => it.id !== id), env);
      return jsonResponse({ ok: true });
    }

    if (pathname === '/admin' || pathname === '/admin/') {
      const token = getCookie(request, COOKIE_NAME);
      const authed = await verifyToken(token, env.ADMIN_PASSWORD);
      const html = authed ? ADMIN_HTML : LOGIN_HTML(Boolean(env.ADMIN_PASSWORD));
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Robots-Tag': 'noindex, nofollow',
          'Cache-Control': 'no-store',
        },
      });
    }

    if (pathname === '/api/admin/login' && request.method === 'POST') {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const failKey = `login_fail_${ip}`;
      if (env.BLOG_KV && ip !== 'unknown') {
        const fails = Number((await env.BLOG_KV.get(failKey)) || 0);
        if (fails >= 10) {
          return jsonResponse({ error: '로그인 시도 횟수가 초과되었습니다. 10분 후 다시 시도해 주세요.' }, 429);
        }
      }
      const body = await request.json().catch(() => ({}));
      if (!env.ADMIN_PASSWORD || !safeEqual(body.password, env.ADMIN_PASSWORD)) {
        if (env.BLOG_KV && ip !== 'unknown') {
          const fails = Number((await env.BLOG_KV.get(failKey)) || 0);
          await env.BLOG_KV.put(failKey, String(fails + 1), { expirationTtl: 600 });
        }
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      if (env.BLOG_KV && ip !== 'unknown') {
        await env.BLOG_KV.delete(failKey);
      }
      const exp = String(Date.now() + 7 * 24 * 60 * 60 * 1000);
      const token = await signToken(exp, env.ADMIN_PASSWORD);
      return jsonResponse({ ok: true }, 200, {
        'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`,
      });
    }

    if (pathname === '/api/admin/logout' && request.method === 'POST') {
      return jsonResponse({ ok: true }, 200, {
        'Set-Cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
      });
    }

    if (pathname.startsWith('/api/admin/')) {
      const token = getCookie(request, COOKIE_NAME);
      if (!(await verifyToken(token, env.ADMIN_PASSWORD))) {
        return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
      }

      try {
        if (pathname === '/api/admin/stats' && request.method === 'GET') {
          return jsonResponse(await readStats(env));
        }

        if (pathname === '/api/admin/posts' && request.method === 'GET') {
          return jsonResponse(await listBlogPosts(env));
        }

        if (pathname === '/api/admin/posts' && request.method === 'POST') {
          const body = await request.json();
          const safeFile = (body.file || `post-${Date.now()}.md`).split('/').pop();
          await ghPutFile(`src/content/blog/${safeFile}`, serializeMarkdown(body), `Update ${safeFile}`, env);
          return jsonResponse({ ok: true, file: safeFile });
        }

        if (pathname === '/api/admin/posts' && request.method === 'DELETE') {
          const file = (url.searchParams.get('file') || '').split('/').pop();
          if (!file) return jsonResponse({ error: 'Missing file' }, 400);
          await ghDeleteFile(`src/content/blog/${file}`, `Delete ${file}`, env);
          return jsonResponse({ ok: true });
        }

        if (pathname === '/api/admin/categories' && request.method === 'GET') {
          const f = await ghGetFile('scripts/categories.json', env);
          return jsonResponse(f ? JSON.parse(f.content) : []);
        }

        if (pathname === '/api/admin/categories' && request.method === 'POST') {
          const body = await request.json();
          const f = await ghGetFile('scripts/categories.json', env);
          const list = f ? JSON.parse(f.content) : [];
          if (body.name) list.push(body.name.trim());
          const unique = [...new Set(list.filter(Boolean))];
          await ghPutFile('scripts/categories.json', JSON.stringify(unique, null, 2) + '\n', 'Update categories', env, f?.sha);
          return jsonResponse(unique);
        }

        if (pathname === '/api/admin/categories' && request.method === 'DELETE') {
          const name = url.searchParams.get('name') || '';
          const f = await ghGetFile('scripts/categories.json', env);
          const list = (f ? JSON.parse(f.content) : []).filter((c) => c !== name);
          await ghPutFile('scripts/categories.json', JSON.stringify(list, null, 2) + '\n', 'Delete category', env, f?.sha);
          return jsonResponse(list);
        }

        if (pathname === '/api/admin/topics' && request.method === 'GET') {
          const f = await ghGetFile('scripts/topics.json', env);
          return jsonResponse(f ? JSON.parse(f.content) : []);
        }

        if (pathname === '/api/admin/topics' && request.method === 'POST') {
          const body = await request.json();
          const f = await ghGetFile('scripts/topics.json', env);
          const list = f ? JSON.parse(f.content) : [];
          list.push({ topic: body.topic, category: body.category || 'AI 툴', status: 'pending' });
          await ghPutFile('scripts/topics.json', JSON.stringify(list, null, 2) + '\n', 'Add topic', env, f?.sha);
          return jsonResponse({ ok: true });
        }

        if (pathname === '/api/admin/topics' && request.method === 'DELETE') {
          const mode = url.searchParams.get('mode');
          const idx = Number(url.searchParams.get('index'));
          const f = await ghGetFile('scripts/topics.json', env);
          let list = f ? JSON.parse(f.content) : [];
          if (mode === 'pending') {
            list = list.filter((t) => t.status !== 'pending');
          } else if (Number.isInteger(idx) && idx >= 0 && idx < list.length) {
            list.splice(idx, 1);
          }
          await ghPutFile('scripts/topics.json', JSON.stringify(list, null, 2) + '\n', 'Delete topic', env, f?.sha);
          return jsonResponse({ ok: true });
        }

        if (pathname === '/api/admin/generate' && request.method === 'POST') {
          const body = await request.json();
          return jsonResponse(await generatePostWithGemini(body, env));
        }

        if (pathname === '/api/admin/suggest-topics' && request.method === 'POST') {
          return jsonResponse(await suggestTopicsWithGemini(env));
        }

        if (pathname === '/api/admin/upload-image' && request.method === 'POST') {
          const body = await request.json();
          const ext = String(body.ext || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
          const filename = `img-${Date.now()}.${ext}`;
          const res = await ghFetch(`public/images/${filename}`, env, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: `Upload image ${filename}`,
              content: String(body.base64 || ''),
              branch: REPO_BRANCH,
            }),
          });
          if (!res.ok) throw new Error(`이미지 업로드 오류 (${res.status}): ${await res.text()}`);
          return jsonResponse({ ok: true, url: `/images/${filename}` });
        }

        if (pathname === '/api/admin/fetch-og-image' && request.method === 'POST') {
          const body = await request.json();
          const targetUrl = String(body.url || '').trim();
          if (!/^https?:\/\//i.test(targetUrl)) return jsonResponse({ error: '올바른 URL이 아닙니다.' }, 400);

          const pageRes = await fetch(targetUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ToolNoteBot/1.0)' },
          });
          if (!pageRes.ok) throw new Error(`공식 페이지를 열 수 없습니다 (${pageRes.status}). 직접 캡처해 주세요.`);
          const html = await pageRes.text();

          const ogMatch =
            html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i) ||
            html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i);
          if (!ogMatch || !ogMatch[1]) {
            throw new Error('이 페이지에는 공개 대표 이미지가 없습니다. 다른 링크를 눌러보시거나 직접 캡처해 주세요.');
          }

          const imgUrl = new URL(ogMatch[1].replace(/&amp;/g, '&'), targetUrl).toString();
          const imgRes = await fetch(imgUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ToolNoteBot/1.0)' },
          });
          if (!imgRes.ok) throw new Error('대표 이미지 다운로드가 차단되었습니다. 직접 캡처해 주세요.');

          const ct = (imgRes.headers.get('content-type') || 'image/png').toLowerCase();
          if (!ct.startsWith('image/')) throw new Error('이미지 파일 형식이 아닙니다.');
          const ext = ct.includes('jpeg') || ct.includes('jpg') ? 'jpg' : ct.includes('webp') ? 'webp' : 'png';
          const buf = new Uint8Array(await imgRes.arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          }
          const base64 = btoa(bin);
          const filename = `og-${Date.now()}.${ext}`;

          const ghRes = await ghFetch(`public/images/${filename}`, env, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: `Fetch official image ${filename}`,
              content: base64,
              branch: REPO_BRANCH,
            }),
          });
          if (!ghRes.ok) throw new Error(`이미지 저장 오류 (${ghRes.status})`);
          return jsonResponse({ ok: true, url: `/images/${filename}` });
        }

        if (pathname === '/api/admin/schedule' && request.method === 'GET') {
          const f = await ghGetFile('.github/workflows/auto-post.yml', env);
          const m = f?.content?.match(/#\s*kst-config:\s*(\{[^\n]+\})/);
          return jsonResponse(m ? JSON.parse(m[1]) : { enabled: true, days: [1, 2, 3, 4, 5, 6, 0], hour: 9, minute: 0 });
        }

        if (pathname === '/api/admin/schedule' && request.method === 'POST') {
          const body = await request.json();
          const config = {
            enabled: Boolean(body.enabled),
            days: Array.isArray(body.days) && body.days.length ? body.days.map(Number) : [1, 2, 3, 4, 5, 6, 0],
            hour: Number(body.hour ?? 9),
            minute: Number(body.minute ?? 0),
          };
          const cron = kstToUtcCron(config);
          const trigger = config.enabled
            ? `on:\n  schedule:\n    # kst-config: ${JSON.stringify(config)}\n    - cron: '${cron}'\n  workflow_dispatch:`
            : `on:\n  # kst-config: ${JSON.stringify(config)}\n  workflow_dispatch:`;
          const yml = `name: Auto Generate Blog Post\n\n${trigger}\n\npermissions:\n  contents: write\n\njobs:\n  generate-post:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Checkout repository\n        uses: actions/checkout@v4\n      - name: Setup Node.js\n        uses: actions/setup-node@v4\n        with:\n          node-version: '22'\n          cache: 'npm'\n      - name: Install dependencies (for OG thumbnail generation)\n        run: npm ci --no-audit --no-fund\n      - name: Generate new article with Gemini\n        env:\n          GEMINI_API_KEY: \${{ secrets.GEMINI_API_KEY }}\n          TAVILY_API_KEY: \${{ secrets.TAVILY_API_KEY }}\n          GEMINI_MODEL: gemini-3.5-flash\n        run: node scripts/generate-post.mjs\n      - name: Commit and push generated post\n        run: |\n          git config user.name "ToolNote Bot"\n          git config user.email "bot@users.noreply.github.com"\n          git add src/content/blog scripts/topics.json public/images/posts\n          git diff --cached --quiet || (git commit -m "Auto: generate new blog post" && git pull --rebase && git push)\n`;
          await ghPutFile('.github/workflows/auto-post.yml', yml, 'Update auto-post schedule', env);
          return jsonResponse(config);
        }

        if (pathname === '/api/admin/workflow-runs' && request.method === 'GET') {
          const res = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/actions/runs?per_page=5`, {
            headers: {
              Authorization: `Bearer ${env.GITHUB_TOKEN}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'ToolNote-Admin-Worker',
            },
          });
          if (!res.ok) throw new Error(`실행 기록 조회 실패 (${res.status})`);
          const data = await res.json();
          const runs = (data.workflow_runs || []).map((r) => ({
            id: r.id,
            status: r.status,
            conclusion: r.conclusion,
            event: r.event,
            created_at: r.created_at,
            html_url: r.html_url,
          }));
          return jsonResponse({ runs });
        }

        if (pathname === '/api/admin/workflow-trigger' && request.method === 'POST') {
          const res = await fetch(
            `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/actions/workflows/auto-post.yml/dispatches`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.GITHUB_TOKEN}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'ToolNote-Admin-Worker',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ ref: REPO_BRANCH }),
            }
          );
          if (!res.ok) throw new Error(`워크플로우 실행 실패 (${res.status}): ${await res.text()}`);
          return jsonResponse({ ok: true });
        }

        if (pathname === '/api/admin/inquiries' && request.method === 'GET') {
          return jsonResponse(await readInquiries(env));
        }

        if (pathname === '/api/admin/inquiries/reply' && request.method === 'POST') {
          const body = await request.json();
          const list = await readInquiries(env);
          const item = list.find((it) => it.id === body.id);
          if (item) item.reply = String(body.reply || '').trim();
          await writeInquiries(list, env);
          return jsonResponse({ ok: true });
        }

        if (pathname === '/api/admin/inquiries' && request.method === 'DELETE') {
          const id = url.searchParams.get('id') || '';
          const list = (await readInquiries(env)).filter((it) => it.id !== id);
          await writeInquiries(list, env);
          return jsonResponse({ ok: true });
        }

        if (pathname === '/api/admin/site' && request.method === 'GET') {
          const f = await ghGetFile('src/consts.ts', env);
          const raw = f?.content || '';
          const titleM = raw.match(/SITE_TITLE\s*=\s*(['"`])([\s\S]*?)\1/);
          const descM = raw.match(/SITE_DESCRIPTION\s*=\s*(['"`])([\s\S]*?)\1/);
          const authorM = raw.match(/SITE_AUTHOR\s*=\s*(['"`])([\s\S]*?)\1/);
          const adsIdM = raw.match(/ADSENSE_CLIENT_ID\s*=\s*[^'"`\n]*?(['"`])([\s\S]*?)\1/);
          const adsEnM = raw.match(/ADSENSE_ENABLED\s*=\s*(true|false)/);
          const gVerM = raw.match(/GOOGLE_SITE_VERIFICATION\s*=\s*(['"`])([\s\S]*?)\1/);
          const nVerM = raw.match(/NAVER_SITE_VERIFICATION\s*=\s*(['"`])([\s\S]*?)\1/);
          return jsonResponse({
            title: titleM ? titleM[2] : '툴노트 (ToolNote)',
            description: descM ? descM[2] : '',
            author: authorM ? authorM[2] : '툴노트 에디터',
            adsenseId: adsIdM ? adsIdM[2] : '',
            adsenseEnabled: adsEnM ? adsEnM[1] === 'true' : false,
            googleVerify: gVerM ? gVerM[2] : '',
            naverVerify: nVerM ? nVerM[2] : '',
          });
        }

        if (pathname === '/api/admin/site' && request.method === 'POST') {
          const body = await request.json();
          const adsId = String(body.adsenseId || '').trim();
          const adsEnabled = Boolean(body.adsenseEnabled && adsId);
          const gVer = String(body.googleVerify || '').trim();
          const nVer = String(body.naverVerify || '').trim();
          const ts = `export const SITE_TITLE = ${JSON.stringify(String(body.title || '툴노트 (ToolNote)'))};
export const SITE_DESCRIPTION = ${JSON.stringify(String(body.description || ''))};
export const SITE_AUTHOR = ${JSON.stringify(String(body.author || '툴노트 에디터'))};
export const SITE_LOCALE = 'ko_KR';
export const ADSENSE_CLIENT_ID = import.meta.env.PUBLIC_ADSENSE_ID || ${JSON.stringify(adsId)};
export const ADSENSE_ENABLED = ${adsEnabled ? 'true' : 'false'} && Boolean(ADSENSE_CLIENT_ID);
export const GOOGLE_SITE_VERIFICATION = ${JSON.stringify(gVer)};
export const NAVER_SITE_VERIFICATION = ${JSON.stringify(nVer)};
`;
          await ghPutFile('src/consts.ts', ts, 'Update site & AdSense config', env);
          return jsonResponse({ ok: true });
        }

        return jsonResponse({ error: 'Not Found' }, 404);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
