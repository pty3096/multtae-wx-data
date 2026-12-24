/**
 * 1단계 자료 공장: 최신 단기예보 발표의 바람·파고·하늘·강수형태 격자를 시각마다 받아
 * 위경도 격자로 옮기고 묶는다(collect). 다 받은 뒤에만 내놓고(publish) 실패하면 직전 자료를 그대로 둔다.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { addHours, latestShortBase, ymdh } from './grid_text.ts';
import { KMA_NX, KMA_NY } from './lambert.ts';
import { detectRowOrder, isEmptyGrid, KOREA_SEA, MISSING_I16, packLayers, parseGrid, precomputeXY, regrid, type RowOrder, type TargetGrid } from './regrid.ts';
import type { Store } from './r2.ts';

export const HUB = 'https://apihub.kma.go.kr';
export const PREFIX = 'wx/v1';

/** 앱에 주는 층. 순서대로 한 파일에 이어 붙인다. */
export const LAYERS = [
  { id: 'u', src: 'UUU', scale: 0.1, unit: 'm/s', mode: 'linear', note: '동서 바람 (동쪽 +)' },
  { id: 'v', src: 'VVV', scale: 0.1, unit: 'm/s', mode: 'linear', note: '남북 바람 (북쪽 +)' },
  { id: 'wav', src: 'WAV', scale: 0.1, unit: 'm', mode: 'linear', note: '파고 (바다만)' },
  { id: 'sky', src: 'SKY', scale: 1, unit: '', mode: 'nearest', note: '하늘 1 맑음 · 3 구름많음 · 4 흐림' },
  { id: 'pty', src: 'PTY', scale: 1, unit: '', mode: 'nearest', note: '강수형태 0 없음 · 1 비 · 2 비/눈 · 3 눈 · 4 소나기' },
  { id: 'tmp', src: 'TMP', scale: 0.1, unit: '°C', mode: 'linear', note: '기온 (육지와 해안만)' },
] as const;

export class FatalError extends Error {}

export interface Deps {
  key: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  gapMs?: number; // 요청 사이 쉼
  maxHours?: number; // 발표 뒤 몇 시간까지 시도할지
  minSteps?: number; // 이보다 적게 받으면 실패로 본다
  target?: TargetGrid;
}

export interface Collected {
  issued: string; // 발표 시각 KST "YYYYMMDDHH"
  rowOrder: RowOrder;
  times: { t: string; buf: Buffer }[];
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 격자 하나 받기. 시간 초과·서버 오류·잘린 응답은 3번까지 다시. 401·403은 바로 멈춤. 'empty' = 예보 범위 밖. */
export async function fetchGrid(d: Deps, tmfc: string, tmef: string, v: string): Promise<Float32Array | 'empty'> {
  const fetchFn = d.fetchFn ?? fetch;
  const sleep = d.sleep ?? sleepReal;
  const url = `${HUB}/api/typ01/cgi-bin/url/nph-dfs_shrt_grd?tmfc=${tmfc}&tmef=${tmef}&vars=${v}&authKey=${encodeURIComponent(d.key)}`;
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetchFn(url, { signal: AbortSignal.timeout(120_000) });
      const text = await r.text();
      if (r.status === 401 || r.status === 403) throw new FatalError(`API허브 ${r.status}: ${text.slice(0, 160).replaceAll(d.key, '***')}`);
      if (r.ok) {
        const g = parseGrid(text);
        if (g) return isEmptyGrid(g) ? 'empty' : g;
        last = `격자가 아닌 응답 ${text.length}자`;
      } else last = `HTTP ${r.status}`;
    } catch (e) {
      if (e instanceof FatalError) throw e;
      last = String(e).replaceAll(d.key, '***');
    }
    if (attempt < 3) await sleep(attempt * 10_000); // 504 같은 일시 장애는 조금 기다리면 풀린다
  }
  throw new Error(`${v} ${tmef} 받기 실패 (3번): ${last}`);
}

/** 발표 하나를 끝까지 받는다. 최신 발표가 아직 비어 있으면 3시간 앞 발표로. */
export async function collect(d: Deps): Promise<Collected> {
  const now = (d.now ?? (() => new Date()))();
  const log = d.log ?? (() => {});
  const sleep = d.sleep ?? sleepReal;
  const gap = d.gapMs ?? 200;
  const maxHours = d.maxHours ?? 120;
  const minSteps = d.minSteps ?? 24;
  const target = d.target ?? KOREA_SEA;
  const xy = precomputeXY(target);
  const nowKst = new Date(now.getTime() + 9 * 3600_000);
  const nowHour = new Date(Date.UTC(nowKst.getUTCFullYear(), nowKst.getUTCMonth(), nowKst.getUTCDate(), nowKst.getUTCHours()));

  const latest = latestShortBase(now);
  for (const base of [latest, addHours(latest, -3)]) {
    const tmfc = ymdh(base);
    // 지난 시각은 빼고 지금 시각부터 (발표 1시간 뒤보다 이르지 않게)
    let h = Math.max(1, Math.round((nowHour.getTime() - base.getTime()) / 3600_000));
    const first = await fetchGrid(d, tmfc, ymdh(addHours(base, h)), 'UUU');
    if (first === 'empty') {
      log(`발표 ${tmfc}: 아직 비어 있음`);
      continue;
    }
    log(`발표 ${tmfc}: 받기 시작 (+${h}시간부터)`);
    let order: RowOrder | null = null;
    const times: Collected['times'] = [];
    for (; h <= maxHours; h++) {
      const tmef = ymdh(addHours(base, h));
      const grids: Float32Array[] = [];
      let end = false;
      for (const L of LAYERS) {
        const wind = L.src === 'UUU' || L.src === 'VVV';
        let g: Float32Array | 'empty';
        try {
          g = times.length === 0 && L.src === 'UUU' ? first : await fetchGrid(d, tmfc, tmef, L.src);
        } catch (e) {
          if (e instanceof FatalError) throw e;
          // 바람을 못 받으면 여기까지만 (충분히 받았으면 내놓는다), 다른 층은 그 시각만 비워 둔다
          if (wind && times.length >= minSteps) {
            log(`${tmef} 바람 받기 실패라 여기까지: ${(e as Error).message}`);
            end = true;
            break;
          }
          if (wind) throw e;
          log(`${tmef} ${L.src} 비워 둠: ${(e as Error).message}`);
          g = new Float32Array(KMA_NX * KMA_NY).fill(NaN);
        }
        if (g === 'empty') {
          if (wind) {
            end = true; // 바람이 없으면 예보 끝
            break;
          }
          // 강수형태는 전국에 비가 없으면 모두 0이 정상. 다른 층은 그 시각만 비워 둔다
          if (L.src === 'PTY') g = new Float32Array(KMA_NX * KMA_NY);
          else {
            log(`${tmef} ${L.src} 비어 있어 비워 둠`);
            g = new Float32Array(KMA_NX * KMA_NY).fill(NaN);
          }
        }
        grids.push(g);
        await sleep(gap);
      }
      if (end) break;
      if (!order) {
        order = detectRowOrder(grids[2]);
        if (!order) throw new FatalError('파고 격자로 줄 순서를 알 수 없어요 (자료 형식이 바뀌었는지 npm run check 로 확인)');
        log(`줄 순서: ${order === 'south' ? '남쪽부터' : '북쪽부터'}`);
      }
      const packed = packLayers(LAYERS.map((L, i) => ({ data: regrid(grids[i], order!, xy, L.mode), scale: L.scale })));
      times.push({ t: tmef, buf: packed });
    }
    if (times.length < minSteps) throw new Error(`발표 ${tmfc}: ${times.length}시각만 받음 (최소 ${minSteps})`);
    log(`발표 ${tmfc}: ${times.length}시각 (${times[0].t} ~ ${times.at(-1)!.t})`);
    return { issued: tmfc, rowOrder: order!, times };
  }
  throw new Error('최신·직전 발표 모두 비어 있어요');
}

export interface Manifest {
  version: 1;
  source: string;
  issued: string;
  generated: string;
  grid: TargetGrid & { order: string };
  encoding: string;
  missing: number;
  layers: { id: string; src: string; scale: number; unit: string; note: string }[];
  times: { t: string; file: string }[];
}

export function makeManifest(c: Collected, generated: Date, target: TargetGrid = KOREA_SEA): Manifest {
  return {
    version: 1,
    source: '기상청 API허브 단기예보 격자 (nph-dfs_shrt_grd)',
    issued: c.issued,
    generated: generated.toISOString(),
    grid: { ...target, order: '남서쪽 끝부터 한 줄씩 북쪽으로, 줄 안에서는 서→동' },
    encoding: 'gzip으로 압축한 int16 little-endian, layers 순서대로 이어 붙임, 값 = 정수 × scale',
    missing: MISSING_I16,
    layers: LAYERS.map(({ id, src, scale, unit, note }) => ({ id, src, scale, unit, note })),
    times: c.times.map(({ t }) => ({ t, file: `${c.issued}/${t}.bin.gz` })),
  };
}

export interface State {
  issued?: string;
  published: { issued: string; files: string[] }[]; // 오래된 것부터
}

export function readState(outDir: string): State {
  try {
    return JSON.parse(readFileSync(join(outDir, 'state.json'), 'utf8')) as State;
  } catch {
    return { published: [] };
  }
}

function writeAtomic(path: string, data: string | Buffer) {
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
}

/**
 * 내놓기: 시각 파일(gzip, 앱이 풀어 씀) 먼저, manifest.json 맨 나중 (앱은 manifest가 가리키는 것만 받으니 중간 상태가 안 보인다).
 * 발표 [keep]개만 남기고 오래된 것은 지운다 (받는 중인 앱이 있을 수 있어 직전 것은 남김).
 */
export async function publish(c: Collected, o: { outDir: string; store?: Store | null; now?: Date; keep?: number; log?: (s: string) => void }) {
  const log = o.log ?? (() => {});
  const keep = o.keep ?? 2;
  const state = readState(o.outDir);
  const manifest = makeManifest(c, o.now ?? new Date());
  const dir = join(o.outDir, PREFIX, c.issued);
  mkdirSync(dir, { recursive: true });
  const gz = c.times.map(({ t, buf }) => ({ name: `${t}.bin.gz`, body: gzipSync(buf) }));
  for (const { name, body } of gz) writeFileSync(join(dir, name), body);
  const manifestJson = JSON.stringify(manifest, null, 1);

  if (o.store) {
    for (const { name, body } of gz) {
      await o.store.put(`${PREFIX}/${c.issued}/${name}`, body, {
        'content-type': 'application/gzip',
        'cache-control': 'public, max-age=604800, immutable',
      });
    }
    await o.store.put(`${PREFIX}/manifest.json`, Buffer.from(manifestJson), {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=300',
    });
    log(`저장소: ${c.times.length}개 + manifest.json 넣음`);
  }
  writeAtomic(join(o.outDir, PREFIX, 'manifest.json'), manifestJson);

  const published = state.published.filter((p) => p.issued !== c.issued);
  published.push({ issued: c.issued, files: gz.map(({ name }) => name) });
  while (published.length > keep) {
    const old = published.shift()!;
    if (o.store) for (const f of old.files) await o.store.del(`${PREFIX}/${old.issued}/${f}`);
    rmSync(join(o.outDir, PREFIX, old.issued), { recursive: true, force: true });
    log(`지난 발표 ${old.issued} 지움`);
  }
  const stateJson = JSON.stringify({ issued: c.issued, published } satisfies State, null, 1);
  if (o.store) {
    // 상태도 저장소에 둔다: 매번 빈 컴퓨터로 도는 GitHub Actions가 다음 실행 때 읽는다 (v0.6.0)
    await o.store.put(`${PREFIX}/state.json`, Buffer.from(stateJson), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' });
    await o.store.prune?.(PREFIX, published.map((p) => p.issued));
  }
  if (o.store?.flush) await o.store.flush(`발표 ${c.issued} · ${c.times.length}시각`);
  writeAtomic(join(o.outDir, 'state.json'), stateJson);
}

/** 새 발표가 없으면 건너뛴다 (state.json 의 issued 가 최신 발표와 같을 때). */
export function alreadyDone(outDir: string, now: Date): boolean {
  if (!existsSync(join(outDir, 'state.json'))) return false;
  return readState(outDir).issued === ymdh(latestShortBase(now));
}
