/**
 * 전세계 자료 공장: 미국 NOAA GFS 0.25° (AWS 공개 버킷, 가입·키 없음)에서
 * 10m 바람·2m 기온·유의파고·강수·구름을 3시간 간격 10일치 받아, 앱이 쓰는 격자 형식(기상청 자료와 같은 manifest)으로 만든다.
 *
 *  - .idx 목록에서 필요한 기록의 바이트 범위만 받는다 (시각마다 약 5MB, 붙은 기록은 한 요청으로)
 *  - 제품 2개: global(1°, 지구 전체)·asia(0.25°, 동아시아·서태평양). 앱은 멀리서는 global, 가까이는 asia, 한국 앞바다는 기상청 자료.
 *  - 다 받은 뒤에만 내놓고(publish) 실패하면 직전 자료를 그대로 둔다.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { decodeGrib2, type Grib2Field } from './grib2.ts';
import { MISSING_I16, packLayers, type TargetGrid } from './regrid.ts';
import type { Store } from './r2.ts';

export const GFS_BASE = 'https://noaa-gfs-bdp-pds.s3.amazonaws.com';
export const GFS_PREFIX = 'gfs/v1';

export interface Product {
  id: string;
  grid: TargetGrid; // 남서쪽 끝부터, 0.25° 원본 격자점과 맞물림
  note: string;
}

export const PRODUCTS: Product[] = [
  { id: 'global', grid: { lat0: -90, lon0: -180, dlat: 1, dlon: 1, nlat: 181, nlon: 361 }, note: '지구 전체 1° (경도 -180~180, 양 끝 같은 값)' },
  { id: 'asia', grid: { lat0: 10, lon0: 100, dlat: 0.25, dlon: 0.25, nlat: 181, nlon: 241 }, note: '동아시아·서태평양 0.25° (10~55°N, 100~160°E)' },
];

/** 대기 파일에서 받는 기록 (그 시각 값, 평균·누적 아님). */
export const ATMOS_KEYS = [
  'UGRD:10 m above ground',
  'VGRD:10 m above ground',
  'TMP:2 m above ground',
  'PRATE:surface', // 강수 세기 kg/m²/s (= mm/s)
  'CRAIN:surface', // 비 0/1
  'CSNOW:surface', // 눈 0/1
  'CFRZR:surface', // 어는 비 0/1
  'CICEP:surface', // 싸락눈 0/1
  'TCDC:entire atmosphere', // 전체 구름 %
] as const;

/** 앱에 주는 층 (기상청 자료와 같은 이름·뜻). sky·pty 는 기상청 기준에 맞춰 GFS 값을 나눈 것, cld 는 GFS 에만 있는 구름 %. */
export const GFS_LAYERS = [
  { id: 'u', src: 'UGRD:10 m above ground', scale: 0.1, unit: 'm/s', note: '동서 바람 (동쪽 +)' },
  { id: 'v', src: 'VGRD:10 m above ground', scale: 0.1, unit: 'm/s', note: '남북 바람 (북쪽 +)' },
  { id: 'wav', src: 'HTSGW:surface (gfswave)', scale: 0.1, unit: 'm', note: '유의파고 (바다만)' },
  { id: 'tmp', src: 'TMP:2 m above ground', scale: 0.1, unit: '°C', note: '기온 (2m)' },
  { id: 'sky', src: 'TCDC:entire atmosphere', scale: 1, unit: '', note: '하늘 1 맑음(구름 50% 이하) · 3 구름많음(80% 이하) · 4 흐림' },
  { id: 'pty', src: 'PRATE·CRAIN·CSNOW·CFRZR·CICEP', scale: 1, unit: '', note: '강수형태 0 없음(0.1mm/h 미만) · 1 비 · 2 비/눈 · 3 눈' },
  { id: 'cld', src: 'TCDC:entire atmosphere', scale: 1, unit: '%', note: '전체 구름 %' },
] as const;

/** 강수가 있다고 볼 세기 (mm/h). 기상청 강수형태처럼 아주 약한 것은 없음으로. */
export const RAIN_MIN_MMH = 0.1;

/** 구름 % → 기상청 하늘 상태 (1 맑음 · 3 구름많음 · 4 흐림, 전운량 0~5 · 6~8 · 9~10 할). */
export const skyOf = (cloudPct: number) => (Number.isNaN(cloudPct) ? NaN : cloudPct <= 50 ? 1 : cloudPct <= 80 ? 3 : 4);

/** GFS 강수 → 기상청 강수형태 (0 없음 · 1 비 · 2 비/눈 · 3 눈). 어는 비·싸락눈은 비로. */
export function ptyOf(prate: number, rain: number, snow: number, frz: number, ice: number): number {
  if (Number.isNaN(prate)) return NaN;
  if (prate * 3600 < RAIN_MIN_MMH) return 0;
  const wet = rain >= 0.5 || frz >= 0.5 || ice >= 0.5;
  if (snow >= 0.5) return wet ? 2 : 3;
  return 1;
}

export const STEP_HOURS = 3;
export const MAX_HOURS = 240;

export const atmosUrl = (cyc: Date, fh: number) => {
  const { ymd, hh } = cycParts(cyc);
  return `${GFS_BASE}/gfs.${ymd}/${hh}/atmos/gfs.t${hh}z.pgrb2.0p25.f${String(fh).padStart(3, '0')}`;
};
export const waveUrl = (cyc: Date, fh: number) => {
  const { ymd, hh } = cycParts(cyc);
  return `${GFS_BASE}/gfs.${ymd}/${hh}/wave/gridded/gfswave.t${hh}z.global.0p25.f${String(fh).padStart(3, '0')}.grib2`;
};

function cycParts(cyc: Date) {
  const s = cyc.toISOString();
  return { ymd: s.slice(0, 10).replaceAll('-', ''), hh: s.slice(11, 13) };
}

/** UTC 시각 → KST "YYYYMMDDHH". */
export const kstYmdh = (d: Date) => new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 13).replace(/[-T]/g, '');

/** 지금보다 [lagHours] 이상 지난 가장 최근 GFS 주기(00·06·12·18 UTC). */
export function latestCycle(now: Date, lagHours = 0): Date {
  const t = now.getTime() - lagHours * 3600_000;
  return new Date(Math.floor(t / (6 * 3600_000)) * 6 * 3600_000);
}

export interface IdxRecord {
  key: string; // "UGRD:10 m above ground"
  when: string; // "anl", "3 hour fcst", "0-3 hour ave fcst" …
  start: number;
  end: number | null; // 마지막 바이트 (포함), 마지막 기록이면 null
}

/** wgrib2 .idx 목록 → 기록 이름과 바이트 범위. */
export function parseIdx(text: string): IdxRecord[] {
  const rows = text
    .trim()
    .split('\n')
    .map((l) => l.split(':'))
    .filter((r) => r.length >= 5);
  return rows.map((r, i) => ({ key: `${r[3]}:${r[4]}`, when: r[5] ?? '', start: Number(r[1]), end: i + 1 < rows.length ? Number(rows[i + 1][1]) - 1 : null }));
}

export interface GfsDeps {
  fetchFn?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  concurrency?: number;
  maxHours?: number;
  minSteps?: number; // 이보다 적게 받으면 실패
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function get(d: GfsDeps, url: string, range?: string): Promise<Response | null> {
  const fetchFn = d.fetchFn ?? fetch;
  const sleep = d.sleep ?? sleepReal;
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetchFn(url, { headers: range ? { range: `bytes=${range}` } : {}, signal: AbortSignal.timeout(120_000) });
      if (r.status === 404 || r.status === 403) return null; // 아직 안 올라옴 (S3 는 없는 키에 403 도 줌)
      if (r.ok) return r;
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = String(e);
    }
    if (attempt < 3) await sleep(attempt * 5_000);
  }
  throw new Error(`${url.replace(GFS_BASE, '')} 받기 실패 (3번): ${last}`);
}

/** 그 시각 값인 기록만 (평균·누적 기록은 같은 이름으로 뒤에 또 있음). */
const isInstant = (r: IdxRecord) => !/\b(ave|acc|max|min)\b/.test(r.when);

/** 한 파일(atmos·wave)에서 기록 여러 개 받아 해독. 붙어 있는 기록은 범위 요청 하나로 묶는다. 파일이 아직 없으면 null. */
export async function fetchRecords(d: GfsDeps, url: string, keys: readonly string[]): Promise<Map<string, Grib2Field> | null> {
  const idxRes = await get(d, `${url}.idx`);
  if (!idxRes) return null;
  const idx = parseIdx(await idxRes.text());
  const recs = keys.map((key) => {
    const rec = idx.find((r) => r.key === key && isInstant(r));
    if (!rec) throw new Error(`${url.replace(GFS_BASE, '')} 목록에 ${key} 없음`);
    return { key, rec };
  });
  recs.sort((a, b) => a.rec.start - b.rec.start);
  const groups: { start: number; end: number | null; keys: string[] }[] = [];
  for (const { key, rec } of recs) {
    const last = groups.at(-1);
    if (last && last.end !== null && last.end + 1 === rec.start) {
      last.end = rec.end;
      last.keys.push(key);
    } else groups.push({ start: rec.start, end: rec.end, keys: [key] });
  }
  const out = new Map<string, Grib2Field>();
  for (const g of groups) {
    const r = await get(d, url, `${g.start}-${g.end ?? ''}`);
    if (!r) return null;
    const fields = decodeGrib2(Buffer.from(await r.arrayBuffer()));
    if (fields.length !== g.keys.length) throw new Error(`${g.keys.join(', ')}: GRIB2 기록 ${fields.length}개 (기대 ${g.keys.length})`);
    fields.forEach((f, i) => {
      if (f.ni !== 1440 || f.nj !== 721 || f.la1 !== 90 || f.lo1 !== 0 || f.scan !== 0) throw new Error(`${g.keys[i]}: 격자가 0.25° 전구(1440×721, 90N·0E 북→남)가 아님`);
      out.set(g.keys[i], f);
    });
  }
  return out;
}

/** 0.25° 전구 원본(북→남, 경도 0~359.75) → 제품 격자(남→북, 서→동)의 같은 격자점 값. */
export function cut(values: Float32Array, g: TargetGrid, offset = 0): Float32Array {
  const out = new Float32Array(g.nlat * g.nlon);
  for (let j = 0; j < g.nlat; j++) {
    const lat = g.lat0 + j * g.dlat;
    const row = Math.round((90 - lat) / 0.25);
    for (let i = 0; i < g.nlon; i++) {
      const lon = (((g.lon0 + i * g.dlon) % 360) + 360) % 360;
      const col = Math.round(lon / 0.25) % 1440;
      out[j * g.nlon + i] = values[row * 1440 + col] + offset;
    }
  }
  return out;
}

export interface GfsCollected {
  issued: string; // 주기 KST "YYYYMMDDHH"
  cycle: string; // 주기 UTC "YYYYMMDDHH"
  times: { t: string; bufs: Map<string, Buffer> }[]; // 제품 id → int16 층 묶음
}

/** 한 시각: 기록 받기 → 제품마다 잘라 묶기. 대기 파일이 없으면 null (그 시각부터 아직 안 나옴). */
async function oneStep(d: GfsDeps, cyc: Date, fh: number): Promise<GfsCollected['times'][number] | null> {
  const log = d.log ?? (() => {});
  const atm = await fetchRecords(d, atmosUrl(cyc, fh), ATMOS_KEYS);
  if (!atm) return null;
  let wav: Map<string, Grib2Field> | null = null;
  try {
    wav = await fetchRecords(d, waveUrl(cyc, fh), ['HTSGW:surface']);
  } catch (e) {
    log(`f${fh} 파고 비워 둠: ${(e as Error).message}`);
  }
  const t = kstYmdh(new Date(cyc.getTime() + fh * 3600_000));
  const bufs = new Map<string, Buffer>();
  const A = (k: (typeof ATMOS_KEYS)[number]) => atm.get(k)!.values;
  // 원본 격자에서 먼저 층을 만든 뒤 제품마다 자른다
  const tcdc = A('TCDC:entire atmosphere');
  const prate = A('PRATE:surface'), crain = A('CRAIN:surface'), csnow = A('CSNOW:surface'), cfrzr = A('CFRZR:surface'), cicep = A('CICEP:surface');
  const sky = new Float32Array(tcdc.length);
  const pty = new Float32Array(tcdc.length);
  for (let k = 0; k < tcdc.length; k++) {
    sky[k] = skyOf(tcdc[k]);
    pty[k] = ptyOf(prate[k], crain[k], csnow[k], cfrzr[k], cicep[k]);
  }
  const src: Record<(typeof GFS_LAYERS)[number]['id'], { values: Float32Array; offset?: number } | null> = {
    u: { values: A('UGRD:10 m above ground') },
    v: { values: A('VGRD:10 m above ground') },
    wav: wav?.get('HTSGW:surface') ? { values: wav.get('HTSGW:surface')!.values } : null,
    tmp: { values: A('TMP:2 m above ground'), offset: -273.15 },
    sky: { values: sky },
    pty: { values: pty },
    cld: { values: tcdc },
  };
  for (const p of PRODUCTS) {
    const n = p.grid.nlat * p.grid.nlon;
    const layers = GFS_LAYERS.map((L) => {
      const x = src[L.id];
      return { data: x ? cut(x.values, p.grid, x.offset ?? 0) : new Float32Array(n).fill(NaN), scale: L.scale };
    });
    bufs.set(p.id, packLayers(layers));
  }
  return { t, bufs };
}

/** 최신 주기를 고른다: f[maxHours] 까지 다 올라온 가장 최근 주기 (최대 4개 앞까지). */
export async function pickCycle(d: GfsDeps): Promise<Date> {
  const now = (d.now ?? (() => new Date()))();
  const maxHours = d.maxHours ?? MAX_HOURS;
  const log = d.log ?? (() => {});
  for (let k = 0; k < 4; k++) {
    const cyc = new Date(latestCycle(now).getTime() - k * 6 * 3600_000);
    const last = await get(d, `${atmosUrl(cyc, maxHours)}.idx`);
    if (last) return cyc;
    log(`주기 ${cycParts(cyc).ymd}${cycParts(cyc).hh}Z: 아직 다 안 올라옴`);
  }
  throw new Error('최근 24시간 GFS 주기를 찾지 못함');
}

/** 주기 하나를 f000 ~ f[maxHours] 3시간 간격으로 받는다 (동시에 [concurrency]개). */
export async function collectGfs(d: GfsDeps, cyc?: Date): Promise<GfsCollected> {
  const log = d.log ?? (() => {});
  const maxHours = d.maxHours ?? MAX_HOURS;
  const minSteps = d.minSteps ?? 41; // 5일
  const c = cyc ?? (await pickCycle(d));
  const cycle = `${cycParts(c).ymd}${cycParts(c).hh}`;
  log(`GFS 주기 ${cycle}Z (KST ${kstYmdh(c)}): 받기 시작`);
  const hours: number[] = [];
  for (let h = 0; h <= maxHours; h += STEP_HOURS) hours.push(h);
  const results: (GfsCollected['times'][number] | null)[] = new Array(hours.length).fill(null);
  let next = 0;
  let done = 0;
  const workers = Array.from({ length: d.concurrency ?? 4 }, async () => {
    while (next < hours.length) {
      const i = next++;
      results[i] = await oneStep(d, c, hours[i]);
      if (++done % 10 === 0) log(`${done}/${hours.length}시각`);
    }
  });
  await Promise.all(workers);
  // 중간에 빠진 시각이 있으면 거기까지만 (뒤쪽은 시간이 끊겨 쓸 수 없음)
  const times: GfsCollected['times'] = [];
  for (const r of results) {
    if (!r) break;
    times.push(r);
  }
  if (times.length < minSteps) throw new Error(`주기 ${cycle}Z: ${times.length}시각만 받음 (최소 ${minSteps})`);
  log(`주기 ${cycle}Z: ${times.length}시각 (${times[0].t} ~ ${times.at(-1)!.t} KST)`);
  return { issued: kstYmdh(c), cycle, times };
}

export interface GfsManifest {
  version: 1;
  source: string;
  product: string;
  issued: string;
  cycle: string;
  generated: string;
  grid: TargetGrid & { order: string };
  encoding: string;
  missing: number;
  layers: { id: string; src: string; scale: number; unit: string; note: string }[];
  times: { t: string; file: string }[];
}

export function makeGfsManifest(c: GfsCollected, p: Product, generated: Date): GfsManifest {
  return {
    version: 1,
    source: 'NOAA GFS 0.25° (AWS Open Data, noaa-gfs-bdp-pds) · 파고 GFS-Wave · 하늘·강수형태는 기상청 기준으로 나눔',
    product: p.id,
    issued: c.issued,
    cycle: c.cycle,
    generated: generated.toISOString(),
    grid: { ...p.grid, order: '남서쪽 끝부터 한 줄씩 북쪽으로, 줄 안에서는 서→동' },
    encoding: 'gzip으로 압축한 int16 little-endian, layers 순서대로 이어 붙임, 값 = 정수 × scale',
    missing: MISSING_I16,
    layers: GFS_LAYERS.map(({ id, src, scale, unit, note }) => ({ id, src, scale, unit, note })),
    times: c.times.map(({ t }) => ({ t, file: `${c.issued}/${t}.bin.gz` })),
  };
}

export interface GfsState {
  cycle?: string;
  published: { issued: string; files: string[] }[]; // 오래된 것부터
}

export function readGfsState(outDir: string): GfsState {
  try {
    return JSON.parse(readFileSync(join(outDir, 'gfs-state.json'), 'utf8')) as GfsState;
  } catch {
    return { published: [] };
  }
}

function writeAtomic(path: string, data: string | Buffer) {
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
}

/** 이미 받은 주기면 건너뛴다. */
export function gfsAlreadyDone(outDir: string, cycle: string): boolean {
  return existsSync(join(outDir, 'gfs-state.json')) && readGfsState(outDir).cycle === cycle;
}

/**
 * 내놓기: 제품마다 시각 파일 먼저, manifest.json 맨 나중. 발표 [keep]개만 남긴다.
 * 저장소 경로: gfs/v1/<제품>/manifest.json, gfs/v1/<제품>/<발표>/<시각>.bin.gz
 */
export async function publishGfs(c: GfsCollected, o: { outDir: string; store?: Store | null; now?: Date; keep?: number; log?: (s: string) => void }) {
  const log = o.log ?? (() => {});
  const keep = o.keep ?? 2;
  const state = readGfsState(o.outDir);
  const names = c.times.map(({ t }) => `${t}.bin.gz`);
  let bytes = 0;
  for (const p of PRODUCTS) {
    const dir = join(o.outDir, GFS_PREFIX, p.id, c.issued);
    mkdirSync(dir, { recursive: true });
    for (const { t, bufs } of c.times) {
      const body = gzipSync(bufs.get(p.id)!);
      bytes += body.length;
      writeFileSync(join(dir, `${t}.bin.gz`), body);
      if (o.store) {
        await o.store.put(`${GFS_PREFIX}/${p.id}/${c.issued}/${t}.bin.gz`, body, {
          'content-type': 'application/gzip',
          'cache-control': 'public, max-age=604800, immutable',
        });
      }
    }
  }
  for (const p of PRODUCTS) {
    const json = JSON.stringify(makeGfsManifest(c, p, o.now ?? new Date()), null, 1);
    if (o.store) {
      await o.store.put(`${GFS_PREFIX}/${p.id}/manifest.json`, Buffer.from(json), {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
      });
    }
    writeAtomic(join(o.outDir, GFS_PREFIX, p.id, 'manifest.json'), json);
  }
  log(`${o.store ? '저장소에 올림' : '로컬에 씀'}: 제품 ${PRODUCTS.length}개 × ${c.times.length}시각, ${(bytes / 1e6).toFixed(1)}MB`);

  const published = state.published.filter((p) => p.issued !== c.issued);
  published.push({ issued: c.issued, files: names });
  while (published.length > keep) {
    const old = published.shift()!;
    for (const p of PRODUCTS) {
      if (o.store) for (const f of old.files) await o.store.del(`${GFS_PREFIX}/${p.id}/${old.issued}/${f}`);
      rmSync(join(o.outDir, GFS_PREFIX, p.id, old.issued), { recursive: true, force: true });
    }
    log(`지난 발표 ${old.issued} 지움`);
  }
  const stateJson = JSON.stringify({ cycle: c.cycle, published } satisfies GfsState, null, 1);
  // 상태도 저장소에 둔다 (GitHub Actions 다음 실행이 읽음, v0.6.0)
  if (o.store) await o.store.put(`${GFS_PREFIX}/state.json`, Buffer.from(stateJson), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' });
  writeAtomic(join(o.outDir, 'gfs-state.json'), stateJson);
}
