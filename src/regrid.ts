/**
 * 기상청 격자 글자 → 숫자 배열, 줄 순서 알아내기, 위경도 규칙 격자로 옮기기, int16 묶기.
 */
import { KMA_NX, KMA_NY, kmaGridXY } from './lambert.ts';

/** 격자 글자를 149×253개 숫자로. 결측(-99 이하)은 NaN. 개수가 다르면 null(오류 글·잘린 응답). */
export function parseGrid(text: string): Float32Array | null {
  const out = new Float32Array(KMA_NX * KMA_NY);
  let n = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    for (const t of line.split(/[\s,]+/)) {
      if (t === '') continue;
      const v = Number(t);
      if (!Number.isFinite(v)) return null; // 숫자가 아닌 글자 → 격자가 아님
      if (n >= out.length) return null;
      out[n++] = v <= -99 ? NaN : v;
    }
  }
  return n === out.length ? out : null;
}

/** 값이 하나도 없는 격자(모두 결측이거나 모두 0). 예보 범위 밖 시각은 API허브가 0으로 채워 준다. */
export function isEmptyGrid(g: Float32Array): boolean {
  for (const v of g) if (!Number.isNaN(v) && v !== 0) return false;
  return true;
}

/** 줄 순서: 'south' = 첫 줄이 남쪽(ny=1), 'north' = 첫 줄이 북쪽(ny=253). x는 서→동으로 본다. */
export type RowOrder = 'south' | 'north';

export function cellIndex(x0: number, y0: number, order: RowOrder): number {
  return (order === 'south' ? y0 : KMA_NY - 1 - y0) * KMA_NX + x0;
}

function valueAt(g: Float32Array, lat: number, lon: number, order: RowOrder): number {
  const { x, y } = kmaGridXY(lat, lon);
  const x0 = Math.round(x) - 1, y0 = Math.round(y) - 1;
  if (x0 < 0 || y0 < 0 || x0 >= KMA_NX || y0 >= KMA_NY) return NaN;
  return g[cellIndex(x0, y0, order)];
}

/** 확실한 바다·육지 지점. 파고(WAV)는 바다에만 값이 있어 줄 순서를 가려낼 수 있다. */
export const SEA_POINTS: [number, number][] = [
  [37.8, 130.0], // 동해
  [36.0, 125.0], // 서해
  [33.9, 127.5], // 제주 해협
];
export const LAND_POINTS: [number, number][] = [
  [37.5665, 126.978], // 서울
  [36.35, 127.38], // 대전
  [35.87, 128.6], // 대구
];

/** 파고 격자로 줄 순서를 알아낸다. 두 순서 모두 맞지 않으면 null(형식이 바뀐 것). */
export function detectRowOrder(wav: Float32Array): RowOrder | null {
  for (const order of ['south', 'north'] as RowOrder[]) {
    const seaOk = SEA_POINTS.every(([la, lo]) => !Number.isNaN(valueAt(wav, la, lo, order)));
    const landOk = LAND_POINTS.every(([la, lo]) => Number.isNaN(valueAt(wav, la, lo, order)));
    if (seaOk && landOk) return order;
  }
  return null;
}

/** 앱이 쓰는 위경도 규칙 격자: 남서쪽 끝부터, 경도가 빨리 바뀜. */
export interface TargetGrid {
  lat0: number;
  lon0: number;
  dlat: number;
  dlon: number;
  nlat: number;
  nlon: number;
}

export const KOREA_SEA: TargetGrid = { lat0: 32, lon0: 124, dlat: 0.05, dlon: 0.05, nlat: 141, nlon: 161 }; // 32~39°N, 124~132°E

/** 격자 위치마다 기상청 격자 좌표(0부터)를 미리 계산해 둔다. */
export function precomputeXY(t: TargetGrid): Float64Array {
  const xy = new Float64Array(t.nlat * t.nlon * 2);
  for (let j = 0; j < t.nlat; j++) {
    for (let i = 0; i < t.nlon; i++) {
      const { x, y } = kmaGridXY(t.lat0 + j * t.dlat, t.lon0 + i * t.dlon);
      const k = (j * t.nlon + i) * 2;
      xy[k] = x - 1;
      xy[k + 1] = y - 1;
    }
  }
  return xy;
}

/**
 * 기상청 격자 → 위경도 격자.
 * 'linear'(바람·파고): 둘레 4칸 중 값이 있는 칸만 거리 가중 평균. 'nearest'(하늘·강수형태): 가장 가까운 칸.
 */
export function regrid(g: Float32Array, order: RowOrder, xy: Float64Array, mode: 'linear' | 'nearest'): Float32Array {
  const n = xy.length / 2;
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const fx = xy[2 * k], fy = xy[2 * k + 1];
    if (mode === 'nearest') {
      const x0 = Math.round(fx), y0 = Math.round(fy);
      out[k] = x0 < 0 || y0 < 0 || x0 >= KMA_NX || y0 >= KMA_NY ? NaN : g[cellIndex(x0, y0, order)];
      continue;
    }
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const ax = fx - x0, ay = fy - y0;
    let sum = 0, wsum = 0;
    for (const [dx, dy, w] of [
      [0, 0, (1 - ax) * (1 - ay)],
      [1, 0, ax * (1 - ay)],
      [0, 1, (1 - ax) * ay],
      [1, 1, ax * ay],
    ] as const) {
      const x = x0 + dx, y = y0 + dy;
      if (x < 0 || y < 0 || x >= KMA_NX || y >= KMA_NY || w === 0) continue;
      const v = g[cellIndex(x, y, order)];
      if (Number.isNaN(v)) continue;
      sum += v * w;
      wsum += w;
    }
    out[k] = wsum >= 0.25 ? sum / wsum : NaN; // 값 있는 칸이 너무 멀면 비움 (해안선이 번지지 않게)
  }
  return out;
}

export const MISSING_I16 = -32768;

/** 층들을 int16(little-endian)로 이어 붙인다. 값 = 정수 × scale, 결측 = -32768. */
export function packLayers(layers: { data: Float32Array; scale: number }[]): Buffer {
  const n = layers[0]?.data.length ?? 0;
  const buf = Buffer.alloc(layers.length * n * 2);
  let o = 0;
  for (const { data, scale } of layers) {
    for (let k = 0; k < n; k++, o += 2) {
      const v = data[k];
      buf.writeInt16LE(Number.isNaN(v) ? MISSING_I16 : Math.max(-32767, Math.min(32767, Math.round(v / scale))), o);
    }
  }
  return buf;
}

/** packLayers의 반대 (시험·확인용). */
export function unpackLayer(buf: Buffer, index: number, n: number, scale: number): Float32Array {
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const r = buf.readInt16LE((index * n + k) * 2);
    out[k] = r === MISSING_I16 ? NaN : r * scale;
  }
  return out;
}
