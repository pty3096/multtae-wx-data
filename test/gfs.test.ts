import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { decodeGrib2 } from '../src/grib2.ts';
import { atmosUrl, ptyOf, skyOf, collectGfs, cut, gfsAlreadyDone, GFS_PREFIX, kstYmdh, latestCycle, parseIdx, pickCycle, PRODUCTS, publishGfs, waveUrl } from '../src/gfs.ts';
import type { Store } from '../src/r2.ts';

const fixture = readFileSync(new URL('./fixtures/small.grib2', import.meta.url));
// eccodes 로 만든 8×5 격자 4개: 복합+공간차분, JPEG2000+비트맵, 단순, 복합+비트맵. 기대값도 eccodes 가 푼 값.
const expected: (number | null)[][] = JSON.parse(readFileSync(new URL('./fixtures/small.json', import.meta.url), 'utf8'));

test('GRIB2: 단순·복합(공간 차분)·JPEG2000 압축과 비트맵을 eccodes 와 같게 푼다', () => {
  const fs = decodeGrib2(fixture);
  assert.equal(fs.length, 4);
  fs.forEach((f, n) => {
    assert.deepEqual([f.ni, f.nj, f.la1, f.lo1, f.di, f.dj, f.scan], [8, 5, 2, 0, 1, 1, 0]);
    expected[n].forEach((e, k) => {
      if (e === null) assert.ok(Number.isNaN(f.values[k]), `${n}:${k} 비어야 함`);
      else assert.ok(Math.abs(f.values[k] - e) < 0.006, `${n}:${k} ${f.values[k]} ≠ ${e}`);
    });
  });
});

test('GFS 주기: 6시간 단위 내림, KST 표기', () => {
  assert.equal(latestCycle(new Date('2026-12-18T17:05:00Z')).toISOString(), '2026-12-18T12:00:00.000Z');
  assert.equal(kstYmdh(new Date('2026-12-18T18:00:00Z')), '2026121903');
  const c = new Date('2026-12-18T06:00:00Z');
  assert.match(atmosUrl(c, 3), /gfs\.20261218\/06\/atmos\/gfs\.t06z\.pgrb2\.0p25\.f003$/);
  assert.match(waveUrl(c, 240), /gfs\.20261218\/06\/wave\/gridded\/gfswave\.t06z\.global\.0p25\.f240\.grib2$/);
});

test('idx: 기록 이름과 바이트 범위 (마지막은 끝까지)', () => {
  const r = parseIdx('1:0:d=2026121806:PRMSL:mean sea level:anl:\n2:1000:d=2026121806:UGRD:10 m above ground:anl:\n3:2500:d=2026121806:VGRD:10 m above ground:anl:\n');
  assert.deepEqual(r[1], { key: 'UGRD:10 m above ground', when: 'anl', start: 1000, end: 2499 });
  assert.equal(r[2].end, null);
});

/** 0.25° 전구 가짜 격자: 값 = 위도*1000 + 경도 (북→남, 경도 0~359.75). */
function fakeGlobal(): Float32Array {
  const v = new Float32Array(1440 * 721);
  for (let r = 0; r < 721; r++) for (let c = 0; c < 1440; c++) v[r * 1440 + c] = (90 - r * 0.25) * 1000 + c * 0.25;
  return v;
}

test('구름·강수를 기상청 기준으로: 하늘 50%·80%, 강수 0.1mm/h·눈 섞임', () => {
  assert.deepEqual([0, 50, 51, 80, 81, 100].map(skyOf), [1, 1, 3, 3, 4, 4]);
  assert.ok(Number.isNaN(skyOf(NaN)));
  const mmh = (x: number) => x / 3600;
  assert.equal(ptyOf(mmh(0.05), 1, 0, 0, 0), 0, '아주 약하면 없음');
  assert.equal(ptyOf(mmh(1), 1, 0, 0, 0), 1);
  assert.equal(ptyOf(mmh(1), 0, 1, 0, 0), 3);
  assert.equal(ptyOf(mmh(1), 1, 1, 0, 0), 2);
  assert.equal(ptyOf(mmh(1), 0, 0, 1, 0), 1, '어는 비는 비');
  assert.equal(ptyOf(mmh(1), 0, 0, 0, 0), 1, '형태 표시가 없어도 내리면 비');
});

test('잘라 내기: 남→북·서→동, 서경은 360 을 더한 경도, -180 과 180 은 같은 값', () => {
  const g = PRODUCTS.find((p) => p.id === 'global')!.grid;
  const out = cut(fakeGlobal(), g);
  const at = (lat: number, lon: number) => out[(lat - g.lat0) * g.nlon + (lon - g.lon0)];
  assert.equal(at(-90, -180), -90000 + 180);
  assert.equal(at(37, 127), 37000 + 127);
  assert.equal(at(50, -30), 50000 + 330);
  assert.equal(at(10, 180), at(10, -180));
  const a = PRODUCTS.find((p) => p.id === 'asia')!.grid;
  const oa = cut(fakeGlobal(), a);
  assert.equal(oa[4 * a.nlon + 8], (a.lat0 + 1) * 1000 + a.lon0 + 2); // 0.25° 간격
});

/** 가짜 S3: idx 와 범위 요청에 작은 GRIB 대신 '0.25° 전구' 단순 압축 기록을 돌려준다. */
function grib025(value: number): Buffer {
  // 비트 0개 단순 압축이면 모든 칸 = R. 섹션을 손으로 짠다.
  const s = (num: number, body: Buffer) => {
    const h = Buffer.alloc(5);
    h.writeUInt32BE(5 + body.length);
    h[4] = num;
    return Buffer.concat([h, body]);
  };
  const s3 = Buffer.alloc(67);
  s3.writeUInt32BE(1440 * 721, 1); // 7~10: 점 개수
  s3.writeUInt16BE(0, 7); // 템플릿 3.0
  s3.writeUInt32BE(1440, 25);
  s3.writeUInt32BE(721, 29);
  s3.writeUInt32BE(90e6, 41);
  s3.writeUInt32BE(0, 45);
  s3.writeUInt32BE(250000, 58);
  s3.writeUInt32BE(250000, 62);
  s3[66] = 0;
  const s4 = Buffer.alloc(29);
  const s5 = Buffer.alloc(16);
  s5.writeUInt32BE(1440 * 721, 0);
  s5.writeUInt16BE(0, 4);
  s5.writeFloatBE(value, 6);
  s5[14] = 0; // nbits
  const s6 = Buffer.from([255]);
  const s7 = Buffer.alloc(0);
  const body = Buffer.concat([s(3, s3), s(4, s4), s(5, s5), s(6, s6), s(7, s7), Buffer.from('7777')]);
  const s0 = Buffer.alloc(16);
  s0.write('GRIB', 0, 'latin1');
  s0[6] = 0;
  s0[7] = 2;
  s0.writeBigUInt64BE(BigInt(16 + body.length), 8);
  return Buffer.concat([s0, body]);
}

function fakeS3(available: (fh: number) => boolean, waveBroken = false) {
  const vals: Record<string, number> = {
    'UGRD:10 m above ground': 3,
    'VGRD:10 m above ground': -4,
    'TMP:2 m above ground': 283.15,
    'HTSGW:surface': 1.5,
    'PRATE:surface': 0.001, // 3.6 mm/h
    'CRAIN:surface': 1,
    'TCDC:entire atmosphere': 70,
  };
  const calls: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push(url);
    const fh = Number(url.match(/\.f(\d{3})/)![1]);
    if (!available(fh)) return new Response('no', { status: 404 });
    const wave = url.includes('/wave/');
    if (wave && waveBroken) return new Response('x', { status: 500 });
    // 같은 이름의 평균 기록(ave)을 그 시각 값 뒤에 두어, 그 시각 값만 고르는지 본다
    const keys = wave
      ? ['HTSGW:surface:anl']
      : [
          'PRMSL:mean sea level:anl',
          'TMP:2 m above ground:anl',
          'PRATE:surface:anl',
          'PRATE:surface:0-3 hour ave fcst',
          'CSNOW:surface:anl',
          'CICEP:surface:anl',
          'CFRZR:surface:anl',
          'CRAIN:surface:anl',
          'UGRD:10 m above ground:anl',
          'VGRD:10 m above ground:anl',
          'TCDC:entire atmosphere:anl',
          'TCDC:entire atmosphere:0-3 hour ave fcst',
        ];
    const recs = keys.map((k) => grib025(k.includes('ave') ? 999 : (vals[k.split(':').slice(0, 2).join(':')] ?? 0)));
    if (url.endsWith('.idx')) {
      let o = 0;
      return new Response(keys.map((k, i) => `${i + 1}:${(o += i ? recs[i - 1].length : 0)}:d=x:${k}:`).join('\n'));
    }
    const range = String((init?.headers as Record<string, string>).range).match(/bytes=(\d+)-(\d*)/)!;
    const all = Buffer.concat(recs);
    return new Response(new Uint8Array(all.subarray(Number(range[1]), range[2] ? Number(range[2]) + 1 : undefined)));
  }) as typeof fetch;
  return { fetchFn, calls };
}

const quiet = { log: () => {}, sleep: async () => {} };

test('주기 고르기: 마지막 시각이 아직 없으면 6시간 앞 주기', async () => {
  let n = 0;
  const fetchFn = (async (url: string) => (url.includes('/12/') ? (n++, new Response('no', { status: 404 })) : new Response('1:0:d=x:A:b:'))) as typeof fetch;
  const c = await pickCycle({ ...quiet, fetchFn, now: () => new Date('2026-12-18T17:00:00Z'), maxHours: 12 });
  assert.equal(c.toISOString(), '2026-12-18T06:00:00.000Z');
  assert.equal(n, 1);
});

test('받기→내놓기: 제품 2개, 값과 단위(°C), manifest 는 맨 나중, 지난 발표 지우기', async () => {
  const { fetchFn } = fakeS3(() => true);
  const c = await collectGfs({ ...quiet, fetchFn, maxHours: 6, minSteps: 3 }, new Date('2026-12-18T06:00:00Z'));
  assert.equal(c.issued, '2026121815');
  assert.deepEqual(c.times.map((t) => t.t), ['2026121815', '2026121818', '2026121821']);
  const out = mkdtempSync(join(tmpdir(), 'gfs-'));
  const puts: string[] = [];
  const dels: string[] = [];
  const store: Store = { put: async (k) => void puts.push(k), del: async (k) => void dels.push(k) };
  await publishGfs(c, { outDir: out, store, keep: 1 });
  assert.equal(puts.length, 2 * 3 + 2 + 1);
  assert.ok(puts.at(-2)!.endsWith('manifest.json') && puts.at(-3)!.endsWith('manifest.json'));
  assert.equal(puts.at(-1), `${GFS_PREFIX}/state.json`); // 상태는 manifest 뒤 (v0.6.0)
  const m = JSON.parse(readFileSync(join(out, GFS_PREFIX, 'asia', 'manifest.json'), 'utf8'));
  assert.deepEqual(m.layers.map((l: { id: string }) => l.id), ['u', 'v', 'wav', 'tmp', 'sky', 'pty', 'cld']);
  const n = m.grid.nlat * m.grid.nlon;
  const buf = gunzipSync(readFileSync(join(out, GFS_PREFIX, 'asia', m.times[0].file)));
  assert.equal(buf.length, 7 * n * 2);
  const val = (L: number) => buf.readInt16LE(L * n * 2) * m.layers[L].scale;
  assert.deepEqual([0, 1, 2, 3].map((L) => Math.round(val(L) * 10) / 10), [3, -4, 1.5, 10]);
  assert.deepEqual([4, 5, 6].map(val), [3, 1, 70], '구름 70% = 구름많음, 비 3.6mm/h = 비 (평균 기록 999는 안 씀)');
  assert.equal(gfsAlreadyDone(out, '2026121806'), true);

  const c2 = { ...c, issued: '2026121821', cycle: '2026121812' };
  await publishGfs(c2, { outDir: out, store, keep: 1 });
  assert.equal(dels.length, 2 * 3);
  assert.ok(dels.every((k) => k.includes('/2026121815/')));
  assert.equal(existsSync(join(out, GFS_PREFIX, 'global', '2026121815')), false);
});

test('뒤쪽 시각이 아직 없으면 거기까지만, 너무 적으면 실패. 파고만 안 되면 비워 둔다', async () => {
  const cyc = new Date('2026-12-18T06:00:00Z');
  const part = fakeS3((fh) => fh <= 3);
  const c = await collectGfs({ ...quiet, fetchFn: part.fetchFn, maxHours: 9, minSteps: 2 }, cyc);
  assert.equal(c.times.length, 2);
  await assert.rejects(collectGfs({ ...quiet, fetchFn: part.fetchFn, maxHours: 9, minSteps: 3 }, cyc), /2시각만/);

  const logs: string[] = [];
  const broken = fakeS3(() => true, true);
  const w = await collectGfs({ ...quiet, log: (s) => logs.push(s), fetchFn: broken.fetchFn, maxHours: 0, minSteps: 1 }, cyc);
  const buf = w.times[0].bufs.get('global')!;
  const n = 181 * 361;
  assert.equal(buf.readInt16LE(2 * n * 2), -32768);
  assert.ok(logs.some((s) => s.includes('파고 비워 둠')));
});
