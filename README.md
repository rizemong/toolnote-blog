# 자동 작성 SEO 블로그 (`툴노트 (ToolNote)`)

서버비 0원(Astro 정적 블로그) + AI 자동 글 생성 파이프라인(`scripts/generate-post.mjs`)으로 구성된 테스트용 수익형 블로그입니다.

## 빠른 시작

### 1. 로컬 미리보기
```bash
npm run dev
```
브라우저에서 `http://localhost:4321`로 접속하면 블로그를 확인할 수 있습니다.

### 2. 자동 글 생성 테스트 (무료 Mock 모드)
API 키 없이도 글 생성 → Markdown 저장 → 사이트 반영 흐름을 바로 테스트할 수 있습니다.
```bash
npm run generate:mock
```

### 3. 실제 AI(Gemini 무료 티어)로 글 생성
1. [Google AI Studio](https://aistudio.google.com/apikey)에서 무료 API 키를 발급받습니다.
2. `.env.example`을 복사해 `.env` 파일을 만들고 `GEMINI_API_KEY`를 입력합니다.
3. 아래 명령어를 실행하면 `scripts/topics.json`에서 대기 중인 주제를 가져와 글을 생성합니다.
```bash
npm run generate
```

특정 주제로 바로 생성하거나 초안(`draft: true`)으로 저장하려면:
```bash
npm run generate -- --topic "원하는 주제" --category "AI 툴" --draft
```

## 무료 배포 및 애드센스 연동
1. GitHub 저장소에 코드를 올리고 **Cloudflare Pages**에 연결하면 무료로 호스팅됩니다.
2. `astro.config.mjs`의 `site`와 `public/robots.txt`의 Sitemap URL을 실제 도메인으로 변경하세요.
3. 애드센스 승인 후 `.env`의 `PUBLIC_ADSENSE_ID`에 `ca-pub-...` 값을 입력하면 본문 광고 슬롯이 활성화됩니다.
