/**
 * 기상청 단기예보 격자(람베르트 정각원추, 5km, 149×253) ↔ 위경도.
 * 기상청 공개 변환식(동네예보 격자 좌표 변환)과 같은 상수. 서울 → (60,127), 부산 → (98,76).
 */
export const KMA_NX = 149;
export const KMA_NY = 253;

const RE = 6371.00877; // 지구 반경(km)
const GRID = 5.0; // 격자 간격(km)
const SLAT1 = 30.0, SLAT2 = 60.0; // 표준 위도
const OLON = 126.0, OLAT = 38.0; // 기준점 경위도
const XO = 43, YO = 136; // 기준점 격자 번호

const D = Math.PI / 180;
const re = RE / GRID;
const s1 = SLAT1 * D, s2 = SLAT2 * D;
const sn = Math.log(Math.cos(s1) / Math.cos(s2)) / Math.log(Math.tan(Math.PI / 4 + s2 / 2) / Math.tan(Math.PI / 4 + s1 / 2));
const sf = (Math.pow(Math.tan(Math.PI / 4 + s1 / 2), sn) * Math.cos(s1)) / sn;
const ro = (re * sf) / Math.pow(Math.tan(Math.PI / 4 + (OLAT * D) / 2), sn);

/** 위경도 → 기상청 격자 번호(1부터, 소수 포함). 반올림하면 공식 nx·ny와 같다. */
export function kmaGridXY(lat: number, lon: number): { x: number; y: number } {
  const ra = (re * sf) / Math.pow(Math.tan(Math.PI / 4 + (lat * D) / 2), sn);
  let theta = lon * D - OLON * D;
  if (theta > Math.PI) theta -= 2 * Math.PI;
  if (theta < -Math.PI) theta += 2 * Math.PI;
  theta *= sn;
  return { x: ra * Math.sin(theta) + XO, y: ro - ra * Math.cos(theta) + YO };
}
