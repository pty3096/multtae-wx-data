/**
 * R2 키 확인: ~/.config/weather-grid/r2.env 의 키로 시험 파일 하나(wx/_check.txt)를 올리고,
 * 공개 주소(R2_PUBLIC_URL, 없으면 건너뜀)로 다시 받아 본다. 키 값은 출력하지 않는다.
 *   tool/r2_check.sh
 */
import { r2ConfigFromEnv, r2Store } from '../src/r2.ts';
import { mask } from '../src/grid_text.ts';

const e = process.env;
const secrets = [e.R2_SECRET_ACCESS_KEY ?? '', e.R2_ACCESS_KEY_ID ?? '', e.R2_ACCOUNT_ID ?? ''].filter(Boolean);
const clean = (s: string) => secrets.reduce((acc, k) => mask(acc, k), s);
console.log(`길이: 계정ID ${e.R2_ACCOUNT_ID?.length ?? 0}자 (32) · 키ID ${e.R2_ACCESS_KEY_ID?.length ?? 0}자 (32) · 비밀키 ${e.R2_SECRET_ACCESS_KEY?.length ?? 0}자 (64) · 버킷 ${e.R2_BUCKET ?? '없음'}`);
const c = r2ConfigFromEnv(e);
if (!c) {
  console.log('r2.env 에 빠진 값이 있어요. 저장 명령을 다시 실행해 주세요.');
  process.exit(1);
}
const stamp = new Date().toISOString();
try {
  await r2Store(c).put('wx/_check.txt', Buffer.from(`ok ${stamp}\n`), { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  console.log(`올리기 성공: wx/_check.txt (${stamp})`);
} catch (err) {
  const m = clean(String(err instanceof Error ? err.message : err));
  console.log(`올리기 실패: ${m}`);
  if (/403|SignatureDoesNotMatch|InvalidAccessKeyId|Unauthorized/.test(m)) console.log('→ 키를 잘못 붙여넣었거나 토큰 권한(개체 읽기 및 쓰기 · multtae-wx)이 다른 것 같아요.');
  process.exit(1);
}
const pub = e.R2_PUBLIC_URL;
if (pub) {
  const r = await fetch(`${pub.replace(/\/$/, '')}/wx/_check.txt`, { cache: 'no-store' }).catch((x) => x as Error);
  const ok = r instanceof Response && r.ok && (await r.text()).includes(stamp);
  console.log(ok ? `공개 주소로 받기 성공: ${pub}/wx/_check.txt` : '공개 주소로는 아직 안 보여요 (몇 초 뒤 다시 해 보세요)');
}
