/**
 * 0단계 시험: 기상청 API허브가 단기예보를 '격자 전체'로 어떻게 주는지 확인한다.
 *
 *   export KMA_APIHUB_KEY='API허브 인증키'      # 키 값은 화면·파일에 남기지 않는다 (*** 로 가림)
 *   cd server/weather-grid && npm run probe
 *
 * 결과: probe-out/summary.txt (붙여 보내 주세요) · probe-out/*.txt (원본, 저장소에 올리지 않음)
 * 주소는 공식 문서로 확인하지 못한 후보들이다. 어느 것이 되는지 보는 것이 이 시험의 목적이다.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { summarizeGridText, latestShortBase, ymdh, addHours, mask } from '../src/grid_text.ts';

const KEY = process.env.KMA_APIHUB_KEY ?? '';
if (!KEY) {
  console.error('KMA_APIHUB_KEY 가 없어요. export KMA_APIHUB_KEY=... 로 넣고 다시 실행해 주세요.');
  process.exit(1);
}
const HUB = 'https://apihub.kma.go.kr';
const OUT = 'probe-out';
mkdirSync(OUT, { recursive: true });

const base = latestShortBase(new Date());
const tmfc = ymdh(base);
const lines: string[] = [];
const log = (s: string) => {
  const m = mask(s, KEY);
  console.log(m);
  lines.push(m);
};

async function get(name: string, url: string) {
  const full = `${url}&authKey=${encodeURIComponent(KEY)}`;
  const t0 = Date.now();
  let status = 0, text = '', err = '';
  try {
    const r = await fetch(full, { signal: AbortSignal.timeout(30_000) });
    status = r.status;
    const buf = Buffer.from(await r.arrayBuffer());
    // API허브 글자 응답은 EUC-KR 일 수 있다. UTF-8로 안 읽히면 EUC-KR로.
    text = buf.toString('utf8');
    if (text.includes('�')) {
      try {
        text = new TextDecoder('euc-kr').decode(buf);
      } catch {
        /* 그대로 */
      }
    }
  } catch (e) {
    err = String(e);
  }
  const ms = Date.now() - t0;
  writeFileSync(join(OUT, `${name}.txt`), mask(text, KEY));
  const s = summarizeGridText(text);
  log(`\n## ${name}`);
  log(`주소: ${url.replace(HUB, '')}`);
  log(`HTTP ${status || '-'} · ${text.length}자 · ${ms}ms${err ? ` · 오류 ${err}` : ''}`);
  log(s.values === 0 ? '값 없음 (오류 글이거나 빈 응답 — 앞부분 참고)' : `값 ${s.values}개 (결측 ${s.missing}) · 줄 ${s.lines} · 줄당 ${s.perLine.join('/')}${s.sameWidth ? '' : ' (줄마다 다름)'} · 최소 ${s.min} · 최대 ${s.max}`);
  log(`격자 추정: ${s.guess}`);
  for (const h of s.headerLines) log(`  ${h}`);
  log(`앞부분: ${mask(text.slice(0, 240), KEY).replace(/\s+/g, ' ')}`);
  await new Promise((r) => setTimeout(r, 300));
  return s;
}

log(`# 기상청 API허브 시험 · ${new Date().toISOString()} · 단기예보 발표 ${tmfc} (KST)`);
log(`node ${process.version}`);

// 1) 키가 맞는지: 한 지점(여수 둘레 격자 73,66) 단기예보 (공공데이터포털과 같은 서비스의 API허브 주소)
await get(
  'point_vilage',
  `${HUB}/api/typ02/openApi/VilageFcstInfoService_2.0/getVilageFcst?pageNo=1&numOfRows=12&dataType=JSON&base_date=${tmfc.slice(0, 8)}&base_time=${tmfc.slice(8)}00&nx=73&ny=66`,
);

// 2) 단기예보 격자 전체 (후보 주소). 4시간 뒤 한 시각, 변수마다.
const tmef = ymdh(addHours(base, 4));
for (const v of ['UUU', 'VVV', 'TMP', 'PCP', 'SKY', 'PTY', 'POP', 'REH', 'WAV', 'VEC', 'WSD']) {
  await get(`shrt_grd_${v}`, `${HUB}/api/typ01/cgi-bin/url/nph-dfs_shrt_grd?tmfc=${tmfc}&tmef=${tmef}&vars=${v}`);
}

// 3) 몇 시간 뒤까지 나오는지 (바람 u 성분)
for (const h of [1, 24, 48, 72, 96, 120]) {
  await get(`shrt_grd_UUU_+${h}h`, `${HUB}/api/typ01/cgi-bin/url/nph-dfs_shrt_grd?tmfc=${tmfc}&tmef=${ymdh(addHours(base, h))}&vars=UUU`);
}

// 4) 초단기예보 격자 (후보 주소, 6시간까지 1시간 간격·더 자주 발표)
await get('vsrt_grd_UUU', `${HUB}/api/typ01/cgi-bin/url/nph-dfs_vsrt_grd?tmfc=${tmfc}&tmef=${ymdh(addHours(base, 1))}&vars=UUU`);

writeFileSync(join(OUT, 'summary.txt'), lines.join('\n') + '\n');
console.log(`\n끝. ${join(OUT, 'summary.txt')} 내용을 보내 주세요 (키는 *** 로 가려져 있어요).`);
