---
title: "서버비 0원으로 개인 블로그 운영하는 법: Cloudflare Pages vs Vercel 비교"
description: "워드프레스 호스팅 비용 없이 무료로 개인 블로그를 배포할 수 있는 Cloudflare Pages와 Vercel의 차이점과 선택 기준을 정리했습니다."
pubDate: 2026-12-12
category: "클라우드 · 호스팅"
tags: ["Cloudflare", "Vercel", "무료호스팅", "Astro", "애드센스"]
faq:
  - question: "무료 호스팅으로 Google AdSense 승인이 가능한가요?"
    answer: "네, 가능합니다. 다만 기본 제공 서브도메인(.pages.dev, .vercel.app) 대신 개인 도메인(.com, .kr 등)을 연결해 신청하는 것이 승인 및 브랜딩에 유리합니다."
  - question: "트래픽이 갑자기 늘어나면 요금이 청구되나요?"
    answer: "Cloudflare Pages는 무료 플랜에서도 대역폭(Bandwidth) 제한이 없어 트래픽 폭증에 따른 요금 부담이 가장 적습니다."
---

개인 블로그를 시작할 때 매달 나가는 서버·호스팅 비용이 부담될 수 있습니다. Astro나 Next.js 같은 정적/모던 웹 프레임워크를 사용하면 **호스팅 비용 0원**으로도 빠르고 안정적인 블로그를 운영할 수 있습니다.

## Cloudflare Pages vs Vercel 핵심 비교

| 비교 항목 | Cloudflare Pages | Vercel |
| :--- | :--- | :--- |
| **무료 대역폭(트래픽)** | **무제한** | 월 100GB (Hobby 플랜) |
| **상업적(광고) 사용** | 무료 플랜 허용 | Hobby 플랜은 비상업용 원칙 |
| **빌드 및 배포 속도** | 빠름 | 매우 빠름 |
| **커스텀 도메인 연결** | 무료 (SSL 자동 적용) | 무료 (SSL 자동 적용) |
| **추천 대상** | **애드센스 수익형 정적 블로그** | Next.js 풀스택 사이드 프로젝트 |

## 수익형 블로그라면 어디가 더 유리할까?

**Google AdSense 등 광고 수익이 목적이라면 Cloudflare Pages가 더 유리합니다.**
* 무료 플랜에서도 **대역폭 무제한**을 제공하므로 방문자가 늘어나도 트래픽 비용 걱정이 없습니다.
* 상업적 이용 제한이 있는 타사 무료 호스팅과 달리, 정적 사이트 호스팅 규정이 깔끔합니다.

## 시작 전 체크리스트

1. GitHub 저장소에 블로그 코드(Markdown 포함)를 올립니다.
2. Cloudflare Pages에서 해당 GitHub 저장소를 연결합니다.
3. 새 글(`.md`)이 Push될 때마다 **1분 이내로 자동 빌드 및 배포**가 완료됩니다.
