// 병원 네이버 노출 분석기 — 의존성 없는 Node 18+ 단일 서버
// 실행: 같은 폴더의 .env 에 NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 을 넣고 node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// .env 읽기 (의존성 없이). 이미 설정된 환경변수가 있으면 그 값을 우선합니다.
(function loadDotEnv(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    if (process.env[m[1]] === undefined || process.env[m[1]] === '') process.env[m[1]] = v;
  }
})(path.join(__dirname, '.env'));

const PORT = process.env.PORT || 3000;
const ID = process.env.NAVER_CLIENT_ID;
const SECRET = process.env.NAVER_CLIENT_SECRET;
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';

const strip = (s = '') =>
  s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
const norm = (s = '') => strip(s).toLowerCase().replace(/[\s\-_·.()]/g, '');
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

// 리다이렉트를 직접 따라가며 거쳐 간 주소(chain)를 모두 기록합니다.
// (naver.me 단축링크는 map.naver.com/p/entry/place/ID → m.map.naver.com/appLink?pinId=ID 처럼 여러 번 바뀜)
async function getPage(url) {
  const chain = [url];
  for (let i = 0; i < 10; i++) {
    const get = () => fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko' }, redirect: 'manual', signal: AbortSignal.timeout(12000) });
    // 일시적인 연결 실패(fetch failed)는 한 번 더 시도
    let r;
    try { r = await get(); } catch { await new Promise((res) => setTimeout(res, 800)); r = await get(); }
    const loc = r.status >= 300 && r.status < 400 && r.headers.get('location');
    if (!loc) return { status: r.status, finalUrl: url, chain, html: await r.text() };
    url = new URL(loc, url).href;
    chain.push(url);
  }
  throw new Error('리다이렉트가 너무 많습니다: ' + url);
}

// 네이버 플레이스 페이지 가져오기
//  - 같은 병원은 하루 동안 저장해 두고 다시 쓰기 (같은 페이지를 자주 부르면 네이버가 429로 잠시 막음)
//  - 링크를 따라가며 이미 받은 플레이스 페이지가 있으면 그것을 씀 (요청 수 절반)
//  - 429면 잠깐 쉬었다가 2번 더 시도, 그래도 안 되면 null
const placeCache = new Map();
const PLACE_CACHE_MS = 24 * 3600e3;
const isPlaceHtml = (p) => p && p.status === 200 && /og:title/.test(p.html) && /"category"|keywordList|roadAddress/.test(p.html);
async function getPlacePage(placeId, already) {
  const c = placeCache.get(placeId);
  if (c && Date.now() - c.at < PLACE_CACHE_MS) return c.pg;
  let pg = already && /m\.place\.naver\.com/.test(already.finalUrl) && isPlaceHtml(already) ? already : null;
  for (let i = 0; !pg && i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1500 * i));
    try { const p = await getPage(`https://m.place.naver.com/place/${placeId}/home`); if (isPlaceHtml(p)) pg = p; else if (p.status !== 429) break; } catch { /* 다시 시도 */ }
  }
  if (pg) {
    placeCache.set(placeId, { pg: { html: pg.html, status: 200, finalUrl: pg.finalUrl, chain: pg.chain }, at: Date.now() });
    if (placeCache.size > 500) placeCache.delete(placeCache.keys().next().value);
  }
  return pg;
}

// 주소 목록에서 네이버 플레이스 번호 찾기 (경로 /place/123, /hospital/123 또는 ?pinId=, ?id=)
function findPlaceId(urls) {
  for (const u of urls) {
    const m = u.match(/\/(?:place|hospital|restaurant|hairshop|nailshop|accommodation)\/(\d{5,})/);
    if (m) return m[1];
    try {
      const q = new URL(u).searchParams;
      const v = q.get('pinId') || q.get('id');
      if (v && /^\d{5,}$/.test(v)) return v;
    } catch { /* 무시 */ }
  }
  for (const u of urls) { const m = u.match(/\/(\d{6,})(?:[/?#]|$)/); if (m) return m[1]; }
  return null;
}

const GENERIC_TITLES = /^(네이버\s*지도|네이버\s*플레이스|naver(\s*map)?|네이버)$/i;
const cleanPlaceTitle = (t = '') => {
  const s = t.replace(/\s*[:|-]\s*네이버.*$/, '').trim();
  return GENERIC_TITLES.test(s) ? '' : s;
};
// 주소에서 시 단위 지역명 뽑기. "전남광주 광산구 …" → 광주/광산구, "경기 성남시 분당구 …" → 성남/분당구, "서울 강남구 …" → 서울/강남구
const METROS = ['서울', '부산', '대구', '인천', '광주', '대전', '울산', '세종', '제주'];
function cityFromAddress(addr) {
  const t = String(addr).trim().split(/\s+/);
  const metro = METROS.find((m) => t[0] && t[0].includes(m));
  if (metro) return { city: metro, district: t.slice(1).find((x) => /[구군]$/.test(x)) || '' };
  const si = t.slice(1).find((x) => /시$/.test(x));
  if (si) return { city: si.replace(/시$/, ''), district: t.slice(2).find((x) => /[구군]$/.test(x)) || '' };
  const gun = t.slice(1).find((x) => /군$/.test(x));
  return { city: gun ? gun.replace(/군$/, '') : '', district: '' };
}

// 네이버 검색광고 API(키워드 도구)로 월간 검색량 조회 — .env에 키가 있을 때만
const AD = { customer: process.env.NAVER_AD_CUSTOMER_ID, key: process.env.NAVER_AD_API_KEY, secret: process.env.NAVER_AD_SECRET };
const AD_READY = !!(AD.customer && AD.key && AD.secret);
const qc = (v) => (typeof v === 'number' ? v : /</.test(String(v)) ? 5 : Number(v) || 0);
async function searchVolumes(seeds) {
  const out = {};
  const clean = [...new Set(seeds.map((s) => s.replace(/\s+/g, '')).filter(Boolean))];
  const seedSet = new Set(clean.map((s) => s.toUpperCase()));
  // 너무 빨리 연달아 부르면 429(요청 많음)가 나서 잠깐 쉬고 다시 시도
  const call = async (hints, tries = 3) => {
    try { return await call1(hints); } catch (e) {
      if (e.status === 429 && tries > 1) { await new Promise((r) => setTimeout(r, 1200)); return call(hints, tries - 1); }
      throw e;
    }
  };
  const call1 = async (hints) => {
    const uri = '/keywordstool';
    const ts = String(Date.now());
    const sig = crypto.createHmac('sha256', AD.secret).update(`${ts}.GET.${uri}`).digest('base64');
    const r = await fetch(`https://api.searchad.naver.com${uri}?hintKeywords=${encodeURIComponent(hints.join(','))}&showDetail=1`, {
      headers: { 'X-Timestamp': ts, 'X-API-KEY': AD.key, 'X-Customer': AD.customer, 'X-Signature': sig },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) throw Object.assign(new Error(`검색광고 API 오류 ${r.status}: ${(await r.text()).slice(0, 120)}`), { status: r.status });
    return (await r.json()).keywordList || [];
  };
  const one = async (i) => {
    const hints = clean.slice(i, i + 5);
    try { return await call(hints); } catch (e) {
      if (e.status !== 400 || hints.length === 1) { if (i === 0) throw e; return []; }
      // 한 묶음에 받아주지 않는 키워드가 섞여 있으면 하나씩 다시 시도
      const list = [];
      for (const h of hints) { try { list.push(...(await call([h]))); } catch { /* 그 키워드만 건너뜀 */ } }
      return list;
    }
  };
  // 5개씩 묶은 요청을 3묶음씩 동시에 보냄 (하나씩 보내면 서버가 멀리 있을 때 느림)
  const starts = [];
  for (let i = 0; i < clean.length; i += 5) starts.push(i);
  const lists = [];
  for (let g = 0; g < starts.length; g += 3) lists.push(...(await Promise.all(starts.slice(g, g + 3).map(one))));
  for (const list of lists) {
    for (const k of list) {
      const key = String(k.relKeyword).replace(/\s+/g, '').toUpperCase();
      const pc = qc(k.monthlyPcQcCnt), mo = qc(k.monthlyMobileQcCnt);
      out[key] = { keyword: k.relKeyword, pc, mobile: mo, total: pc + mo, related: !seedSet.has(key) };
    }
  }
  return out;
}

const jsonStr = (html, key) => {
  const m = html.match(new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`));
  if (!m) return '';
  try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
};

const meta = (html, key) => {
  const re = new RegExp(`<meta[^>]+(?:name|property)=["']${key}["'][^>]*>`, 'i');
  const tag = (html.match(re) || [''])[0];
  const c = tag.match(/content=["']([^"']*)["']/i);
  return c ? strip(c[1]) : '';
};

// 홈페이지 링크를 넣었을 때 병원 이름 추정용
function siteName(html) {
  const title = strip((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  return (meta(html, 'og:site_name') || meta(html, 'og:title') || title).split(/[|\-–·:]/)[0].trim();
}

// 홈페이지 안에 걸린 네이버 플레이스(지도) 링크 찾기
// 후보가 여럿이면 모두 돌려줌 (지도 좌표 링크 등 플레이스 번호가 없는 링크가 먼저 나올 수 있음)
function placeLinksIn(html) {
  const all = [...html.matchAll(/https?:\/\/(?:naver\.me\/[A-Za-z0-9]+|(?:m\.)?(?:map|place)\.naver\.com\/[^"'\s<>]*\d{5,}[^"'\s<>]*)/gi)].map((m) => m[0].replace(/&amp;/g, '&'));
  // 플레이스 번호가 바로 보이는 링크 → naver.me 짧은 링크 → 나머지 순
  const score = (u) => (findPlaceId([u]) && /\/(place|hospital)\/|[?&](id|pinId)=/.test(u) ? 0 : /naver\.me/.test(u) ? 1 : 2);
  return [...new Set(all)].sort((a, b) => score(a) - score(b)).slice(0, 5);
}
function placeLinkIn(html) { return placeLinksIn(html)[0] || null; }

// 기본값은 NAVER API HUB(네이버 클라우드). 예전 개발자센터 키는 NAVER_API_MODE=legacy
const LEGACY = process.env.NAVER_API_MODE === 'legacy';
// display=100으로 한 번에 받으면 정확도순 순서가 실제 검색 화면과 달라짐(예: 6위 글이 22위로 나옴).
// 50건씩 나눠 받으면 실제 순서와 같아서, 50건이 넘으면 나눠서 받아 이어 붙입니다.
const PAGE = 50;
async function naver(kind, query, display, sort = 'sim') {
  if (display <= PAGE || kind === 'local') return naverPage(kind, query, Math.min(display, kind === 'local' ? 5 : PAGE), sort, 1);
  // 1~50위와 51~100위를 동시에 받음 (결과가 50건 이하면 두 번째는 버림)
  const [first, restTry] = await Promise.all([
    naverPage(kind, query, PAGE, sort, 1),
    naverPage(kind, query, Math.min(display - PAGE, PAGE), sort, PAGE + 1).catch(() => null),
  ]);
  if (first.items.length < PAGE || first.total <= PAGE) return first;
  const rest = restTry || await naverPage(kind, query, Math.min(display - PAGE, PAGE), sort, PAGE + 1);
  return { ...first, display: first.items.length + rest.items.length, items: [...first.items, ...rest.items] };
}

// 요청이 몰리면 네이버가 429(Rate Limited)로 잠깐 거절함 → 조금 쉬었다가 최대 3번 다시 시도
async function naverPage(...args) {
  for (let i = 0; ; i++) {
    try { return await naverPage1(...args); } catch (e) {
      if (i < 3 && (e.status === 429 || /rate ?limit/i.test(e.message))) { await new Promise((r) => setTimeout(r, 700 * (i + 1))); continue; }
      throw e;
    }
  }
}
async function naverPage1(kind, query, display, sort, start) {
  const qs = `query=${encodeURIComponent(query)}&display=${display}&start=${start}${kind === 'local' || kind === 'webkr' ? '' : '&sort=' + sort}`;
  const url = LEGACY
    ? `https://openapi.naver.com/v1/search/${kind}.json?${qs}`
    : `https://naverapihub.apigw.ntruss.com/search/v1/${kind}?${qs}`;
  const headers = LEGACY
    ? { 'X-Naver-Client-Id': ID, 'X-Naver-Client-Secret': SECRET }
    : { 'X-NCP-APIGW-API-KEY-ID': ID, 'X-NCP-APIGW-API-KEY': SECRET };
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
  if (!r.ok) {
    const t = await r.text();
    let msg = t.slice(0, 120);
    try { msg = JSON.parse(t).error.message || msg; } catch { /* 원문 사용 */ }
    if (r.status === 401 && /활성화/.test(msg)) {
      const label = { cafearticle: '카페 검색', blog: '블로그 검색', local: '지역 검색', webkr: '웹문서 검색', kin: '지식iN 검색' }[kind] || kind;
      msg = `API HUB에서 ${label} API가 켜져 있지 않습니다. 네이버 클라우드 콘솔의 API HUB에서 이 애플리케이션에 ${label}을 추가하세요.`;
    }
    const e = new Error(msg); e.status = r.status; throw e;
  }
  return r.json();
}

// 병원 이름 언급 여부: 이름 앞에 다른 글자가 붙은 경우("청담비엘의원")는 다른 병원으로 봄. 이름 사이 띄어쓰기는 허용.
function nameMatcher(name) {
  const chars = [...strip(name).toLowerCase().replace(/\s+/g, '')].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!chars.length) return () => false;
  const re = new RegExp(`(^|[^가-힣a-z0-9])${chars.join('\\s*')}`, 'i');
  return (text) => re.test(strip(text).toLowerCase());
}

// 네이버 블로그 주소에서 블로그 아이디 뽑기 (blog.naver.com/아이디, PostView?blogId=아이디, 아이디만 입력)
function blogIdOf(u) {
  const s = String(u || '').trim();
  const m = s.match(/blogId=([A-Za-z0-9_-]+)/i) || s.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)/i) || s.match(/^([A-Za-z0-9_-]{3,})$/);
  return m && !/^(PostView|PostList|prologue)/i.test(m[1]) ? m[1].toLowerCase() : '';
}

// 키워드 검색 결과(정확도순) 안에서 내 병원 글이 몇 번째에 나오는지
// isMine(text, item) — 글 내용(이름 언급) 또는 글 자체(내 블로그 글)로 판단
function rankIn(items, isMine) {
  const hits = items.map((it, idx) => ({ it, rank: idx + 1 })).filter(({ it }) => isMine(it.title + ' ' + it.description, it));
  return {
    count: hits.length,
    inTop10: hits.filter((h) => h.rank <= 10).length,
    firstRank: hits[0] ? hits[0].rank : null,
    samples: hits.slice(0, 3).map(({ it, rank }) => ({ rank, title: strip(it.title), link: it.link, by: strip(it.bloggername || it.cafename || ''), date: it.postdate || '' })),
  };
}

// 콘텐츠 노출 점수: 상위 10위 안에 첫 노출이면 높게, 30위·100위 안이면 일부 점수
const contentPts = (r, max) => (!r || !r.firstRank ? 0 : r.firstRank <= 10 ? max * (1 - (r.firstRank - 1) * 0.06) : r.firstRank <= 30 ? max * 0.35 : max * 0.15);

// 키워드별 점수: 지도(플레이스) 순위 50 + 내 블로그 순위 50
const SCORE_MAX = { local: 50, blog: 50 };

// 블로그 이름이 병원 블로그처럼 보이는지 (예: 이름 "비엘의원", 지역 "광주" → "광주비엘성형외과" O, "청담비엘의원" X)
const NAME_SUFFIX = /(성형외과|피부과|치과|한의원|정형외과|안과|산부인과|이비인후과|내과|외과|의원|병원|클리닉)$/;
function ownBlogLike(name, region) {
  const core = norm(name).replace(NAME_SUFFIX, '');
  if (core.length < 2) return () => false;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^가-힣a-z0-9]|${region ? esc(norm(region)) : '(?!)'})${esc(core)}`, 'i');
  return (bloggerName) => re.test(norm(bloggerName));
}

// 주소 비교용 키: "전남광주 광산구 임방울대로 128 …" → "임방울대로128" (도로명 + 건물번호)
function addrKeyOf(addr) {
  const t = String(addr || '').trim().split(/\s+/);
  for (let i = 0; i < t.length - 1; i++) {
    if (/(로|길)$/.test(t[i]) && /^\d+(-\d+)?$/.test(t[i + 1])) return t[i] + t[i + 1];
  }
  return '';
}

// ── 진료과 관련 키워드 판별 ──
// 진료과별 이름(별칭)과 관련 시술·부위·증상 단어. 키워드가 이 단어를 포함해야 "진료 관련"으로 봄
const DEPTS = {
  정형외과: { names: ['정형외과'], terms: ['정형', '어깨', '무릎', '허리', '목디스크', '목통증', '거북목', '일자목', '디스크', '척추', '관절', '연골', '도수', '충격파', '오십견', '회전근개', '석회', '엘보', '손목', '발목', '족저근막', '족부', '골절', '인대', '반월상', '협착', '측만', '오다리', '평발', '무지외반', '통증', '물리치료', '신경차단', '프롤로', '비수술', '관절경', '골다공', '팔꿈치', '고관절', '방아쇠', '손가락', '근막', '스포츠손상', '인공관절', '퇴행성'] },
  성형외과: { names: ['성형외과'], terms: ['성형', '쌍수', '쌍꺼풀', '눈매', '트임', '눈밑', '눈꺼풀', '안검', '코끝', '매부리', '콧볼', '비중격', '가슴', '보형물', '지방흡입', '지방이식', '지방분해', '지방재배치', '흡입', '윤곽', '사각턱', '광대', '턱끝', '양악', '이마', '거상', '리프팅', '주름', '필러', '보톡스', '울쎄라', '써마지', '슈링크', '인모드', '온다', '티타늄', '스컬트라', '쥬베룩', '리쥬란', '세르프', '올리지오', '볼륨', '입술', '팔자', '재수술', '흉터', '이중턱', '복부', '허벅지', '팔뚝', '바디'] },
  피부과: { names: ['피부과'], terms: ['피부', '여드름', '흉터', '기미', '잡티', '레이저', '토닝', '제모', '점제거', '점빼', '사마귀', '아토피', '탈모', '보톡스', '필러', '리프팅', '울쎄라', '써마지', '슈링크', '인모드', '리쥬란', '모공', '홍조', '색소', '피코', '주름', '탄력', '물광', '스킨부스터', '두드러기', '건선', '습진', '무좀', '백반', '쥬베룩', '온다', '티타늄'] },
  치과: { names: ['치과'], terms: ['임플란트', '교정', '치아', '사랑니', '신경치료', '크라운', '라미네이트', '스케일링', '미백', '잇몸', '충치', '틀니', '덴탈'] },
  한의원: { names: ['한의원', '한방병원'], terms: ['한방', '추나', '약침', '한약', '공진단', '교통사고', '녹용', '봉침', '부항', '침치료', '경옥고'] },
  산부인과: { names: ['산부인과', '여성의원'], terms: ['임신', '출산', '분만', '산전', '자궁', '난소', '질염', '생리', '갱년기', '피임', '미레나', '난임', '시험관', '여성검진', '유방', '여성'] },
  안과: { names: ['안과'], terms: ['라식', '라섹', '스마일라식', '렌즈삽입', '백내장', '녹내장', '노안', '시력', '드림렌즈', '망막', '안구건조', '눈'] },
  이비인후과: { names: ['이비인후과'], terms: ['비염', '축농증', '코골이', '수면무호흡', '편도', '중이염', '이명', '어지럼', '비중격', '후각', '목소리'] },
  비뇨의학과: { names: ['비뇨의학과', '비뇨기과'], terms: ['비뇨', '전립선', '정관', '포경', '요로', '방광', '남성', '발기', '조루', '요실금', '성병'] },
  신경외과: { names: ['신경외과'], terms: ['척추', '디스크', '허리', '목디스크', '두통', '협착', '비수술', '신경차단', '뇌', '통증'] },
  신경과: { names: ['신경과'], terms: ['두통', '편두통', '어지럼', '치매', '뇌', '손떨림', '수면', '마비', '저림'] },
  마취통증의학과: { names: ['마취통증의학과', '통증의학과', '통증클리닉'], terms: ['통증', '신경차단', '도수', '충격파', '대상포진', '디스크', '어깨', '무릎', '허리', '목디스크', '오십견'] },
  재활의학과: { names: ['재활의학과'], terms: ['재활', '도수', '물리치료', '충격파', '통증', '운동치료'] },
  외과: { names: ['외과'], terms: ['항문', '치질', '치핵', '탈장', '맹장', '충수', '하지정맥류', '정맥류', '담낭', '갑상선', '유방'] },
  내과: { names: ['내과'], terms: ['소화기', '호흡기', '순환기', '내시경','검진', '당뇨', '고혈압', '갑상선', '수액', '독감', '예방접종', '간수치', '지방간', '위염', '역류', '대장'] },
  소아청소년과: { names: ['소아청소년과', '소아과'], terms: ['소아', '아이', '아기', '영유아', '성장', '키성장', '성조숙', '예방접종'] },
  정신건강의학과: { names: ['정신건강의학과', '정신과'], terms: ['정신', '우울', '불안', '공황', 'adhd', '불면', '상담', '수면'] },
  가정의학과: { names: ['가정의학과'], terms: ['가정의학', '검진', '비만', '수액', '예방접종'] },
};
// 다른 진료과·다른 종류 병원을 뜻하는 말 (내 진료과 이름이 아니면 이 말이 들어간 키워드는 뺌)
const OTHER_KINDS = [...new Set([...Object.values(DEPTS).flatMap((d) => d.names), '외과', '요양병원', '재활병원', '동물병원', '종합병원', '대학병원', '산후조리원', '피부관리', '검진센터', '한방'])].sort((a, b) => b.length - a.length);
const GENERIC = ['병원', '의원', '클리닉', '센터', '추천', '잘하는곳', '잘하는', '유명한', '전문의', '전문', '가격', '비용', '후기', '종합', '대학', '광역시', '수술', '치료'];

// ── 홈페이지 진료과목 읽기 ──
// 홈페이지 첫 화면의 메뉴 글자 중 진료과·시술 이름처럼 보이는 것만 뽑음 (예: 인공관절클리닉, 지방흡입, 가슴성형)
// 홈페이지 열기: 실패하면 http/https·www 바꿔서 다시 시도 (오래된 병원 홈페이지는 https 인증서가 틀리거나 느린 곳이 많음)
async function fetchHomepage(url) {
  const u = new URL(url);
  const host = u.hostname.replace(/^www\./, '');
  const tries = [...new Set([url, `http://${host}${u.pathname}`, `http://www.${host}${u.pathname}`, `https://www.${host}${u.pathname}`])];
  let last;
  for (const t of tries) {
    try { return await fetchHomepage1(t); } catch (e) { last = e; }
  }
  throw last;
}
async function fetchHomepage1(url) {
  const r = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36', 'Accept-Language': 'ko-KR,ko' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('홈페이지 응답 ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  let html = buf.toString('utf8');
  const cs = (html.match(/charset=["']?([\w-]+)/i) || [])[1] || '';
  if (/euc-kr|ks_c_5601|cp949/i.test(cs)) html = new TextDecoder('euc-kr').decode(buf);
  return html;
}
const DEPT_NAME_RE = /(의학과|외과|내과|부인과|인후과|피부과|안과|치과|신경과|한의원|소아과|비뇨기과)$/;
const MENU_SKIP = /인사말|소개|현황|조직|공지|소식|장비|위치|교통|오시는|찾아오|편의|층별|전화|주차|안내|발급|생활|비급여|상담|예약|문의|faq|뉴스|칼럼|정보|강좌|칭찬|건의|사진|채용|후기|이벤트|모델|로그인|회원|닫기|바로가기|개인정보|카카오|친구|더보기|위로|둘러보기|전후|블로그|인스타|유튜브|게시판|커뮤니티|진료시간|의료진|원장|english|가격|비용|지점|본점/i;
const TREAT_END_RE = /(클리닉|센터|성형|흡입|이식|리프팅|토닝|주사|수술|치료|교정|임플란트|검진|확대|축소|관리|레이저|제거)$/;
let ALL_TERMS = null;
function extractTreatments(html) {
  if (!ALL_TERMS) ALL_TERMS = [...new Set(Object.values(DEPTS).flatMap((d) => d.terms))].filter((t) => t.length >= 2);
  const out = new Map();
  for (const m of html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = m[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&amp;|&#\d+;/g, ' ').replace(/\s+/g, ' ').trim();
    if (label.length < 2 || label.length > 15 || /\d{2,}|\/|\.\./.test(label) || MENU_SKIP.test(label)) continue;
    const core = label.replace(/\s+/g, '').replace(/(클리닉|센터)$/, '').replace(/[^가-힣a-zA-Z0-9]/g, '');
    if (core.length < 2) continue;
    const isDept = DEPT_NAME_RE.test(core);
    const medical = isDept || TREAT_END_RE.test(label.replace(/\s+/g, '')) || ALL_TERMS.some((t) => core.includes(t));
    if (medical && !out.has(core)) out.set(core, { label, core, isDept });
  }
  return [...out.values()].slice(0, 30);
}

function deptOf(dept = '') {
  const d = norm(dept);
  let best = null, len = 0;
  for (const [key, v] of Object.entries(DEPTS)) for (const n of v.names) if (d.includes(norm(n)) && n.length > len) { best = key; len = n.length; }
  return best;
}

// keyword → 진료 관련이면 true
// 진료 관련 키워드 판별기. keyword → 'main'(주력 진료) | 'sub'(병원이 하지만 주력 아님) | null(관련 없음)
//  - 주력: 홈페이지 시술 메뉴 + 플레이스 대표키워드 + 플레이스 업종. 홈페이지 시술 메뉴가 없으면 업종의 일반 시술 단어도 주력
//  - 보조: 홈페이지에 있는 다른 진료과(종합병원의 내과·산부인과 등), 홈페이지에 없는 업종 일반 시술(성형외과의 쌍수 등)
//  - 제외: 다른 진료과, 지역+진료과 사이에 시술이 아닌 말이 낀 다른 병원 이름(광주에덴산부인과 등), 다른 동네
const SPECIALTY = ['시험관', '난임', '인공수정', '라식', '라섹', '스마일라식', '렌즈삽입', '양악', '윤곽', '사각턱', '광대', '모발이식', '인공관절', '관절경'];
const BROAD = ['성형', '수술', '치료', '관리', '클리닉', '센터', '시술', '지방', '피부', '얼굴', '바디'];
// 두 지점(경도, 위도) 사이 거리 km
const NEAR_KM = Number(process.env.NEAR_KM || 7);
function kmBetween([x1, y1], [x2, y2]) {
  const R = 6371, rad = Math.PI / 180;
  const a = Math.sin(((y2 - y1) * rad) / 2) ** 2 + Math.cos(y1 * rad) * Math.cos(y2 * rad) * Math.sin(((x2 - x1) * rad) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
// 동네 이름처럼 끝나는 말 (수완지구, 운남동, 송정역, 첨단지구 …)
const AREA_END_RE = /^[가-힣]{2,5}\d*(동|지구|역|읍|면|구)$/;
// 연관 키워드 전체에서 동네 이름의 앞부분을 모음 (예: "수완지구정형외과" → 수완 → "수완정형외과"도 동네 키워드로 인식)
function areaStemsFrom(keywords) {
  const out = new Set();
  for (const k of keywords) for (const m of norm(k).matchAll(/([가-힣]{2,4})(지구|역)/g)) out.add(m[1]);
  return out;
}

function makeRelevance({ region = '', district = '', dept = '', extra = [], depts = [], treatments = [], areas = [], areaStems = new Set() }) {
  const mainKey = deptOf(dept);
  const mainNames = mainKey ? [...DEPTS[mainKey].names] : dept ? [dept] : [];
  // 플레이스 대표키워드·직접 입력에 들어 있는 진료과도 주력으로 봄 (예: 업종은 신경외과인데 대표키워드가 "인천정형외과")
  for (const k of extra) { const key = deptOf(k); if (key && key !== mainKey) mainNames.push(...DEPTS[key].names); }
  const subNames = [], subTerms = [];
  for (const d of depts) {
    const key = deptOf(d);
    if (key && mainNames.includes(DEPTS[key].names[0])) continue;
    if (key) { subNames.push(...DEPTS[key].names); subTerms.push(...DEPTS[key].terms); } else subNames.push(d);
  }
  const places = [region, district, district && district.replace(/[구군시]$/, '')].filter((s) => s && s.length >= 2).map(norm);
  const allNames = [...new Set([...mainNames, ...subNames].map(norm))];
  const generic = GENERIC.map(norm);
  const strip2 = (s) => { for (const w of [...places, ...allNames, ...generic]) s = s.split(w).join(''); return s; };
  // 홈페이지 시술 메뉴 → 단어 (예: 가슴확대 → 가슴확대·가슴, 엉덩이성형 → 엉덩이, 기미토닝 → 기미·토닝)
  if (!ALL_TERMS) ALL_TERMS = [...new Set(Object.values(DEPTS).flatMap((d) => d.terms))].filter((t) => t.length >= 2);
  const treatTokens = [];
  // 메뉴 이름 안에 들어 있는 시술 종류 단어 (예: "벨로디2 리프팅" 안의 "리프팅")
  //  → 그 단어만 있는 키워드(광주리프팅)는 인정하지만, 다른 말이 붙은 다른 시술(광주실리프팅·광주온다리프팅)은 인정하지 않음
  const catOnly = new Set();
  for (const t of treatments) {
    const c = norm(t);
    treatTokens.push(c);
    const base = c.replace(TREAT_END_RE, '');
    if (base.length >= 2 && !BROAD.includes(base)) treatTokens.push(base);
    for (const v of ALL_TERMS) if (c.includes(norm(v)) && !BROAD.includes(v) && c !== norm(v)) { treatTokens.push(norm(v)); catOnly.add(norm(v)); }
  }
  for (const t of treatments) { const c = norm(t); catOnly.delete(c); catOnly.delete(c.replace(TREAT_END_RE, '')); } // 메뉴 이름 자체이면 넓게 인정
  const extraTokens = extra.map((k) => strip2(norm(k))).filter((s) => s.length >= 2);
  // 홈페이지에 시술 메뉴가 자세히(8개 이상) 있으면 업종 일반 시술 중 메뉴에 없는 것(성형외과의 쌍수 등)은 'extra'(뒤로 미룸)
  //  홈페이지 메뉴를 못 읽었어도 대표키워드에 시술이 2개 이상 있으면(지방흡입·지방이식·액취증 등) 그 시술이 주력이고,
  //  업종 일반 시술(성형외과의 쌍수·코성형·눈밑지방재배치 등)은 뒤로 미룸
  const detailedMenu = treatments.length >= 8 || (treatments.length < 3 && extra.map((k) => strip2(norm(k))).filter((s) => s.length >= 2).length >= 2);
  // 모든 병원이 하지는 않는 전문 진료(시험관·라식·양악 등)는 홈페이지 메뉴나 대표키워드에 있을 때만 인정
  const genericMain = mainKey ? DEPTS[mainKey].terms.map(norm).filter((t) => !SPECIALTY.includes(t)) : [];
  const mainTerms = new Set([...treatTokens, ...extraTokens, ...(detailedMenu ? [] : genericMain)].filter((s) => s.length >= 2));
  // 대표키워드·업종 일반 단어로도 들어 있으면 넓게 인정
  for (const t of [...extraTokens, ...(detailedMenu ? [] : genericMain)]) catOnly.delete(t);
  // 시술 종류 단어 하나가 붙은 말 조각이 메뉴와 맞는지: 그 단어만 있거나, 앞에 붙은 말도 메뉴 단어일 때만 (복부+리프팅 O, 실+리프팅 X)
  const fullTerms = [...mainTerms].filter((t) => !catOnly.has(t));
  const matchTerm = (ch, t) => {
    if (catOnly.has(t)) {
      if (ch === t) return true;
      if (!ch.includes(t)) return t.length >= 3 && t.includes(ch) && ch.length >= 2 && !BROAD.includes(ch);
      const rest = ch.split(t).filter(Boolean);
      return rest.every((r) => fullTerms.some((f) => f !== t && (r === f || r.includes(f) || (f.length >= 3 && f.includes(r) && r.length >= 2))));
    }
    return ch.includes(t) || (t.length >= 3 && t.includes(ch) && ch.length >= 2 && !BROAD.includes(ch));
  };
  // 다른 진료과에서 빌려온 메뉴(예: 안과 홈페이지의 "보톡스")는 주력이 아님:
  //  메뉴 이름 그대로(광주보톡스)만 맨 뒤에(extra), 앞뒤에 다른 말이 붙은 것(광주턱보톡스·승모근보톡스)은 뺌
  const mainKeys = [...new Set(mainNames.map((n) => deptOf(n)).filter(Boolean))];
  const borrowed = [];
  if (mainKeys.length) {
    const mainVocab = mainKeys.flatMap((k) => [...DEPTS[k].terms, ...DEPTS[k].names]).map(norm);
    const otherVocab = Object.entries(DEPTS).filter(([k]) => !mainKeys.includes(k)).flatMap(([, d]) => d.terms).map(norm).filter((t) => t.length >= 2);
    for (const t of new Set(treatTokens)) {
      if (t.length < 2 || extraTokens.includes(t)) continue;
      if (otherVocab.some((o) => t.includes(o)) && !mainVocab.some((m) => t.includes(m))) { borrowed.push(t); mainTerms.delete(t); }
    }
  }
  const subTermSet = new Set(subTerms.map(norm));
  // 한 글자 단어(안과의 "눈")는 너무 넓어서 제외 (광주눈썹문신이 안과 키워드로 잡히지 않게)
  const extraTermSet = new Set((detailedMenu ? genericMain : []).filter((t) => t.length >= 2));
  const kinds = [...new Set([...OTHER_KINDS.map(norm), ...allNames])].sort((a, b) => b.length - a.length);
  const mainNameSet = new Set(mainNames.map(norm));
  const ownAreas = [...new Set(areas.map(norm).filter((s) => s.length >= 2))].sort((a, b) => b.length - a.length);
  const regionN = region ? norm(region) : '';
  // 결과: { tier: 'main'|'sub'|'extra', local: 동네 키워드인지, newAreas: 병원 주소에 없는 동네 이름(가까운지 따로 확인) } 또는 null
  return (keyword) => {
    const full = norm(keyword);
    let k = full;
    let nameTier = null;
    for (const n of kinds) {
      if (!k.includes(n)) continue;
      if (!allNames.includes(n)) return null; // 다른 진료과
      nameTier = nameTier === 'main' || mainNameSet.has(n) ? 'main' : 'sub';
      k = k.split(n).join(' ');
    }
    let local = false;
    for (const a of ownAreas) if (k.includes(a)) { local = true; k = k.split(a).join(' '); }
    if (regionN) k = k.split(regionN).join(' ');
    for (const w of generic) k = k.split(w).join(' ');
    const chunks = k.split(/\s+/).filter(Boolean);
    if (!chunks.length) return nameTier ? { tier: nameTier, local, newAreas: [] } : null; // "광주정형외과", "광산구정형외과" 처럼 지역+진료과뿐
    // 남은 말 조각마다 시술 단어나 동네 이름이어야 함 (아니면 다른 병원 이름)
    const RANK = { main: 0, sub: 1, extra: 2 };
    let tier = nameTier || 'main';
    let hasTreat = !!nameTier;
    const newAreas = [];
    for (const ch of chunks) {
      if (borrowed.includes(ch)) { hasTreat = true; tier = 'extra'; continue; }
      // (메뉴 이름의 일부만 같은 경우도 인정하되, "성형"·"치료"처럼 너무 넓은 말은 제외: 안성형 → 광주성형 X)
      const inMain = [...mainTerms].some((t) => matchTerm(ch, t)) && !(
        // 메뉴 단어를 품고 있어도, 종류 단어 앞에 메뉴에 없는 말이 붙으면(실리프팅) 다른 시술
        [...catOnly].some((c) => ch.includes(c) && ch !== c && !matchTerm(ch, c)) && !fullTerms.some((f) => !catOnly.has(f) && ch.includes(f) && f.length >= 3));
      if (inMain) { hasTreat = true; continue; }
      if (borrowed.some((b) => ch.includes(b))) return null;
      if ([...subTermSet].some((t) => ch.includes(t))) { hasTreat = true; if (RANK.sub > RANK[tier]) tier = 'sub'; continue; }
      if ([...extraTermSet].some((t) => ch.includes(t))) { hasTreat = true; tier = 'extra'; continue; }
      if (AREA_END_RE.test(ch) || areaStems.has(ch)) { local = true; newAreas.push(ch); continue; }
      return null;
    }
    if (!hasTreat) return null; // 동네 이름만 있고 진료·시술이 없음
    if (nameTier === 'main' && tier !== 'main' && !chunks.some((ch) => [...subTermSet, ...extraTermSet].some((t) => ch.includes(t)))) tier = 'main';    return { tier, local, newAreas };
  };
}

// 다른 병원 이름 키워드인지: 지도 1~2위 병원 이름(의원·병원 뗀 부분)이 키워드 안에 통째로 들어 있으면
// 예: "광주탑정형외과" → 지도 1위 "광주탑정형외과의원" → 다른 병원 이름. (내 병원 이름이면 해당 없음)
function isOtherClinicKeyword(keyword, localTop = [], myName = '') {
  const k = norm(keyword);
  const mine = norm(myName).replace(/(의원|병원)$/, '');
  return localTop.slice(0, 2).some((t) => {
    const core = norm(t).replace(/(의원|병원)$/, '');
    return core.length >= 3 && k.includes(core) && !(mine && core.includes(mine));
  });
}

// 실제 네이버 모바일 검색 화면의 플레이스 목록 (광고 제외, 화면에 보이는 순서 그대로 상위 5곳)
//  검색 API(지역검색)는 순서가 실제 화면과 달라서(예: 광주지방흡입 → API는 비엘의원 3위, 실제 화면엔 없음) 화면 목록을 먼저 씀
//  화면을 못 읽으면(요청 제한 등) null → 검색 API로 대신함
const realLocalCache = new Map();
// REAL_LOCAL_URL 이 있으면(예: 한국 서버) 화면 순위를 그 서버(Render)의 /api/real-local 에서 받아옴
const REAL_LOCAL_URL = (process.env.REAL_LOCAL_URL || '').replace(/\/+$/, '');
async function realLocal(keyword) {
  const c = realLocalCache.get(keyword);
  if (c && Date.now() - c.at < 3600e3) return c.v;
  if (REAL_LOCAL_URL) {
    try {
      const r = await fetch(REAL_LOCAL_URL + '/api/real-local?q=' + encodeURIComponent(keyword), { signal: AbortSignal.timeout(40000) });
      const d = r.ok ? await r.json() : null;
      if (d && Array.isArray(d.items)) {
        const v = { items: d.items.slice(0, 5).map((i) => ({ id: String(i.id), title: String(i.title || '') })), real: true };
        realLocalCache.set(keyword, { v, at: Date.now() });
        if (realLocalCache.size > 3000) realLocalCache.delete(realLocalCache.keys().next().value);
        return v;
      }
    } catch (e) { console.log('화면 순위 중계 실패', keyword, e.message); }
  }
  return realLocalDirect(keyword);
}
async function realLocalDirect(keyword) {
  const c = realLocalCache.get(keyword);
  if (c && Date.now() - c.at < 3600e3) return c.v;
  const UA_M = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  for (let i = 0; i < 2; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1500));
    try {
      const r = await fetch('https://m.search.naver.com/search.naver?where=m&query=' + encodeURIComponent(keyword), { headers: { 'User-Agent': UA_M, 'Accept-Language': 'ko-KR,ko' }, signal: AbortSignal.timeout(12000) });
      if (r.status === 429) continue;
      if (!r.ok) return null;
      const t = await r.text();
      if (!t.includes('__APOLLO_STATE__')) return null;
      // 플레이스 목록: "items":[{"__ref":"PlaceListBusinessesItem:123"}, …] (업종마다 이름이 조금 다름, 필터·광고 목록은 제외)
      let list = null;
      for (const m of t.matchAll(/"items":\[((?:\{"__ref":"(\w+):(\d+)"\},?)+)\]/g)) {
        if (/Filter|Ad/i.test(m[2])) continue;
        list = [...m[1].matchAll(/"__ref":"(\w+):(\d+)"/g)].map((x) => ({ type: x[1], id: x[2] }));
        break;
      }
      const items = (list || []).slice(0, 5).map(({ type, id }) => {
        const mm = t.match(new RegExp('"' + type + ':' + id + '":\\{"__typename":"\\w+","id":"' + id + '","name":"((?:[^"\\\\]|\\\\.)*)"'));
        let nm = mm ? mm[1] : '';
        try { nm = JSON.parse('"' + nm + '"'); } catch { /* 그대로 */ }
        return { id, title: strip(nm) };
      });
      const v = { items, real: true };
      realLocalCache.set(keyword, { v, at: Date.now() });
      if (realLocalCache.size > 3000) realLocalCache.delete(realLocalCache.keys().next().value);
      return v;
    } catch { /* 다시 시도 */ }
  }
  return null;
}

async function analyzeKeyword(keyword, name, myBlogs = new Set(), region = '', addrKey = '', placeId = null) {
  const [local, blog, blogRecent, real] = await Promise.allSettled([
    naver('local', keyword, 5),
    naver('blog', keyword, 100),
    // 내 블로그가 이 키워드로 최근에 글을 썼는지 (최신순 100건)
    myBlogs.size ? naver('blog', keyword, 100, 'date') : Promise.resolve({ items: [] }),
    realLocal(keyword),
  ]);
  const isMine = nameMatcher(name);
  const n = norm(name);
  const rl = real.status === 'fulfilled' ? real.value : null;
  let localRank, localTop, localSource;
  if (rl) {
    // 실제 화면 목록: 플레이스 번호가 같으면 내 병원 (번호를 모르면 이름으로)
    const li = rl.items.findIndex((i) => (placeId ? i.id === String(placeId) : norm(i.title) === n || isMine(i.title)));
    localRank = li < 0 ? null : li + 1;
    localTop = rl.items.map((i) => i.title);
    localSource = '실제 검색 화면';
  } else {
    if (local.status === 'rejected') throw local.reason;
    // 지도 순위: 플레이스 주소를 알면 주소(도로명+번호)까지 같아야 내 병원 (다른 지역 동명 병원 제외)
    const sameAddr = (i) => !addrKey || norm(i.roadAddress || i.address || '').includes(norm(addrKey));
    const li0 = local.value.items.findIndex((i) => norm(i.title) === n && sameAddr(i));
    const li = li0 >= 0 ? li0 : local.value.items.findIndex((i) => isMine(i.title) && sameAddr(i));
    localRank = li < 0 ? null : li + 1;
    localTop = local.value.items.map((i) => strip(i.title));
    localSource = '검색 API';
  }
  // 블로그: ① 내 블로그(병원이 운영하는 블로그) 글의 순위 ② 다른 블로그의 병원 언급 글(후기·체험단 등) 순위
  const isOwnPost = (_t, it) => myBlogs.has(blogIdOf(it.link)) || myBlogs.has(blogIdOf(it.bloggerlink));
  const blogR = blog.status === 'fulfilled'
    ? {
      total: blog.value.total,
      hasOwn: myBlogs.size > 0,
      own: rankIn(blog.value.items, isOwnPost),
      mention: rankIn(blog.value.items, (t, it) => !isOwnPost(t, it) && isMine(t)),
    }
    : { error: blog.reason.message };
  if (!blogR.error && myBlogs.size && blogRecent.status === 'fulfilled') {
    const mine = blogRecent.value.items.filter((it) => isOwnPost('', it));
    blogR.ownRecent = { count: mine.length, lastDate: mine[0] ? mine[0].postdate : null, lastTitle: mine[0] ? strip(mine[0].title) : null, lastLink: mine[0] ? mine[0].link : null };
  }
  // 내 블로그 후보: 블로그 이름이 병원 블로그처럼 보이지만 아직 내 블로그로 등록되지 않은 곳
  const looksOwn = ownBlogLike(name, region);
  const candidates = [];
  for (const res of [blog, blogRecent]) {
    if (res.status !== 'fulfilled') continue;
    for (const it of res.value.items) {
      const id = blogIdOf(it.bloggerlink || it.link);
      if (id && !myBlogs.has(id) && looksOwn(strip(it.bloggername || ''))) candidates.push({ id, name: strip(it.bloggername) });
    }
  }

  // 확인 가능한 항목만으로 100점 환산 (블로그 조회가 실패하면 지도만으로 계산)
  let got = localRank ? SCORE_MAX.local * (1 - (localRank - 1) * 0.2) : 0;
  let max = SCORE_MAX.local;
  // 블로그 점수: 내 블로그를 알면 내 블로그 순위 기준, 모르면 병원 언급 글 기준
  if (!blogR.error) { got += contentPts(blogR.hasOwn ? blogR.own : blogR.mention, SCORE_MAX.blog); max += SCORE_MAX.blog; }

  return {
    keyword,
    score: Math.round((got / max) * 100),
    localRank,
    localTop,
    localSource,
    blog: blogR,
    blogCandidates: candidates,
  };
}


async function analyze(body) {
  const input = String(body.url || '').trim();
  if (!/^https?:\/\//i.test(input)) throw new Error('http:// 또는 https:// 로 시작하는 링크를 넣어주세요.');
  const notes = [];
  let name = String(body.name || '').trim();
  let placeId = null;

  let region = String(body.region || '').trim();
  let dept = String(body.dept || '').trim();
  let district = '';
  let dong = '';
  let hospitalXY = null; // [경도, 위도]
  let placeKeywords = [];
  // 내 블로그: 직접 입력 + 플레이스에 등록된 블로그
  // "-아이디"로 적으면 그 블로그는 내 블로그에서 제외
  const blogTokens = String(body.blogs || '').split(/[,\s]+/).filter(Boolean);
  const excluded = new Set(blogTokens.filter((s) => s.startsWith('-')).map((s) => blogIdOf(s.slice(1))).filter(Boolean));
  const myBlogs = new Set(blogTokens.filter((s) => !s.startsWith('-')).map(blogIdOf).filter(Boolean));
  const addMyBlog = (id) => { if (!id || excluded.has(id) || myBlogs.has(id)) return false; myBlogs.add(id); return true; };
  const placeBlogs = new Set(); // 플레이스에서 자동으로 찾은 블로그
  const autoBlogs = new Map(); // 블로그 이름이 "지역+병원명"이라 자동으로 넣은 블로그
  let addrKey = '';
  const notBlogs = blogTokens.filter((s) => !s.startsWith('-') && !blogIdOf(s));
  if (notBlogs.length) notes.push(`"${notBlogs.join(', ')}"은(는) 네이버 블로그 주소가 아니라서 뺐습니다. 내 블로그 칸에는 blog.naver.com/아이디 형태로 넣어주세요.`);

  let placeBlocked = false; // 네이버 플레이스가 429(요청 많음)로 막았는지
  let first;
  try { first = await getPage(input); } catch (e) {
    // https로 안 열리는 옛 홈페이지는 http로 다시 시도
    if (!/^https:/i.test(input)) throw new Error('링크를 열 수 없습니다: ' + e.message);
    try { first = await getPage(input.replace(/^https:/i, 'http:')); } catch { throw new Error('링크를 열 수 없습니다. 주소를 확인해주세요.'); }
  }
  const isNaver = /naver\.(com|me)/i.test(hostOf(first.finalUrl));
  let homepage = isNaver ? '' : first.finalUrl; // 병원 홈페이지 (진료과목 읽기용)
  if (!isNaver) {
    // 홈페이지 링크: 홈페이지 점검은 하지 않고, 안에 걸린 네이버 플레이스 링크만 찾아서 씀
    // 홈페이지는 글자 인코딩(euc-kr 등)을 맞춰 다시 읽음
    let hp = first.html;
    try { hp = await fetchHomepage(first.finalUrl); } catch { /* 처음 받은 것 사용 */ }
    if (!name) name = siteName(hp);
    let pl = null;
    for (const cand of placeLinksIn(hp)) {
      try {
        const pg = await getPage(cand);
        if (findPlaceId(pg.chain)) { first = pg; pl = cand; break; }
      } catch { /* 다음 후보 */ }
    }
    if (pl) {
      // 플레이스 페이지로 넘어감
    } else {
      // 플레이스 링크가 없으면: 홈페이지에 적힌 주소로 지역을 알아낸 뒤, 지역검색에서 "등록된 홈페이지 주소가 같은 병원"을 찾음
      // (이름만으로 찾으면 다른 지역의 같은 이름 병원이 나옴. 예: 광주 한사랑병원 → 안산 한사랑병원)
      const text = strip(hp.replace(/<script[\s\S]*?<\/script>/gi, ' '));
      const addrText = (text.match(/(서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충청?[북남]|전라?[북남]|경상?[북남]|제주)[가-힣]*\s+[가-힣]+(시|군|구)(\s+[가-힣]+(구|읍|면|동|로|길))?/) || [])[0] || '';
      if (!region && addrText) { const ca0 = cityFromAddress(addrText); if (ca0.city) region = ca0.city; }
      const host = hostOf(homepage).replace(/^www\./, '');
      let match = null;
      const bare = name.replace(/\s+/g, '');
      for (const q of [...new Set([region && !bare.includes(region) ? `${region} ${name}` : '', name].filter(Boolean))]) {
        try {
          const items = (await naver('local', q, 5)).items;
          match = items.find((it) => it.link && hostOf(it.link).replace(/^www\./, '') === host)
            || (region ? items.find((it) => norm(strip(it.title)).includes(norm(bare).replace(norm(region), '')) && String(it.address || '').includes(region)) : null);
          if (match) break;
        } catch { /* 다음 검색어 */ }
      }
      if (match) {
        name = strip(match.title);
        const cat = String(match.category || '').split('>').pop().trim();
        if (!dept && cat && !/병원,의원|병원|의원/.test(cat)) { dept = cat; notes.push(`진료과를 지역검색 업종에서 "${dept}"(으)로 넣었습니다.`); }
        const ca1 = cityFromAddress(match.roadAddress || match.address || '');
        if (!region && ca1.city) region = ca1.city;
        district = ca1.district;
        addrKey = addrKeyOf(match.roadAddress || '');
        dong = (String(match.address || '').split(/\s+/).find((t) => /^[가-힣]{1,5}\d*(동|읍|면)$/.test(t) && t !== district) || '');
        if (match.mapx) hospitalXY = [Number(match.mapx) / 1e7, Number(match.mapy) / 1e7];
        notes.push(`홈페이지에 네이버 플레이스 링크가 없어 지역검색에서 "${name}"(${match.roadAddress || match.address})을(를) 찾아 분석했습니다. 플레이스 대표키워드·등록 블로그까지 보려면 네이버 플레이스 링크(naver.me/…)를 넣어주세요.`);
      } else {
        notes.push(`홈페이지에서 네이버 플레이스 링크를 찾지 못했고, 지역검색에서도 이 병원을 확실히 찾지 못했습니다. 같은 이름 병원이 다른 지역에 있을 수 있으니 네이버 플레이스 링크(naver.me/…)를 넣거나 지역 칸을 입력해주세요.`);
      }
    }
  }
  {
    placeId = findPlaceId(first.chain);
    if (placeId) {
      // 플레이스 페이지에서 이름·업종·주소를 가져옵니다 (지도 앱 연결 페이지의 제목은 "네이버지도"라 쓸 수 없음)
      try {
        const pg = await getPlacePage(placeId, first);
        if (!pg) placeBlocked = true;
        if (!pg) throw new Error('플레이스 페이지 제한');
        if (!name) name = cleanPlaceTitle(meta(pg.html, 'og:title'));
        const category = jsonStr(pg.html, 'category');
        const addr = jsonStr(pg.html, 'roadAddress') || jsonStr(pg.html, 'address');
        addrKey = addrKeyOf(jsonStr(pg.html, 'roadAddress'));
        // 병원이 플레이스에 직접 등록한 대표 키워드 (예: ["광주지방흡입","광주가슴성형"])
        const kl = pg.html.match(/"keywordList":(\[[^\]]*\])/);
        if (kl) { try { placeKeywords = JSON.parse(kl[1]).filter((s) => typeof s === 'string' && s.trim()); } catch { /* 무시 */ } }
        // 플레이스 "홈페이지" 항목에 등록된 블로그 (예: blog.naver.com/tty4898)
        const unesc = pg.html.replace(/\\u002F/g, '/');
        for (const m of unesc.matchAll(/"HomepageRepr","url":"(https?:\/\/(?:m\.)?blog\.naver\.com\/[^"]+)"/g)) {
          const id = blogIdOf(m[1]); if (addMyBlog(id)) placeBlogs.add(id);
        }
        // 플레이스 대표 홈페이지 (블로그·예약·SNS가 아닌 것)
        const repr = (unesc.match(/"repr":\{"__typename":"HomepageRepr","url":"(https?:[^"]+)"/) || [])[1];
        if (!homepage && repr && !/naver\.(com|me)|instagram|facebook|kakao|youtube/i.test(repr)) homepage = repr;
        if (!dept && category) { dept = category.split(/[,>]/)[0].trim(); notes.push(`진료과를 플레이스 업종에서 "${dept}"(으)로 넣었습니다.`); }
        const ca = addr ? cityFromAddress(addr) : { city: '', district: '' };
        district = ca.district;
        // 병원 위치 (근처 동네 판단용)
        const co = pg.html.match(/"coordinate":\{[^}]*?"x":"([\d.]+)","y":"([\d.]+)"/);
        if (co) hospitalXY = [Number(co[1]), Number(co[2])];
        // 지번 주소에서 동 이름 (예: "전남광주 광산구 운남동 515-45" → 운남동)
        dong = (jsonStr(pg.html, 'address').split(/\s+/).find((t) => /^[가-힣]{1,5}\d*(동|읍|면)$/.test(t) && t !== district) || '');
        // 지역 칸 값이 플레이스 주소와 다른 도시면(예: 인천 병원인데 지역 칸에 이전 병원의 "광주"가 남아 있음) 주소를 따름
        if (region && addr && ca.city && !norm(addr).includes(norm(region)) && norm(region) !== norm(ca.city)) {
          notes.push(`지역 칸의 "${region}"이(가) 병원 주소(${ca.city})와 달라 "${ca.city}"(으)로 분석했습니다.`);
          region = '';
        }
        if (!region && addr) {
          const r = ca;
          if (r.city) { region = r.city; notes.push(`지역을 플레이스 주소에서 "${region}"(으)로 넣었습니다. 다른 지역명으로 보려면 지역 칸에 입력하세요.`); }
        }
      } catch { /* 이름은 직접 입력으로 대체 */ }
    }
    if (!name && isNaver) name = cleanPlaceTitle(meta(first.html, 'og:title'));
    if (!placeId && isNaver) notes.push('플레이스 번호를 링크에서 찾지 못했습니다.');
  }
  // 플레이스 페이지가 막혔어도 병원 이름을 알면 공식 지역검색으로 진료과·주소·홈페이지를 채움
  if (placeBlocked && name && (!dept || !addrKey)) {
    const core = norm(name).replace(/(의원|병원)$/, '');
    for (const q of [...new Set([region ? `${region} ${name}` : '', name].filter(Boolean))]) {
      try {
        const m = (await naver('local', q, 5)).items.find((it) => norm(strip(it.title)).includes(core) && (!region || String(it.address || it.roadAddress || '').includes(region) || norm(cityFromAddress(it.roadAddress || it.address || '').city || '') === norm(region)));
        if (!m) continue;
        const cat = String(m.category || '').split('>').pop().trim();
        if (!dept && cat && !/병원,의원|^병원$|^의원$/.test(cat)) dept = cat;
        const ca1 = cityFromAddress(m.roadAddress || m.address || '');
        if (!region && ca1.city) region = ca1.city;
        district = district || ca1.district;
        addrKey = addrKey || addrKeyOf(m.roadAddress || '');
        dong = dong || (String(m.address || '').split(/\s+/).find((t) => /^[가-힣]{1,5}\d*(동|읍|면)$/.test(t) && t !== district) || '');
        if (!hospitalXY && m.mapx) hospitalXY = [Number(m.mapx) / 1e7, Number(m.mapy) / 1e7];
        if (!homepage && m.link && !/naver\.|instagram|blog/.test(m.link)) homepage = m.link;
        notes.push('네이버 플레이스에 요청이 몰려 플레이스 정보 대신 지역검색 정보로 분석했습니다. 플레이스 대표키워드·등록 블로그는 이번 분석에 빠졌어요. 잠시 뒤 다시 분석하면 모두 반영됩니다.');
        break;
      } catch { /* 다음 검색어 */ }
    }
  }
  if (!name && placeBlocked) throw new Error('지금 네이버 플레이스에 요청이 몰려 병원 정보를 잠시 가져오지 못했습니다. 1~2분 뒤 다시 시도해주세요. 급하면 "자세히 설정"에 병원 이름과 지역을 입력하면 바로 분석할 수 있어요.');
  if (!name) throw new Error('병원 이름을 자동으로 찾지 못했습니다. 병원 이름 칸에 직접 입력해주세요.');
  // 어느 지역 병원인지 모르면 같은 이름의 다른 지역 병원(예: 안산 한사랑병원)으로 잘못 분석되므로 멈추고 안내
  if (!region && !addrKey) {
    throw new Error(`"${name}"이(가) 어느 지역 병원인지 링크에서 알아내지 못했습니다. 같은 이름 병원이 여러 지역에 있을 수 있어요. 네이버 지도에서 병원을 연 뒤 "공유" 버튼의 링크(naver.me/…)를 넣거나, "자세히 설정"의 지역 칸에 지역(예: 광주)을 입력해주세요.`);
  }

  // 키워드 고르기
  //  - 검색광고 키가 있으면: 지역+진료과·플레이스 대표키워드·직접 입력을 씨앗으로 연관 키워드와 월간 조회량을 받아,
  //    지역명이 들어간 키워드 중 조회량 높은 순으로 고름 (직접 입력한 키워드는 항상 포함)
  //  - 키가 없으면: 직접 입력 → 지역+진료과 → 플레이스 대표키워드 → 구+진료과
  // 지역 이름이 없는 대표키워드(지방흡입·액취증 등)는 지역을 붙여서 씀 (광주지방흡입). 동네 이름이 있으면(상무지구성형외과) 그대로
  //  단, 진료와 상관없는 말(보훈위탁병원 등 '병원'으로 끝나는 기관 이름)은 붙이지 않음
  if (region && placeKeywords.length) {
    const areaRe = /[가-힣]{2,5}\d*(동|지구|역|읍|면|구|군|시)(?=[가-힣])/;
    placeKeywords = [...new Set(placeKeywords.map((k) => {
      const n = norm(k);
      const hasPlace = [region, district, district && district.replace(/[구군시]$/, ''), dong].some((a) => a && a.length >= 2 && n.includes(norm(a))) || areaRe.test(n);
      if (hasPlace || /(위탁병원|지정병원|협력병원)$/.test(n)) return k;
      return region + k.replace(/\s+/g, '');
    }))];
  }
  // 분석 키워드 수: 자동으로 고르는 15개 + 사용자가 직접 추가한 키워드 (최대 30개)
  const MAX_KW = Math.min(30, Number(process.env.MAX_KEYWORDS || 15) + String(body.keywords || '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean).length);
  const kw = new Map(); // 공백 제거한 형태로 중복 제거
  // 사용자가 "빼기"로 뺀 키워드 (자동으로 들어간 키워드도 분석에서 뺌, 빈자리는 다음 키워드로 채움)
  const excludeKeys = new Set(String(body.exclude || '').split(/[,\n]/).map((s) => s.replace(/\s+/g, '').toUpperCase()).filter(Boolean));
  const add = (k, src) => { k = String(k || '').trim(); const key = k.replace(/\s+/g, '').toUpperCase(); if (k && !kw.has(key) && !excludeKeys.has(key)) kw.set(key, { keyword: k, src }); };
  const userKw = String(body.keywords || '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  userKw.forEach((k) => add(k, '직접 입력'));
  // 홈페이지 메뉴에서 진료과목 읽기 → "지역+진료과목"(예: 광주인공관절, 광주지방흡입)을 씨앗 키워드로
  let treatments = [];
  let homepageCheck = null;
  if (homepage) {
    let hpErr = null;
    try { treatments = extractTreatments(await fetchHomepage(homepage)); } catch (e) { hpErr = e; console.log('홈페이지 열기 실패', hostOf(homepage), e.cause ? e.cause.code || e.cause.message : e.message); }
    // 병원 이름 메뉴(빛고을여성병원 → 광주빛고을여성병원)와 진료가 아닌 메뉴(문화센터·분만철학 등)는 뺌
    const nameCore = norm(name).replace(/(병원|의원|한의원|치과)$/, '');
    treatments = treatments.filter((t) => {
      const c = norm(t.core || t.label || '');
      const l = norm(t.label || t.core || '');
      return !(nameCore.length >= 2 && (c.includes(nameCore) || (c.length >= 3 && nameCore.includes(c)))) && !/(문화센터|철학|방법|소개|안내|오시는길|인사말)$/.test(l) && !/^(문화|철학|방법|소개|안내)$/.test(c);
    });
    // 메뉴를 못 읽었을 때 서버가 실제로 받은 화면 정보 남기기 (해외 접속 차단 등 원인 확인용, 화면에는 안 보임)
    if (!treatments.length) {
      try {
        const r = await fetch(homepage, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36', 'Accept-Language': 'ko-KR,ko' }, signal: AbortSignal.timeout(15000) });
        const buf = Buffer.from(await r.arrayBuffer());
        let html = buf.toString('utf8');
        if (/charset=["']?(euc-kr|ks_c_5601|cp949)/i.test(html)) html = new TextDecoder('euc-kr').decode(buf);
        homepageCheck = {
          url: homepage, status: r.status, finalUrl: r.url, bytes: buf.length,
          title: ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim().slice(0, 100),
          links: (html.match(/<a\b/gi) || []).length,
          text: html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400),
          headStart: html.slice(0, 300),
        };
      } catch (e) { homepageCheck = { url: homepage, error: e.cause ? e.cause.code || e.cause.message : e.message }; }
      if (hpErr) homepageCheck.firstError = hpErr.cause ? hpErr.cause.code || hpErr.cause.message : hpErr.message;
    }
    if (treatments.length) notes.push(`홈페이지(${hostOf(homepage)})에서 진료과목 ${treatments.length}개를 찾아, 이 진료과목 위주로 키워드를 골랐습니다.`);
    else if (hpErr) notes.push(`홈페이지(${hostOf(homepage)})를 지금 열 수 없어 진료과목 메뉴를 읽지 못했습니다. 플레이스 대표키워드와 업종(${dept || '미확인'}) 기준으로 골랐어요. 잠시 뒤 다시 분석해 보세요.`);
    else notes.push(`홈페이지(${hostOf(homepage)})에서 진료과목 메뉴를 찾지 못해 플레이스 업종(${dept || '미확인'}) 기준으로 골랐습니다.`);
  }
  const treatSeeds = region ? treatments.map((t) => region + t.core) : [];
  // 동네(지역 기반) 이름: 구(광산구·광산), 동(운남동·운남)
  const stemOf = (s) => s.replace(/\d*(동|읍|면|구|군|시)$/, '');
  const areas = [...new Set([district, district && stemOf(district), dong, dong && stemOf(dong)].filter((s) => s && s.length >= 2))];
  // 동네 씨앗 키워드: 구·동 + 진료과 / 주력 시술 (예: 광산구정형외과, 운남동정형외과, 광산인공관절)
  // 주력 시술: 플레이스 대표키워드에서 지역을 뗀 것(광주지방흡입 → 지방흡입) 먼저, 그다음 홈페이지 시술 메뉴
  const mainTreat = [...new Set([...placeKeywords.map((k) => (region ? k.replace(region, '') : k).replace(/\s+/g, '')), ...treatments.filter((t) => !t.isDept).map((t) => t.core)])]
    .filter((s) => s && s.length >= 2 && !/^(종합병원|병원|의원)$/.test(s)).slice(0, 3);
  // 주력 진료과: 업종 + 플레이스 대표키워드에 들어 있는 진료과 (예: 업종 신경외과 + 대표키워드 인천정형외과 → 정형외과도)
  const mainDepts = [...new Set([dept, ...placeKeywords.map((k) => { const key = deptOf(k); return key ? DEPTS[key].names[0] : ''; })].filter(Boolean))];
  const localSeeds = [];
  for (const a of [district, dong].filter((s) => s && s.length >= 2)) {
    mainDepts.forEach((d) => localSeeds.push(a + d));
    mainTreat.slice(0, 2).forEach((t) => localSeeds.push(a + t));
  }
  const seeds = [...new Set([region && dept ? region + dept : '', ...placeKeywords, ...userKw, ...localSeeds.slice(0, 8), ...treatSeeds, district && dept ? district + dept : ''].filter(Boolean))].slice(0, 35);
  let volumes = null;
  let suggestions = [];
  let pool = []; // 조회량 순 후보 키워드 (다른 병원 이름 키워드를 빼면 다음 순번으로 채움)
  if (AD_READY && seeds.length) {
    try {
      volumes = await searchVolumes(seeds);
      const reg = norm(region || '');
      const otherRegion = reg === '광주' ? /경기\s*(도)?\s*광주|경기광주/ : null; // "경기광주"는 다른 지역
      const seedKeys = new Set(seeds.map((s) => s.replace(/\s+/g, '').toUpperCase()));
      const relOpts = {
        region, district, dept, extra: [...placeKeywords, ...userKw],
        depts: treatments.filter((t) => t.isDept).map((t) => t.core),
        treatments: treatments.filter((t) => !t.isDept).map((t) => t.core),
        areas,
      };
      let relevant = makeRelevance({ ...relOpts, areaStems: areaStemsFrom(Object.values(volumes).map((v) => v.keyword)) });
      // 근처 동네 찾기: 연관 키워드에 나온 동네(수완지구 등) 중 지도 결과에 같은 구 병원이 나오는 곳
      const nearArea = new Map();
      // 지도 결과 주소가 같은 도시인지 (예: 인천광역시 남동구 … → 인천). "경기도 광주시"는 광주광역시가 아님
      const inCity = (addr) => {
        const tk = addr.split(/\s+/);
        return (tk[0] || '').startsWith(region) || (!/도$/.test(tk[0] || '') ? false : (tk[1] || '').startsWith(region) && !(otherRegion && otherRegion.test(addr)));
      };
      const isNear = async (area, sampleKeyword) => {
        if (nearArea.has(area)) return nearArea.get(area);
        let ok = false;
        try {
          const r = await naver('local', sampleKeyword, 5);
          if (hospitalXY) {
            // 그 동네 키워드의 지도 결과 병원들 중 가장 가까운 곳이 우리 병원에서 NEAR_KM 안이면 근처 동네
            const d = Math.min(...r.items.map((it) => kmBetween(hospitalXY, [Number(it.mapx) / 1e7, Number(it.mapy) / 1e7])).filter(Number.isFinite));
            ok = d <= NEAR_KM;
          } else ok = r.items.some((it) => inCity(String(it.address || it.roadAddress || '')));
        } catch { /* 확인 실패 = 먼 곳으로 봄 */ }
        nearArea.set(area, ok);
        return ok;
      };
      if (region) {
        const found = new Map(); // 동네 → 예시 키워드
        for (const v of Object.values(volumes).sort((a, b) => b.total - a.total)) {
          const r = relevant(v.keyword);
          if (r && r.newAreas) for (const a of r.newAreas) if (!found.has(a)) found.set(a, v.keyword);
          if (found.size >= 12) break;
        }
        await Promise.all([...found].map(([a, k]) => isNear(a, k)));
        // 가까운 동네는 "동네+진료과", "동네+주력 시술"로 한 번 더 조회량을 받음 (예: 수완지구지방흡입)
        const nearSeeds = [];
        for (const [a, ok] of nearArea) if (ok) { mainDepts.forEach((d) => nearSeeds.push(a + d)); mainTreat.slice(0, 1).forEach((t) => nearSeeds.push(a + t)); }
        if (nearSeeds.length) {
          try { Object.assign(volumes, await searchVolumes(nearSeeds.slice(0, 10))); } catch { /* 추가 조회 실패는 무시 */ }
          relevant = makeRelevance({ ...relOpts, areaStems: areaStemsFrom(Object.values(volumes).map((v) => v.keyword)) });
        }
      }
      // 항상 주력으로 보는 키워드: 플레이스 대표키워드·직접 입력·지역+진료과
      const fixedKeys = new Set([...placeKeywords, ...userKw, region && dept ? region + dept : ''].filter(Boolean).map((s) => s.replace(/\s+/g, '').toUpperCase()));
      let offTopic = 0;
      const userKeys = new Set(userKw.map((s) => s.replace(/\s+/g, '').toUpperCase()));
      const noRegion = [];
      let tiered = Object.values(volumes)
        .filter((v) => !(otherRegion && otherRegion.test(v.keyword)))
        .map((v) => {
          const fixed = fixedKeys.has(v.keyword.replace(/\s+/g, '').toUpperCase());
          const r = relevant(v.keyword);
          // 조회량이 거의 안 나오는 키워드는 뺌: 네이버는 10회 미만을 "<10"으로만 알려줘서 PC·모바일 합이 10 이하면 사실상 조회량 없음
          // 일반 키워드는 월 20회, 동네 키워드는 원래 작아서 10회 넘으면 넣음. 플레이스 대표키워드·지역+진료과도 10 이하면 뺌
          if (v.total <= 10) return null;
          if (!fixed && r && !r.local && v.total < 20) return null;
          const inRegion = !reg || norm(v.keyword).includes(reg);
          // 지역(광주)이나 동네(광산·운남동·수완지구 등) 이름이 들어간 것만
          if (!fixed && (!r || (!inRegion && !r.local))) { if (inRegion || (r && r.local)) offTopic++; return null; }
          // 플레이스 대표키워드라도 지역·동네 이름이 없으면(예: 보훈위탁병원) 전국 검색이라 지도·블로그 노출 분석에 의미가 없어 뺌 (직접 입력은 유지)
          if (fixed && !userKeys.has(v.keyword.replace(/\s+/g, '').toUpperCase()) && !inRegion && !(r && r.local) && !/[가-힣]{2,5}\d*(동|지구|역|읍|면|구)(?=[가-힣])/.test(norm(v.keyword))) { noRegion.push(v.keyword); return null; }
          return { ...v, tier: fixed ? 'main' : r.tier, local: !!(r && r.local), newAreas: r ? r.newAreas : [] };
        })
        .filter(Boolean)
        .sort((a, b) => b.total - a.total);
      // 병원 주소에 없는 동네 이름(수완지구 등)은 그 키워드의 지도 결과에 같은 구(광산구) 병원이 있어야 가까운 동네로 봄
      if (region) {
        const checkList = [...new Set(tiered.filter((v) => v.newAreas.length).slice(0, 20).flatMap((v) => v.newAreas))];
        await Promise.all(checkList.map((a) => isNear(a, tiered.find((v) => v.newAreas.includes(a)).keyword)));
        tiered = tiered.filter((v) => v.newAreas.every((a) => nearArea.get(a)));
      } else tiered = tiered.filter((v) => !v.newAreas.length);
      // 동네 키워드는 조회량이 작아 밀리기 쉬워서, 조회량 상위 3개를 먼저 자리 잡게 함 (주력 진료 먼저)
      //  - 우리 동네(병원 주소의 구·동): 조회량 상위 3개
      //  - 근처 동네(7km 안, 예: 연수구 병원의 구월동·송도): 조회량 상위 3개까지만 (먼 동네 키워드가 진료 키워드를 밀어내지 않게)
      const LOCAL_MAX = 3, NEAR_MAX = 3;
      const mainFirst = (list) => [...list.filter((v) => v.tier === 'main'), ...list.filter((v) => v.tier !== 'main')];
      const locals = tiered.filter((v) => v.local && v.tier !== 'extra');
      const ownLocal = mainFirst(locals.filter((v) => !v.newAreas.length)).slice(0, LOCAL_MAX);
      const nearLocal = mainFirst(locals.filter((v) => v.newAreas.length));
      const localPick = [...ownLocal, ...nearLocal.slice(0, NEAR_MAX)];
      // 그다음 주력 진료, 보조(주력이 아닌 진료과·시술)는 조회량 상위 3개까지만 앞쪽에
      const SUB_MAX = 3;
      const others = tiered.filter((v) => !localPick.includes(v));
      const subs = others.filter((v) => v.tier === 'sub');
      const front = others.filter((v) => !(v.newAreas.length) && (v.tier === 'main' || (v.tier === 'sub' && subs.indexOf(v) < SUB_MAX)));
      // 그다음 나머지 보조, 맨 뒤에 홈페이지 메뉴에 없는 시술(extra)
      const rest = others.filter((v) => !front.includes(v));
      // 플레이스 대표키워드(병원이 직접 등록한 키워드)는 조회량이 작아도 항상 맨 앞에 (지역 없는 것·조회량 10 이하는 위에서 이미 뺌)
      const placeKeys = new Set(placeKeywords.map((s) => s.replace(/\s+/g, '').toUpperCase()));
      const placePick = tiered.filter((v) => placeKeys.has(v.keyword.replace(/\s+/g, '').toUpperCase()));
      // 이 병원이 안 하는 것으로 보이는 시술(extra: 홈페이지 메뉴·대표키워드에 없는 업종 일반 시술)은 분석에 넣지 않음
      //  (아래 "조회량 높은 키워드" 표에는 '홈페이지 메뉴에 없음'으로 보여 주고, 필요하면 "분석 추가"로 넣을 수 있음)
      pool = [...placePick, ...localPick, ...front, ...rest.filter((v) => v.tier !== 'extra')];
      if (noRegion.length) notes.push(`지역 이름이 없는 대표키워드(${noRegion.join(', ')})는 전국 검색이라 분석에서 뺐습니다.`);
      if (offTopic) notes.push(`병원 진료과목과 관련 없는 연관 키워드 ${offTopic}개(다른 진료과·다른 병원 이름·다른 동네 등)는 뺐습니다. 꼭 보고 싶은 키워드는 "추가 키워드" 칸에 넣으세요.`);
      const placeSet = new Set(placeKeywords.map((s) => s.replace(/\s+/g, '').toUpperCase()));
      const srcOf = (v) => {
        const key = v.keyword.replace(/\s+/g, '').toUpperCase();
        if (placeSet.has(key)) return '플레이스 대표키워드';
        if (v.local) return '동네 키워드';        if (treatSeeds.some((s) => s.toUpperCase() === key)) return '홈페이지 진료과목';
        if (seedKeys.has(key)) return '지역+진료과';
        return '조회량 상위 연관 키워드';
      };
      // 표에는 조회량 순 상위 + 동네 키워드도 보이게
      const shown = [...tiered.slice(0, 30), ...tiered.filter((v) => v.local).slice(0, 10)].filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => b.total - a.total);
      suggestions = shown.map((v) => ({ keyword: v.keyword, total: v.total, pc: v.pc, mobile: v.mobile, src: srcOf(v) + (v.tier === 'sub' ? ' · 보조 진료' : v.tier === 'extra' ? ' · 홈페이지 메뉴에 없음' : '') }));
      pool = pool.map((v) => ({ keyword: v.keyword, src: srcOf(v) }));
      // "인천정형외과추천"처럼 이미 고른 키워드에 추천·잘하는곳 등만 붙은 것은 자리만 차지해서 건너뜀
      const TAIL = /(추천|잘하는곳|잘하는|유명한|가격|비용|후기|근처)$/;
      for (const v of pool) {
        if (kw.size >= MAX_KW) break;
        const key = v.keyword.replace(/\s+/g, '').toUpperCase();
        if (TAIL.test(key) && kw.has(key.replace(TAIL, ''))) continue;
        add(v.keyword, v.src);
      }
    } catch (e) { notes.push('검색량 조회 실패: ' + e.message); volumes = null; }
  }
  if (!volumes) {
    if (region && dept) add(region + dept, '지역+진료과');
    // 지역·동네 이름이 들어간 대표키워드만 (보훈위탁병원처럼 지역 없는 키워드는 뺌)
    placeKeywords.filter((k) => [region, district, district && district.replace(/[구군시]$/, ''), dong].some((a) => a && a.length >= 2 && norm(k).includes(norm(a)))).forEach((k) => add(k, '플레이스 대표키워드'));
    if (district && dept) add(district + ' ' + dept, '구+진료과');
  }
  // 병원 이름 검색("광주 한사랑병원")은 이미 병원을 아는 사람의 검색이라 노출 분석에서 뺌
  const keywordInfo = [...kw.values()].slice(0, MAX_KW);
  const keywords = keywordInfo.map((k) => k.keyword);

  let results = null;
  if (ID && SECRET) {
    // 블로그 이름이 정확히 "지역+병원명"(예: "광주 한사랑병원")인 블로그는 병원 블로그로 보고 자동 포함
    if (region) {
      const want = [norm(region + name), norm(name + region)];
      try {
        const found = await naver('blog', `${region} ${name}`, 100);
        for (const it of found.items) {
          const bn = norm(strip(it.bloggername || '')).replace(/[^가-힣a-z0-9]/g, '');
          const id = blogIdOf(it.bloggerlink || it.link);
          if (want.includes(bn) && addMyBlog(id)) autoBlogs.set(id, strip(it.bloggername));
        }
      } catch { /* 자동 찾기 실패는 무시 */ }
    }
    results = [];
    // 분석할 순서: 고른 키워드 → (다른 병원 이름이라 뺀 만큼) 조회량 순 다음 키워드
    const queue = [...keywordInfo, ...pool.filter((v) => !kw.has(v.keyword.replace(/\s+/g, '').toUpperCase()) && !excludeKeys.has(v.keyword.replace(/\s+/g, '').toUpperCase()))];
    const protectedKeys = new Set(seeds.map((s) => s.replace(/\s+/g, '').toUpperCase())); // 지역+진료과·플레이스 대표키워드·직접 입력은 항상 분석
    const skipped = [];
    const runOne = async (k, src) => {
      const vol = volumes ? volumes[k.replace(/\s+/g, '').toUpperCase()] : null;
      const extra = { src, volume: vol ? vol.total : null, volumePc: vol ? vol.pc : null, volumeMobile: vol ? vol.mobile : null };
      try { return { ...(await analyzeKeyword(k, name, myBlogs, region, addrKey, placeId)), ...extra }; }
      catch (e) { return { keyword: k, error: e.message, ...extra }; }
    };
    // 키워드 여러 개를 동시에 분석 (하나씩 하면 서버가 멀리 있을 때 30초 넘게 걸림)
    const PAR = Number(process.env.ANALYZE_PARALLEL || 4);
    let qi = 0;
    while (results.length < MAX_KW && qi < queue.length) {
      const need = MAX_KW - results.length;
      const batch = queue.slice(qi, qi + Math.min(PAR, need + 1));
      qi += batch.length;
      const outs = await Promise.all(batch.map(({ keyword: k, src }) => runOne(k, src)));
      for (let j = 0; j < batch.length; j++) {
        const k = batch[j].keyword, r = outs[j];
        if (results.length >= MAX_KW) break;
        if (!r.error && !protectedKeys.has(k.replace(/\s+/g, '').toUpperCase()) && isOtherClinicKeyword(k, r.localTop, name)) { skipped.push(k); continue; }
        results.push(r);
      }
    }
    if (volumes) results.sort((a, b) => (b.volume || 0) - (a.volume || 0));
    keywords.splice(0, keywords.length, ...results.map((r) => r.keyword));
    if (skipped.length) notes.push(`다른 병원 이름이 들어간 키워드(${skipped.join(', ')})는 그 병원을 찾는 검색이라 분석에서 뺐습니다.`);
  } else {
    notes.push('NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 이 없어 검색 노출 순위는 건너뛰었습니다. README의 키 발급 방법을 확인하세요.');
  }

  if (!AD_READY) notes.push('키워드 조회량이 비어 있습니다. .env에 네이버 검색광고 API 키(NAVER_AD_CUSTOMER_ID, NAVER_AD_API_KEY, NAVER_AD_SECRET)를 넣으면 월간 조회량을 표시하고, 조회량 높은 키워드 위주로 분석합니다.');

  // 종합 점수: 검색량이 있으면 검색량 가중 평균(병원명 키워드 제외), 없으면 단순 평균
  const ok = results ? results.filter((r) => !r.error) : [];
  const weighted = ok.filter((r) => r.src !== '병원명' && r.volume);
  const exposureScore = weighted.length
    ? Math.round(weighted.reduce((a, r) => a + r.score * r.volume, 0) / weighted.reduce((a, r) => a + r.volume, 0))
    : ok.length ? Math.round(ok.reduce((a, r) => a + r.score, 0) / ok.length) : null;
  // 요약: 병원명 키워드를 뺀 주요 키워드 기준. 블로그는 내 블로그를 알면 내 블로그 기준
  const main = ok.filter((r) => r.src !== '병원명');
  const blogRank = (r) => (r.blog && !r.blog.error ? (r.blog.hasOwn ? r.blog.own : r.blog.mention).firstRank : null);
  const summary = {
    keywords: main.length,
    mapTop5: main.filter((r) => r.localRank).length,
    blogBasis: myBlogs.size ? '내 블로그' : '병원 언급 글',
    blogTop10: main.filter((r) => blogRank(r) && blogRank(r) <= 10).length,
    blogTop100: main.filter((r) => blogRank(r)).length,
  };
  // 키워드 결과 전체에서 모은 내 블로그 후보 (중복 제거, 많이 나온 순)
  const candMap = new Map();
  for (const r of ok) for (const c of r.blogCandidates || []) {
    const e = candMap.get(c.id) || { id: c.id, name: c.name, hits: 0 }; e.hits++; candMap.set(c.id, e);
  }
  // 블로그 이름에 지역명이 들어간 후보(예: 광주비엘성형외과)를 먼저, 그다음 글 수 순
  const hasRegion = (c) => (region && norm(c.name).includes(norm(region)) ? 1 : 0);
  const blogCandidates = [...candMap.values()].sort((a, b) => hasRegion(b) - hasRegion(a) || b.hits - a.hits).slice(0, 5);
  for (const r of ok) delete r.blogCandidates;
  if (myBlogs.size) {
    if (placeBlogs.size) notes.push(`플레이스에 등록된 블로그(${[...placeBlogs].join(', ')})를 내 블로그로 넣었습니다. 다른 블로그도 운영하면 "내 블로그" 칸에 추가하세요.`);
    if (autoBlogs.size) notes.push(`블로그 이름이 "${region} ${name}"인 블로그(${[...autoBlogs].map(([id, n]) => `${n}·${id}`).join(', ')})도 내 블로그로 넣었습니다. 병원 블로그가 아니면 "내 블로그" 칸에 "-아이디"로 적어 빼세요.`);
  } else {
    notes.push('내 블로그를 찾지 못해, 블로그 순위는 병원 이름이 들어간 다른 블로그 글 기준입니다. "내 블로그" 칸에 블로그 주소를 넣으면 내 블로그 글의 순위를 봅니다.');
  }
  const excludedList = String(body.exclude || '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  if (excludedList.length) notes.push(`직접 뺀 키워드(${excludedList.join(', ')})는 분석하지 않고, 빈자리는 다음으로 조회량 높은 키워드로 채웠습니다.`);
  return {
    homepageCheck,
    excluded: excludedList,
    name, placeId, region, dept, notes, keywords, placeKeywords, summary, myBlogs: [...myBlogs], blogCandidates,
    hasVolume: !!volumes, suggestions, homepage, treatments: treatments.map((t) => t.label), areas: [district, dong].filter(Boolean),
    scoreBasis: weighted.length ? '검색량 가중 평균' : '키워드 단순 평균',
    exposureScore,
    results,
  };
}

// ── 인터넷 공개용 보호 장치 ──
// 한 분석에 네이버 API를 수십 번 부르므로, 같은 분석은 1시간 저장해 다시 쓰고, 횟수를 제한함
const LIMIT_PER_HOUR = Number(process.env.ANALYZE_PER_HOUR || 10); // 한 사람(IP)당 1시간에
const LIMIT_PER_DAY = Number(process.env.ANALYZE_PER_DAY || 300); // 전체 하루에
const MAX_RUNNING = Number(process.env.ANALYZE_CONCURRENT || 3); // 동시에 돌리는 분석 수
const CACHE_MS = 60 * 60 * 1000;
const cache = new Map(); // 입력 → { at, data }
const hits = new Map(); // IP → [시각들]
let day = { date: '', count: 0 };
let running = 0;
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
const cacheKey = (b) => JSON.stringify(['url', 'name', 'region', 'dept', 'blogs', 'keywords', 'exclude'].map((k) => String(b[k] || '').trim()));

async function guardedAnalyze(body, ip) {
  const key = cacheKey(body);
  // 문제 확인용: 어떤 링크를 분석했는지 서버 창에만 기록 (키·IP는 남기지 않음)
  console.log(new Date().toISOString(), '분석 요청', String(body.url || '').slice(0, 120), body.region ? `지역=${body.region}` : '', body.keywords ? `키워드=${String(body.keywords).slice(0, 80)}` : '');
  const c = cache.get(key);
  if (c && Date.now() - c.at < CACHE_MS) return c.data;
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  if (list.length >= LIMIT_PER_HOUR) throw Object.assign(new Error(`분석은 한 시간에 ${LIMIT_PER_HOUR}번까지 할 수 있어요. 잠시 후 다시 시도해 주세요.`), { status: 429 });
  const today = new Date().toISOString().slice(0, 10);
  if (day.date !== today) day = { date: today, count: 0 };
  if (day.count >= LIMIT_PER_DAY) throw Object.assign(new Error('오늘 분석 가능 횟수를 모두 사용했어요. 내일 다시 이용해 주세요.'), { status: 429 });
  if (running >= MAX_RUNNING) throw Object.assign(new Error('지금 분석 요청이 많아요. 30초 뒤에 다시 눌러 주세요.'), { status: 503 });
  running++;
  list.push(now); hits.set(ip, list); day.count++;
  try {
    const data = await analyze(body);
    cache.set(key, { at: Date.now(), data });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return data;
  } finally { running--; }
}

const rlWin = { at: 0, n: 0 };
// 중계 서버(Render 무료)는 15분 쉬면 잠들어서, 10분마다 깨워 둠
if (REAL_LOCAL_URL) setInterval(() => { fetch(REAL_LOCAL_URL + '/healthz', { signal: AbortSignal.timeout(60000) }).catch(() => {}); }, 10 * 60e3).unref();

const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/api/analyze') {
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > 1e5) req.destroy(); });
    req.on('end', async () => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      try { res.end(JSON.stringify(await guardedAnalyze(JSON.parse(raw || '{}'), clientIp(req)))); }
      catch (e) { res.statusCode = e.status || 400; res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }
  const pathname = req.url.split('?')[0];
  if (pathname === '/healthz') { res.setHeader('Content-Type', 'text/plain'); return res.end('ok'); }
  // 한국 서버가 지도 화면 순위를 받아가는 곳 (키워드 하나 → 상위 5곳). 남용 막으려고 분당 횟수 제한
  if (req.method === 'GET' && pathname === '/api/real-local') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const q = (new URL(req.url, 'http://x').searchParams.get('q') || '').trim();
    const now = Date.now();
    if (now - rlWin.at > 60e3) { rlWin.at = now; rlWin.n = 0; }
    if (!q || q.length > 40) { res.statusCode = 400; return res.end('{"items":null}'); }
    if (++rlWin.n > 120) { res.statusCode = 429; return res.end('{"items":null}'); }
    const v = await realLocalDirect(q).catch(() => null);
    return res.end(JSON.stringify({ items: v ? v.items : null }));
  }
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }
  res.statusCode = 404; res.end('Not found');
});
// 내 컴퓨터에서는 나만 열리게(127.0.0.1), 호스팅 서버(PORT를 정해 주는 곳)에서는 외부 접속 허용(0.0.0.0)
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
server.listen(PORT, HOST, () => console.log(`http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} 에서 실행 중 (검색 API 키: ${ID && SECRET ? '있음' : '없음'}, 조회량 키: ${AD_READY ? '있음' : '없음'})`));
