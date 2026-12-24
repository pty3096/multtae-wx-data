/**
 * 자료 공장 확인: 최신 발표 한 시각을 받아 줄 순서·지도 모양·바람 방향을 확인한다. R2에는 올리지 않는다.
 *
 *   npm run check     # 화면의 지도(~ 바다, # 육지)가 한반도 모양이면 정상
 */
import { collect, fetchGrid } from '../src/factory.ts';
import { KOREA_SEA, precomputeXY, regrid, unpackLayer } from '../src/regrid.ts';
import { addHours, latestShortBase, mask, ymdh } from '../src/grid_text.ts';
import { KMA_NX, KMA_NY } from '../src/lambert.ts';

const KEY = process.env.KMA_APIHUB_KEY ?? '';
if (!KEY) {
  console.error('KMA_APIHUB_KEY 가 없어요.');
  process.exit(1);
}
const log = (s: string) => console.log(mask(s, KEY));
const c = await collect({ key: KEY, log, maxHours: 6, minSteps: 1, gapMs: 200 }).catch(async (e) => {
  log(`실패: ${e.message}`);
  // 줄 순서를 못 찾았으면 파고 원본을 받은 순서 그대로 찍어 모양을 본다 (첫 줄이 맨 위)
  const base = latestShortBase(new Date());
  const g = await fetchGrid({ key: KEY }, ymdh(base), ymdh(addHours(base, 4)), 'WAV').catch(() => 'empty' as const);
  if (g !== 'empty') {
    log('파고 원본 (받은 순서, ~ 값 있음):');
    for (let y = 0; y < KMA_NY; y += 6) {
      let row = '';
      for (let x = 0; x < KMA_NX; x += 2) row += Number.isNaN(g[y * KMA_NX + x]) ? '.' : '~';
      log(row);
    }
  }
  process.exit(1);
});
const t = KOREA_SEA;
const n = t.nlat * t.nlon;
const buf = c.times[0].buf;
const u = unpackLayer(buf, 0, n, 0.1), v = unpackLayer(buf, 1, n, 0.1), wav = unpackLayer(buf, 2, n, 0.1);

// 기온은 육지에만 있다 → 같은 시각 기온을 받아 육지 표시
const tmpRaw = await fetchGrid({ key: KEY }, c.issued, c.times[0].t, 'TMP');
const tmp = tmpRaw === 'empty' ? null : regrid(tmpRaw, c.rowOrder, precomputeXY(t), 'nearest');

log(`\n발표 ${c.issued} · 첫 시각 ${c.times[0].t} · 줄 순서 ${c.rowOrder === 'south' ? '남쪽부터' : '북쪽부터'}`);
log('지도 (위가 북쪽, 32~39°N · 124~132°E, ~ 파고 있음=바다, # 기온만=육지, . 둘 다 없음):');
for (let j = t.nlat - 1; j >= 0; j -= 4) {
  let row = '';
  for (let i = 0; i < t.nlon; i += 3) {
    const k = j * t.nlon + i;
    row += !Number.isNaN(wav[k]) ? '~' : tmp && !Number.isNaN(tmp[k]) ? '#' : '.';
  }
  log(row);
}

// 바람 방향: UUU·VVV로 구한 방향과 기상청 풍향(VEC)이 같은지 → 동서·남북 성분이 정북 기준인지
const vecRaw = await fetchGrid({ key: KEY }, c.issued, c.times[0].t, 'VEC');
if (vecRaw !== 'empty') {
  const vec = regrid(vecRaw, c.rowOrder, precomputeXY(t), 'nearest');
  const diffs: number[] = [];
  for (let k = 0; k < n; k++) {
    if ([u[k], v[k], vec[k]].some(Number.isNaN) || Math.hypot(u[k], v[k]) < 2) continue;
    const dir = ((Math.atan2(-u[k], -v[k]) * 180) / Math.PI + 360) % 360; // 불어오는 방향
    diffs.push(((dir - vec[k] + 540) % 360) - 180);
  }
  diffs.sort((a, b) => a - b);
  const q = (p: number) => diffs[Math.floor(p * (diffs.length - 1))]?.toFixed(1);
  log(`\n바람 방향 차이 (UUU·VVV − VEC, 바람 2m/s 이상 ${diffs.length}칸): 25% ${q(0.25)}° · 중앙 ${q(0.5)}° · 75% ${q(0.75)}°`);
  log('중앙이 ±5° 안이면 정상 (성분이 정북 기준).');
}
