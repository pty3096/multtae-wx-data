/**
 * 지난 실행 상태(state.json · gfs-state.json) 미리 받아 두기 (v0.6.0, GitHub Actions용).
 * Actions는 매번 빈 컴퓨터라 out/ 상태 파일이 없다. 저장소에 함께 올려 둔 상태를 [from](주소 또는 파일)에서 받아
 * [file]에 써 두면, '이미 올린 발표면 건너뛰기'와 '오래된 발표 지우기'가 Mac mini와 똑같이 돈다.
 * 이미 [file]이 있거나 [from]이 비었으면 아무것도 안 한다. 못 받으면 조용히 넘어간다 (처음부터 다시 받을 뿐).
 */
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export async function seedState(file: string, from: string | undefined, f: typeof fetch = fetch): Promise<boolean> {
  if (!from || existsSync(file)) return false;
  mkdirSync(dirname(file), { recursive: true });
  try {
    if (/^https?:\/\//.test(from)) {
      const r = await f(`${from}${from.includes('?') ? '&' : '?'}t=${Date.now()}`, { cache: 'no-store' });
      if (!r.ok) return false;
      const text = await r.text();
      JSON.parse(text); // 깨진 응답이면 쓰지 않음
      writeFileSync(file, text);
      return true;
    }
    if (!existsSync(from)) return false;
    copyFileSync(from, file);
    return true;
  } catch {
    return false;
  }
}
