/**
 * 1단계 자료 공장 실행.
 *
 *   npm run factory              # 새 발표가 있으면 받아서 out/ 에 저장하고 올림
 *     - WX_GIT_DIR 가 있으면 그 폴더(GitHub 공개 저장소)에 넣고 강제 푸시 (기본, tool/setup.sh 가 정함)
 *     - R2_* 가 있으면 Cloudflare R2
 *   npm run factory -- --force   # 이미 받은 발표여도 다시
 *   npm run factory -- --local   # 올리지 않고 out/ 에만
 *
 * 키: KMA_APIHUB_KEY (R2를 쓸 때만 R2_ACCOUNT_ID·R2_ACCESS_KEY_ID·R2_SECRET_ACCESS_KEY·R2_BUCKET). 값은 출력하지 않는다.
 * 실패하면 종료 코드 1, 직전 자료(out/·GitHub·R2)는 그대로.
 */
import { alreadyDone, collect, publish } from '../src/factory.ts';
import { r2ConfigFromEnv, r2Store, type Store } from '../src/r2.ts';
import { gitStore } from '../src/git_store.ts';
import { mask } from '../src/grid_text.ts';
import { seedState } from '../src/remote_state.ts';

const args = new Set(process.argv.slice(2));
const KEY = process.env.KMA_APIHUB_KEY ?? '';
const secrets = [KEY, process.env.R2_SECRET_ACCESS_KEY ?? '', process.env.R2_ACCESS_KEY_ID ?? ''].filter(Boolean);
const clean = (s: string) => secrets.reduce((acc, k) => mask(acc, k), s);
const stamp = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
const log = (s: string) => console.log(`[${stamp()} KST] ${clean(s)}`);
const OUT = process.env.WX_OUT_DIR || 'out';

if (!KEY) {
  log('KMA_APIHUB_KEY 가 없어요. ~/.config/weather-grid/env 에 키가 없으면 tool/setup.sh 를 다시 실행해 주세요.');
  process.exit(1);
}
const r2 = r2ConfigFromEnv(process.env);
const gitDir = process.env.WX_GIT_DIR;
const store: Store | null = args.has('--local') ? null : r2 ? r2Store(r2) : gitDir ? gitStore(gitDir) : null;
const where = !store ? '로컬만' : r2 ? 'R2 올림' : 'GitHub 올림';
// GitHub Actions: 지난 상태를 자료 저장소에서 (WX_STATE_FROM = 파일 경로나 주소)
if (await seedState(`${OUT}/state.json`, process.env.WX_STATE_FROM)) log('지난 상태 받음');
const now = new Date();
if (!args.has('--force') && alreadyDone(OUT, now)) {
  log('새 발표 없음 — 건너뜀');
  process.exit(0);
}
const t0 = Date.now();
try {
  const c = await collect({ key: KEY, log });
  await publish(c, { outDir: OUT, store, now: new Date(), log });
  const mb = c.times.reduce((s, x) => s + x.buf.length, 0) / 1e6;
  log(`끝: 발표 ${c.issued}, ${c.times.length}시각, 원본 ${mb.toFixed(1)}MB, ${Math.round((Date.now() - t0) / 1000)}초, ${where}`);
} catch (e) {
  log(`실패 (직전 자료 유지): ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
