/**
 * GRIB2 해독기 (외부 패키지 없이). GFS 0.25° 격자에 필요한 만큼만:
 *  - 격자: 템플릿 3.0 (위경도 등간격)
 *  - 압축: 5.0 단순, 5.2/5.3 복합(+공간 차분), 5.40 JPEG2000 (vendor/jpeg2000 복사본)
 *  - 비트맵(6절)이 있으면 없는 칸은 NaN
 * 값 = (R + X·2^E) / 10^D.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface Grib2Field {
  discipline: number;
  category: number; // 4절 매개변수 분류
  parameter: number; // 4절 매개변수 번호
  ni: number; // 동서 칸 수
  nj: number; // 남북 칸 수
  la1: number; // 첫 칸 위도 (도)
  lo1: number; // 첫 칸 경도 (도)
  di: number;
  dj: number;
  scan: number; // 주사 방식 (0 = 북→남, 서→동)
  values: Float32Array; // ni·nj 개, 주사 순서 그대로
}

/** 부호-크기 표현 정수 (맨 위 비트가 부호). */
function signMag(b: Buffer, o: number, n: number): number {
  let v = 0;
  for (let k = 0; k < n; k++) v = v * 256 + b[o + k];
  const top = 2 ** (8 * n - 1);
  return v >= top ? -(v - top) : v;
}

class BitReader {
  private pos = 0; // 비트 위치
  private b: Buffer;
  constructor(b: Buffer, start: number) {
    this.b = b;
    this.pos = start * 8;
  }
  read(n: number): number {
    let v = 0;
    for (let k = 0; k < n; ) {
      const byte = this.b[this.pos >> 3];
      const off = this.pos & 7;
      const take = Math.min(8 - off, n - k);
      const bits = (byte >> (8 - off - take)) & ((1 << take) - 1);
      v = v * (1 << take) + bits;
      this.pos += take;
      k += take;
    }
    return v;
  }
  align() {
    this.pos = (this.pos + 7) & ~7;
  }
  get byte() {
    return this.pos >> 3;
  }
}

interface Drs {
  n: number; // 값 개수 (비트맵 1인 칸)
  template: number;
  r: number;
  e: number;
  d: number;
  nbits: number;
  sec: Buffer;
}

function unpackSimple(drs: Drs, data: Buffer): Float64Array {
  const out = new Float64Array(drs.n);
  if (drs.nbits === 0) return out;
  const br = new BitReader(data, 0);
  for (let k = 0; k < drs.n; k++) out[k] = br.read(drs.nbits);
  return out;
}

/** 템플릿 5.2/5.3 복합 압축. 빠진 값은 NaN. */
function unpackComplex(drs: Drs, data: Buffer): Float64Array {
  const s = drs.sec;
  const missingMgmt = s[22];
  const ng = s.readUInt32BE(31);
  const refW = s[35];
  const bitsW = s[36];
  const refL = s.readUInt32BE(37);
  const incL = s[41];
  const lastL = s.readUInt32BE(42);
  const bitsL = s[46];
  const order = drs.template === 3 ? s[47] : 0;
  const extra = drs.template === 3 ? s[48] : 0;
  const out = new Float64Array(drs.n);

  let o = 0;
  const ival: number[] = [];
  let minsd = 0;
  if (order > 0) {
    for (let k = 0; k < order; k++, o += extra) ival.push(signMag(data, o, extra));
    minsd = signMag(data, o, extra);
    o += extra;
  }
  const br = new BitReader(data, o);
  const refs = new Float64Array(ng);
  for (let g = 0; g < ng; g++) refs[g] = br.read(drs.nbits);
  br.align();
  const widths = new Uint8Array(ng);
  for (let g = 0; g < ng; g++) widths[g] = refW + br.read(bitsW);
  br.align();
  const lens = new Uint32Array(ng);
  for (let g = 0; g < ng; g++) lens[g] = refL + incL * br.read(bitsL);
  if (ng > 0) lens[ng - 1] = lastL;
  br.align();

  const miss1 = 2 ** drs.nbits - 1;
  let k = 0;
  for (let g = 0; g < ng; g++) {
    const w = widths[g];
    const len = lens[g];
    if (w === 0) {
      const v = missingMgmt === 1 && refs[g] === miss1 ? NaN : refs[g];
      for (let q = 0; q < len && k < drs.n; q++) out[k++] = v;
    } else {
      const mw = 2 ** w - 1;
      for (let q = 0; q < len && k < drs.n; q++) {
        const x = br.read(w);
        out[k++] = missingMgmt === 1 && x === mw ? NaN : refs[g] + x;
      }
    }
  }
  if (k !== drs.n) throw new Error(`GRIB2 복합 압축: 값 ${k}개 (기대 ${drs.n})`);

  if (order > 0) {
    // 공간 차분 되돌리기 (빠진 값은 건너뛴다)
    let seen = 0;
    let p1 = 0;
    let p2 = 0;
    for (let i = 0; i < out.length; i++) {
      if (Number.isNaN(out[i])) continue;
      let v: number;
      if (seen < order) v = ival[seen];
      else if (order === 1) v = out[i] + minsd + p1;
      else v = out[i] + minsd + 2 * p1 - p2;
      out[i] = v;
      p2 = p1;
      p1 = v;
      seen++;
    }
  }
  return out;
}

function unpackJpeg(drs: Drs, data: Buffer): Float64Array {
  if (drs.nbits === 0) return new Float64Array(drs.n);
  const { JpxImage } = require('../vendor/jpeg2000/jpx.cjs');
  const jpx = new JpxImage();
  jpx.parse(data);
  const out = new Float64Array(drs.n);
  let k = 0;
  // 타일이 여러 개면 위치대로 놓는다
  const w = jpx.width as number;
  for (const t of jpx.tiles as { left: number; top: number; width: number; height: number; raw: Float64Array }[]) {
    for (let y = 0; y < t.height; y++) for (let x = 0; x < t.width; x++) out[(t.top + y) * w + t.left + x] = t.raw[y * t.width + x];
    k += t.width * t.height;
  }
  if (k !== drs.n) throw new Error(`GRIB2 JPEG2000: 값 ${k}개 (기대 ${drs.n})`);
  return out;
}

/** GRIB2 메시지 하나(또는 이어 붙인 여러 개)를 해독한다. */
export function decodeGrib2(buf: Buffer): Grib2Field[] {
  const fields: Grib2Field[] = [];
  let at = 0;
  while (at + 16 <= buf.length) {
    if (buf.toString('latin1', at, at + 4) !== 'GRIB') {
      at++;
      continue;
    }
    if (buf[at + 7] !== 2) throw new Error('GRIB2 가 아님');
    const discipline = buf[at + 6];
    const total = Number(buf.readBigUInt64BE(at + 8));
    const end = at + total;
    let o = at + 16;
    let grid: Omit<Grib2Field, 'values' | 'discipline' | 'category' | 'parameter'> | null = null;
    let category = -1;
    let parameter = -1;
    let drs: Drs | null = null;
    let bitmap: Buffer | null = null;
    while (o < end - 4) {
      const len = buf.readUInt32BE(o);
      const num = buf[o + 4];
      const s = buf.subarray(o, o + len);
      if (num === 3) {
        const tpl = s.readUInt16BE(12);
        if (tpl !== 0) throw new Error(`GRIB2 격자 템플릿 3.${tpl} 은 모름`);
        grid = {
          ni: s.readUInt32BE(30),
          nj: s.readUInt32BE(34),
          la1: signMag(s, 46, 4) / 1e6,
          lo1: signMag(s, 50, 4) / 1e6,
          di: s.readUInt32BE(63) / 1e6,
          dj: s.readUInt32BE(67) / 1e6,
          scan: s[71],
        };
      } else if (num === 4) {
        category = s[9];
        parameter = s[10];
      } else if (num === 5) {
        drs = { n: s.readUInt32BE(5), template: s.readUInt16BE(9), r: s.readFloatBE(11), e: signMag(s, 15, 2), d: signMag(s, 17, 2), nbits: s[19], sec: s };
      } else if (num === 6) {
        const ind = s[5];
        if (ind === 0) bitmap = s.subarray(6);
        else if (ind !== 255) throw new Error(`GRIB2 비트맵 표시 ${ind} 은 모름`);
      } else if (num === 7) {
        if (!grid || !drs) throw new Error('GRIB2 3·5절 없이 7절');
        const data = s.subarray(5);
        let x: Float64Array;
        if (drs.template === 0) x = unpackSimple(drs, data);
        else if (drs.template === 2 || drs.template === 3) x = unpackComplex(drs, data);
        else if (drs.template === 40) x = unpackJpeg(drs, data);
        else throw new Error(`GRIB2 압축 템플릿 5.${drs.template} 은 모름`);
        const scale = 2 ** drs.e;
        const div = 10 ** drs.d;
        const n = grid.ni * grid.nj;
        const values = new Float32Array(n);
        if (bitmap) {
          let k = 0;
          for (let i = 0; i < n; i++) values[i] = (bitmap[i >> 3] >> (7 - (i & 7))) & 1 ? (drs.r + x[k++] * scale) / div : NaN;
        } else {
          if (x.length !== n) throw new Error(`GRIB2 값 ${x.length}개, 격자 ${n}칸`);
          for (let i = 0; i < n; i++) values[i] = (drs.r + x[i] * scale) / div;
        }
        fields.push({ discipline, category, parameter, ...grid, values });
      }
      o += len;
    }
    at = end;
  }
  return fields;
}
