import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { kmaGridXY, KMA_NX, KMA_NY } from '../src/lambert.ts';
import { parseGrid, isEmptyGrid, detectRowOrder, cellIndex, regrid, precomputeXY, packLayers, unpackLayer, KOREA_SEA, SEA_POINTS, LAND_POINTS, type RowOrder } from '../src/regrid.ts';
import { signV4, r2Store } from '../src/r2.ts';
import { gitStore, rawManifestUrl } from '../src/git_store.ts';
import { seedState } from '../src/remote_state.ts';
import { execFileSync } from 'node:child_process';
import { collect, publish, alreadyDone, fetchGrid, FatalError, PREFIX, type Manifest } from '../src/factory.ts';

const N = KMA_NX * KMA_NY;
const near = (la: number, lo: number) => {
  const { x, y } = kmaGridXY(la, lo);
  return [Math.round(x) - 1, Math.round(y) - 1] as const;
};

test('람베르트: 서울 (60,127) · 부산 (98,76) — 기상청 공식 격자 번호', () => {
  const s = kmaGridXY(37.5665, 126.978);
  assert.deepEqual([Math.round(s.x), Math.round(s.y)], [60, 127]);
  const b = kmaGridXY(35.1796, 129.0756);
  assert.deepEqual([Math.round(b.x), Math.round(b.y)], [98, 76]);
});

test('격자 글자: 149×253개만 받아들이고 -99 이하는 결측, 모두 0이면 빈 격자', () => {
  const row = Array(KMA_NX).fill('1.5').join(', ');
  const g = parseGrid('# head\n' + Array(KMA_NY).fill(row).join('\n'))!;
  assert.equal(g.length, N);
  assert.equal(g[0], 1.5);
  assert.equal(parseGrid('{"result":{"status":403}}'), null);
  assert.equal(parseGrid(Array(10).fill(row).join('\n')), null);
  const z = parseGrid(Array(KMA_NY).fill(Array(KMA_NX).fill('0').join(',')).join('\n'))!;
  assert.equal(isEmptyGrid(z), true);
  const m = parseGrid(Array(KMA_NY).fill(Array(KMA_NX).fill('-99.0').join(',')).join('\n'))!;
  assert.ok(Number.isNaN(m[5]));
  assert.equal(isEmptyGrid(m), true);
  assert.equal(isEmptyGrid(g), false);
});

/** 바다 지점에만 파고가 있는 가짜 격자 (그 둘레 칸까지). */
function fakeWav(order: RowOrder): Float32Array {
  const g = new Float32Array(N).fill(NaN);
  for (const [la, lo] of SEA_POINTS) {
    const [x0, y0] = near(la, lo);
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) g[cellIndex(x0 + dx, y0 + dy, order)] = 1.2;
  }
  return g;
}

test('줄 순서: 파고가 바다에만 있는 것으로 남쪽부터/북쪽부터를 가려낸다', () => {
  assert.equal(detectRowOrder(fakeWav('south')), 'south');
  assert.equal(detectRowOrder(fakeWav('north')), 'north');
  assert.equal(detectRowOrder(new Float32Array(N).fill(1)), null); // 육지에도 값 → 형식 이상
  assert.ok(LAND_POINTS.length >= 3);
});

test('위경도 격자로 옮기기: 값 = 격자 x 번호면 서울 위치에서 59 근처, 결측 칸은 비움', () => {
  const g = new Float32Array(N);
  for (let y = 0; y < KMA_NY; y++) for (let x = 0; x < KMA_NX; x++) g[cellIndex(x, y, 'south')] = x;
  const t = { lat0: 37.55, lon0: 126.95, dlat: 0.05, dlon: 0.05, nlat: 2, nlon: 2 };
  const out = regrid(g, 'south', precomputeXY(t), 'linear');
  assert.ok(Math.abs(out[0] - 59) < 1.5, `got ${out[0]}`);
  const empty = regrid(new Float32Array(N).fill(NaN), 'south', precomputeXY(t), 'linear');
  assert.ok(Number.isNaN(empty[0]));
  const nn = regrid(g, 'south', precomputeXY(t), 'nearest');
  assert.equal(nn[0] % 1, 0);
});

test('int16 묶기: 0.1 단위로 되돌아오고 결측은 결측', () => {
  const a = Float32Array.from([1.23, -7.5, NaN]);
  const b = Float32Array.from([3, 0, 4]);
  const buf = packLayers([
    { data: a, scale: 0.1 },
    { data: b, scale: 1 },
  ]);
  assert.equal(buf.length, 12);
  const a2 = unpackLayer(buf, 0, 3, 0.1);
  assert.ok(Math.abs(a2[0] - 1.2) < 1e-6 && Math.abs(a2[1] + 7.5) < 1e-6 && Number.isNaN(a2[2]));
  assert.deepEqual([...unpackLayer(buf, 1, 3, 1)], [3, 0, 4]);
});

test('AWS 서명 v4: AWS 문서 예시(GET /test.txt)와 같은 서명', () => {
  const auth = signV4({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    headers: {
      range: 'bytes=0-9',
      'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'x-amz-date': '20130524T000000Z',
    },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    amzDate: '20130524T000000Z',
    region: 'us-east-1',
    service: 's3',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  });
  assert.match(auth, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date/);
  assert.match(auth, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
});

test('R2: 주소·머리글, 403은 다시 하지 않음, 지우기 404는 괜찮음', async () => {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  let status = 200;
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method!, headers: init.headers as Record<string, string> });
    return new Response('x', { status });
  }) as unknown as typeof fetch;
  const s = r2Store({ accountId: 'acc', accessKeyId: 'AK', secretAccessKey: 'SK', bucket: 'wx' }, fake, () => '20261217T000000Z');
  await s.put('wx/v1/manifest.json', Buffer.from('{}'), { 'content-type': 'application/json' });
  assert.equal(calls[0].url, 'https://acc.r2.cloudflarestorage.com/wx/wx/v1/manifest.json');
  assert.equal(calls[0].method, 'PUT');
  assert.match(calls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AK\/20261217\/auto\/s3\/aws4_request/);
  assert.ok(!JSON.stringify(calls).includes('SK'));
  status = 404;
  await s.del('wx/v1/old.bin');
  status = 403;
  const before = calls.length;
  await assert.rejects(s.put('a', Buffer.from('1'), {}), /403/);
  assert.equal(calls.length, before + 1);
});

// ---- 자료 공장 전체 흐름 (가짜 API허브) ----

const gridText = (g: Float32Array) => {
  const lines: string[] = [];
  for (let y = 0; y < KMA_NY; y++) lines.push(Array.from(g.subarray(y * KMA_NX, (y + 1) * KMA_NX), (v) => (Number.isNaN(v) ? '-99.00' : v.toFixed(1))).join(', '));
  return '#START7777\n' + lines.join('\n') + '\n#7777END\n';
};

/** tmfc 발표가 [hours]시간 뒤까지 값이 있는 가짜 API허브. emptyIssues 의 발표는 모두 0. */
function fakeHub(o: { hours: number; emptyIssues?: string[]; failOnce?: string; status?: number; zeroAt?: string; failAlways?: string }) {
  const wav = gridText(fakeWav('south'));
  const full = gridText(new Float32Array(N).fill(3));
  const zero = gridText(new Float32Array(N));
  const seen: string[] = [];
  let failed = false;
  const fn = (async (url: string) => {
    const u = new URL(url);
    const tmfc = u.searchParams.get('tmfc')!, tmef = u.searchParams.get('tmef')!, v = u.searchParams.get('vars')!;
    seen.push(`${tmfc}/${tmef}/${v}`);
    if (o.status) return new Response('{"result":{"status":403,"message":"활용신청이 필요한 API"}} key=' + u.searchParams.get('authKey'), { status: o.status });
    if (o.failOnce && !failed && `${tmef}/${v}` === o.failOnce) {
      failed = true;
      throw new Error('TimeoutError');
    }
    if (o.failAlways === `${tmef}/${v}`) return new Response('Gateway Timeout', { status: 504 });
    if (o.zeroAt === `${tmef}/${v}`) return new Response(zero);
    const lead = (Date.UTC(+tmef.slice(0, 4), +tmef.slice(4, 6) - 1, +tmef.slice(6, 8), +tmef.slice(8)) - Date.UTC(+tmfc.slice(0, 4), +tmfc.slice(4, 6) - 1, +tmfc.slice(6, 8), +tmfc.slice(8))) / 3600_000;
    if (o.emptyIssues?.includes(tmfc) || lead > o.hours) return new Response(zero);
    return new Response(v === 'WAV' ? wav : full);
  }) as unknown as typeof fetch;
  return { fn, seen };
}

// 2026-12-17 14:20 KST = 05:20 UTC → 최신 발표 14시(15분 지남), 지금 시각 14시
const NOW = new Date(Date.UTC(2026, 11, 17, 5, 20));
const base = { key: 'SECRETKEY', now: () => NOW, sleep: async () => {}, gapMs: 0 };

test('자료 공장: 지금 시각부터 빈 격자(모두 0)가 나올 때까지 받고, 층 5개를 묶는다', async () => {
  const hub = fakeHub({ hours: 30 });
  const c = await collect({ ...base, fetchFn: hub.fn, minSteps: 5 });
  assert.equal(c.issued, '2026121714');
  assert.equal(c.rowOrder, 'south');
  assert.equal(c.times[0].t, '2026121715'); // 발표 +1시간
  assert.equal(c.times.at(-1)!.t, '2026121820'); // +30시간
  assert.equal(c.times.length, 30);
  const n = KOREA_SEA.nlat * KOREA_SEA.nlon;
  assert.equal(c.times[0].buf.length, 6 * n * 2);
  const u = unpackLayer(c.times[0].buf, 0, n, 0.1);
  assert.ok(u.some((x) => Math.abs(x - 3) < 1e-6));
  assert.ok(!hub.seen.some((s) => s.includes('SECRETKEY')));
});

test('자료 공장: 최신 발표가 아직 비어 있으면 3시간 앞 발표, 지난 시각은 건너뜀', async () => {
  const hub = fakeHub({ hours: 30, emptyIssues: ['2026121714'] });
  const c = await collect({ ...base, fetchFn: hub.fn, minSteps: 5 });
  assert.equal(c.issued, '2026121711');
  assert.equal(c.times[0].t, '2026121714'); // 11시 발표의 +3시간 = 지금
});

test('자료 공장: 시간 초과는 다시 받고, 403은 바로 멈추며 키는 메시지에 안 나옴', async () => {
  const hub = fakeHub({ hours: 6, failOnce: '2026121716/WAV' });
  const c = await collect({ ...base, fetchFn: hub.fn, minSteps: 3 });
  assert.equal(c.times.length, 6);
  assert.equal(hub.seen.filter((s) => s.endsWith('2026121716/WAV')).length, 2);
  const bad = fakeHub({ hours: 6, status: 403 });
  await assert.rejects(fetchGrid({ ...base, fetchFn: bad.fn }, '2026121714', '2026121715', 'UUU'), (e: Error) => e instanceof FatalError && !e.message.includes('SECRETKEY') && /403/.test(e.message));
});

test('자료 공장: 전국에 비가 없는 강수형태(모두 0)는 정상, 계속 실패하는 층은 그 시각만 비워 두고 계속', async () => {
  const logs: string[] = [];
  const hub = fakeHub({ hours: 6, zeroAt: '2026121716/PTY', failAlways: '2026121717/WAV' });
  const c = await collect({ ...base, fetchFn: hub.fn, minSteps: 3, log: (s) => logs.push(s) });
  assert.equal(c.times.length, 6);
  const n = KOREA_SEA.nlat * KOREA_SEA.nlon;
  const pty = unpackLayer(c.times[1].buf, 4, n, 1);
  assert.ok(pty.some((x) => x === 0));
  const wav = unpackLayer(c.times[2].buf, 2, n, 0.1);
  assert.ok(wav.every((x) => Number.isNaN(x)));
  assert.ok(logs.some((s) => s.includes('2026121717 WAV 비워 둠')));
});

test('자료 공장: 중간에 바람을 못 받으면 충분히 받은 데까지만 내놓는다', async () => {
  const hub = fakeHub({ hours: 10, failAlways: '2026121720/UUU' });
  const c = await collect({ ...base, fetchFn: hub.fn, minSteps: 3 });
  assert.equal(c.times.at(-1)!.t, '2026121719');
  const few = fakeHub({ hours: 10, failAlways: '2026121716/VVV' });
  await assert.rejects(collect({ ...base, fetchFn: few.fn, minSteps: 3 }), /받기 실패/);
});

test('자료 공장: 너무 적게 받으면 실패', async () => {
  const hub = fakeHub({ hours: 3 });
  await assert.rejects(collect({ ...base, fetchFn: hub.fn, minSteps: 24 }), /최소 24/);
});

test('내놓기: 시각 파일(gzip) 먼저·manifest 맨 나중, 발표 2개만 남기고 지움, 같은 발표면 건너뜀', async () => {
  const out = mkdtempSync(join(tmpdir(), 'wx-'));
  const puts: string[] = [], dels: string[] = [];
  const bodies = new Map<string, Buffer>();
  const store = {
    put: async (k: string, b: Buffer, h: Record<string, string>) => {
      puts.push(k);
      bodies.set(k, b);
      if (k.endsWith('.bin.gz')) assert.equal(h['content-type'], 'application/gzip');
    },
    del: async (k: string) => void dels.push(k),
  };
  const mk = (issued: string, ts: string[]) => ({ issued, rowOrder: 'south' as const, times: ts.map((t) => ({ t, buf: Buffer.from([1, 2, 3, 4]) })) });
  await publish(mk('2026121708', ['2026121709', '2026121710']), { outDir: out, store });
  await publish(mk('2026121711', ['2026121712']), { outDir: out, store });
  assert.deepEqual(puts.slice(-2), [`${PREFIX}/manifest.json`, `${PREFIX}/state.json`]); // 상태는 manifest 뒤 (v0.6.0)
  assert.deepEqual([...gunzipSync(bodies.get(`${PREFIX}/2026121711/2026121712.bin.gz`)!)], [1, 2, 3, 4]);
  assert.equal(dels.length, 0);
  await publish(mk('2026121714', ['2026121715']), { outDir: out, store, now: NOW });
  assert.deepEqual(dels, [`${PREFIX}/2026121708/2026121709.bin.gz`, `${PREFIX}/2026121708/2026121710.bin.gz`]);
  assert.equal(existsSync(join(out, PREFIX, '2026121708')), false);
  assert.equal(existsSync(join(out, PREFIX, '2026121711', '2026121712.bin.gz')), true);
  const m = JSON.parse(readFileSync(join(out, PREFIX, 'manifest.json'), 'utf8')) as Manifest;
  assert.equal(m.issued, '2026121714');
  assert.deepEqual(m.times, [{ t: '2026121715', file: '2026121714/2026121715.bin.gz' }]);
  assert.deepEqual(m.layers.map((l) => l.id), ['u', 'v', 'wav', 'sky', 'pty', 'tmp']);
  assert.equal(m.grid.nlat * m.grid.nlon, 141 * 161);
  assert.equal(alreadyDone(out, NOW), true);
  assert.equal(alreadyDone(out, new Date(NOW.getTime() + 3 * 3600_000)), false);
});

test('내놓기: R2 올리기가 실패하면 manifest·state는 그대로 (직전 자료 유지)', async () => {
  const out = mkdtempSync(join(tmpdir(), 'wx-'));
  const ok = { put: async () => {}, del: async () => {} };
  await publish({ issued: '2026121711', rowOrder: 'south', times: [{ t: '2026121712', buf: Buffer.from([1, 0]) }] }, { outDir: out, store: ok });
  const bad = { put: async () => Promise.reject(new Error('R2 PUT 실패')), del: async () => {} };
  await assert.rejects(publish({ issued: '2026121714', rowOrder: 'south', times: [{ t: '2026121715', buf: Buffer.from([1, 0]) }] }, { outDir: out, store: bad }));
  const m = JSON.parse(readFileSync(join(out, PREFIX, 'manifest.json'), 'utf8')) as Manifest;
  assert.equal(m.issued, '2026121711');
  assert.equal(JSON.parse(readFileSync(join(out, 'state.json'), 'utf8')).issued, '2026121711');
});

test('GitHub 저장소: 내놓을 때마다 커밋 1개짜리 main으로 강제 푸시, 지난 발표 파일은 빠짐', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wxgit-'));
  const remote = join(root, 'remote.git'), work = join(root, 'work'), out = join(root, 'out');
  const g = (...a: string[]) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '--bare', '-b', 'main', remote);
  g('clone', '-q', remote, work);
  g('-C', work, 'config', 'user.name', 't');
  g('-C', work, 'config', 'user.email', 't@t');
  const store = gitStore(work);
  const mk = (issued: string, t: string) => ({ issued, rowOrder: 'south' as const, times: [{ t, buf: Buffer.from([7, 0]) }] });
  await publish(mk('2026121708', '2026121709'), { outDir: out, store });
  await publish(mk('2026121711', '2026121712'), { outDir: out, store });
  await publish(mk('2026121714', '2026121715'), { outDir: out, store });
  assert.equal(g('-C', remote, 'rev-list', '--count', 'main').trim(), '1');
  const files = g('-C', remote, 'ls-tree', '-r', '--name-only', 'main').trim().split('\n').sort();
  assert.deepEqual(files, ['README.md', 'wx/v1/2026121711/2026121712.bin.gz', 'wx/v1/2026121714/2026121715.bin.gz', 'wx/v1/manifest.json', 'wx/v1/state.json']);
  const m = JSON.parse(g('-C', remote, 'show', 'main:wx/v1/manifest.json')) as Manifest;
  assert.equal(m.issued, '2026121714');
  assert.match(g('-C', remote, 'log', '-1', '--format=%s', 'main'), /발표 2026121714/);
  assert.equal(rawManifestUrl('https://github.com/pty3096/multtae-wx-data.git'), 'https://raw.githubusercontent.com/pty3096/multtae-wx-data/main/wx/v1/manifest.json');
  assert.equal(rawManifestUrl('git@github.com:a/b.git'), 'https://raw.githubusercontent.com/a/b/main/wx/v1/manifest.json');
});

test('GitHub Actions처럼 빈 컴퓨터에서: 저장소의 state.json으로 이어 가고, 상태가 없던 옛 발표 폴더는 정리', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wxact-'));
  const remote = join(root, 'remote.git');
  const g = (...a: string[]) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '--bare', '-b', 'main', remote);
  const clone = (name: string) => {
    const w = join(root, name);
    g('clone', '-q', remote, w);
    g('-C', w, 'config', 'user.name', 't');
    g('-C', w, 'config', 'user.email', 't@t');
    return w;
  };
  const mk = (issued: string, t: string) => ({ issued, rowOrder: 'south' as const, times: [{ t, buf: Buffer.from([7, 0]) }] });
  // Mac mini 시절: state.json 없이 올린 옛 폴더 2개가 저장소에 남아 있음
  const mac = clone('mac');
  for (const [i, t] of [['2026121702', '2026121703'], ['2026121705', '2026121706']]) {
    mkdirSync(join(mac, 'wx/v1', i), { recursive: true });
    writeFileSync(join(mac, 'wx/v1', i, `${t}.bin.gz`), 'x');
  }
  writeFileSync(join(mac, 'README.md'), 'old');
  g('-C', mac, 'add', '-A');
  g('-C', mac, 'commit', '-q', '-m', 'old');
  g('-C', mac, 'push', '-q', 'origin', 'main');
  // 1번째 Actions 실행: 상태 없음 → 옛 폴더를 지우고 새 발표만
  const run = async (name: string, issued: string, t: string) => {
    const w = clone(name);
    const out = join(root, `out-${name}`);
    const seeded = await seedState(join(out, 'state.json'), join(w, 'wx/v1/state.json'));
    await publish(mk(issued, t), { outDir: out, store: gitStore(w) });
    return seeded;
  };
  assert.equal(await run('a1', '2026121708', '2026121709'), false);
  const ls = () => g('-C', remote, 'ls-tree', '-r', '--name-only', 'main').trim().split('\n').sort();
  assert.deepEqual(ls(), ['README.md', 'wx/v1/2026121708/2026121709.bin.gz', 'wx/v1/manifest.json', 'wx/v1/state.json']);
  // 2·3번째 실행: 새 컴퓨터지만 저장소의 상태를 이어받아 발표 2개만 남김
  assert.equal(await run('a2', '2026121711', '2026121712'), true);
  assert.equal(await run('a3', '2026121714', '2026121715'), true);
  assert.deepEqual(ls(), ['README.md', 'wx/v1/2026121711/2026121712.bin.gz', 'wx/v1/2026121714/2026121715.bin.gz', 'wx/v1/manifest.json', 'wx/v1/state.json']);
  const st = JSON.parse(g('-C', remote, 'show', 'main:wx/v1/state.json'));
  assert.equal(st.issued, '2026121714');
  // 같은 발표가 이미 올라가 있으면 건너뜀 (상태를 받은 뒤 alreadyDone)
  const w = clone('a4');
  const out = join(root, 'out-a4');
  await seedState(join(out, 'state.json'), join(w, 'wx/v1/state.json'));
  assert.equal(alreadyDone(out, new Date('2026-12-17T05:40:00Z')), true); // 14:40 KST → 최신 발표 14시
});

test('상태 받기: 주소에서 받거나, 깨진 응답·없는 주소는 그냥 넘어감', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wxseed-'));
  const ok = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
  assert.equal(await seedState(join(root, 'a/gfs-state.json'), 'https://pub.example/gfs/v1/state.json', ok('{"cycle":"2026121800","published":[]}')), true);
  assert.equal(JSON.parse(readFileSync(join(root, 'a/gfs-state.json'), 'utf8')).cycle, '2026121800');
  assert.equal(await seedState(join(root, 'a/gfs-state.json'), 'https://pub.example/x', ok('{}')), false); // 이미 있으면 안 덮음
  assert.equal(await seedState(join(root, 'b.json'), 'https://pub.example/x', ok('nope', 404)), false);
  assert.equal(await seedState(join(root, 'c.json'), 'https://pub.example/x', ok('<html>')), false);
  assert.equal(existsSync(join(root, 'c.json')), false);
  assert.equal(await seedState(join(root, 'd.json'), undefined), false);
});
