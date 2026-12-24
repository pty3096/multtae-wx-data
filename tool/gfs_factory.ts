/**
 * 전세계 자료 공장 실행 (NOAA GFS → Cloudflare R2).
 *
 *   npm run gfs              # 새 주기가 있으면 받아서 out/ 에 쓰고 R2 에 올림
 *   npm run gfs -- --force   # 이미 받은 주기여도 다시
 *   npm run gfs -- --local   # 올리지 않고 out/ 에만
 *   npm run gfs -- --hours 24   # 시험용: 앞 24시간만
 *
 * 키: R2_ACCOUNT_ID·R2_ACCESS_KEY_ID·R2_SECRET_ACCESS_KEY·R2_BUCKET (tool/gfs_run.sh 가 ~/.config/weather-grid/r2.env 에서 읽음). 값은 출력하지 않는다.
 * GFS 는 키가 필요 없다. 실패하면 종료 코드 1, 직전 자료는 그대로.
 */
import { collectGfs, gfsAlreadyDone, pickCycle, publishGfs, MAX_HOURS } from '../src/gfs.ts';
import { r2ConfigFromEnv, r2Store, type Store } from '../src/r2.ts';
import { mask } from '../src/grid_text.ts';
import { seedState } from '../src/remote_state.ts';

const argv = process.argv.slice(2);
const args = new Set(argv);
const hoursArg = argv.indexOf('--hours');
const maxHours = hoursArg >= 0 ? Number(argv[hoursArg + 1]) : MAX_HOURS;
const secrets = [process.env.R2_SECRET_ACCESS_KEY ?? '', process.env.R2_ACCESS_KEY_ID ?? ''].filter(Boolean);
const clean = (s: string) => secrets.reduce((acc, k) => mask(acc, k), s);
const stamp = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
const log = (s: string) => console.log(`[${stamp()} KST] [GFS] ${clean(s)}`);
const OUT = process.env.WX_OUT_DIR || 'out';

const r2 = r2ConfigFromEnv(process.env);
if (!r2 && !args.has('--local')) {
  log('R2 키가 없어요 (~/.config/weather-grid/r2.env). 올리지 않고 시험만 하려면 --local');
  process.exit(1);
}
const store: Store | null = args.has('--local') ? null : r2Store(r2!);
// GitHub Actions: 지난 상태를 R2에서 (WX_STATE_FROM = 공개 주소)
if (await seedState(`${OUT}/gfs-state.json`, process.env.WX_STATE_FROM)) log('지난 상태 받음');
const t0 = Date.now();
try {
  const d = { log, maxHours, minSteps: Math.min(41, Math.floor(maxHours / 3) + 1) };
  const cyc = await pickCycle(d);
  const cycle = cyc.toISOString().slice(0, 13).replace(/[-T]/g, '');
  if (!args.has('--force') && gfsAlreadyDone(OUT, cycle)) {
    log(`새 주기 없음 (${cycle}Z) — 건너뜀`);
    process.exit(0);
  }
  const c = await collectGfs(d, cyc);
  await publishGfs(c, { outDir: OUT, store, now: new Date(), log });
  log(`끝: 주기 ${c.cycle}Z, ${c.times.length}시각, ${Math.round((Date.now() - t0) / 1000)}초, ${store ? 'R2 올림' : '로컬만'}`);
} catch (e) {
  log(`실패 (직전 자료 유지): ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
