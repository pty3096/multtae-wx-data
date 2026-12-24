/**
 * 기상청 API허브 격자 응답(글자) 해석. 형식을 아직 확인하지 못해 넓게 받아들인다:
 * '#'으로 시작하는 줄은 설명, 나머지 줄의 숫자(쉼표·공백 구분)를 값으로 본다.
 */
export interface GridSummary {
  lines: number; // 값이 있는 줄 수
  perLine: number[]; // 줄마다 값 개수 (서로 다르면 앞 5개만)
  sameWidth: boolean; // 모든 줄의 값 개수가 같은지
  values: number; // 전체 값 개수
  missing: number; // 결측(-99 이하)으로 보이는 값 개수
  min: number | null;
  max: number | null;
  headerLines: string[]; // '#' 줄 앞 5개
  guess: string; // 격자 크기 추정 ("149 x 253" 등)
}

const KMA_SHRT = { nx: 149, ny: 253 }; // 단기예보 5km 격자 (기상청 공식)

export function summarizeGridText(text: string): GridSummary {
  const headerLines: string[] = [];
  const perLineAll: number[] = [];
  let values = 0, missing = 0;
  let min = Infinity, max = -Infinity;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (headerLines.length < 5) headerLines.push(line.slice(0, 160));
      continue;
    }
    const nums = line.split(/[\s,]+/).filter((t) => t !== '' && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(t)).map(Number);
    if (nums.length === 0) continue;
    perLineAll.push(nums.length);
    for (const v of nums) {
      values++;
      if (v <= -99) {
        missing++;
        continue;
      }
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  const sameWidth = perLineAll.length > 0 && perLineAll.every((n) => n === perLineAll[0]);
  let guess = '알 수 없음';
  if (values === KMA_SHRT.nx * KMA_SHRT.ny) guess = `${KMA_SHRT.nx} x ${KMA_SHRT.ny} (단기예보 5km 격자와 같음)`;
  else if (sameWidth) guess = `${perLineAll[0]} x ${perLineAll.length} (줄 x 칸)`;
  return {
    lines: perLineAll.length,
    perLine: sameWidth ? [perLineAll[0] ?? 0] : perLineAll.slice(0, 5),
    sameWidth,
    values,
    missing,
    min: min === Infinity ? null : min,
    max: max === -Infinity ? null : max,
    headerLines,
    guess,
  };
}

/** 단기예보 발표 시각(KST 02·05·…·23시) 가운데 [nowUtc]에 이미 나왔을 가장 최근 것. 발표 뒤 [lagMin]분부터 받는다. */
export function latestShortBase(nowUtc: Date, lagMin = 15): Date {
  const kst = new Date(nowUtc.getTime() + 9 * 3600_000 - lagMin * 60_000);
  const h = kst.getUTCHours();
  const baseH = [23, 20, 17, 14, 11, 8, 5, 2].find((b) => b <= h);
  const d = new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate(), baseH ?? 23));
  if (baseH === undefined) d.setUTCDate(d.getUTCDate() - 1); // 0~2시 → 전날 23시
  return d; // 'KST 벽시계'를 UTC 필드에 담은 값
}

/** KST 벽시계 Date → "YYYYMMDDHH". */
export function ymdh(kstWall: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${kstWall.getUTCFullYear()}${p(kstWall.getUTCMonth() + 1)}${p(kstWall.getUTCDate())}${p(kstWall.getUTCHours())}`;
}

export function addHours(kstWall: Date, h: number): Date {
  return new Date(kstWall.getTime() + h * 3600_000);
}

/** 출력에서 키를 가린다. */
export function mask(text: string, key: string): string {
  return key ? text.split(key).join('***') : text;
}
