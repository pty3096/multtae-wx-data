import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeGridText, latestShortBase, ymdh, addHours, mask } from '../src/grid_text.ts';

test('격자 글자: 설명 줄은 빼고 숫자만 센다, 결측 -99 따로', () => {
  const s = summarizeGridText('# head 1\n# head 2\n1.5, 2, -99.0\n3,4,5\n\n');
  assert.equal(s.lines, 2);
  assert.equal(s.values, 6);
  assert.equal(s.missing, 1);
  assert.equal(s.min, 1.5);
  assert.equal(s.max, 5);
  assert.equal(s.sameWidth, true);
  assert.equal(s.guess, '3 x 2 (줄 x 칸)');
  assert.deepEqual(s.headerLines, ['# head 1', '# head 2']);
});

test('격자 글자: 149 x 253개면 단기예보 격자로 알아본다', () => {
  const row = Array(149).fill('1.0').join(',');
  const s = summarizeGridText(Array(253).fill(row).join('\n'));
  assert.match(s.guess, /단기예보 5km/);
});

test('오류 글(JSON·HTML)은 값 0개', () => {
  const s = summarizeGridText('{"result":{"status":403,"message":"인증 실패"}}');
  assert.equal(s.values, 0);
});

test('단기예보 발표 시각: 15분 지나야 받는다, 0~2시는 전날 23시', () => {
  // 2026-12-16 14:31 KST = 05:31 UTC → 14시
  assert.equal(ymdh(latestShortBase(new Date(Date.UTC(2026, 11, 16, 5, 31)))), '2026121614');
  // 14:10 KST → 아직 11시
  assert.equal(ymdh(latestShortBase(new Date(Date.UTC(2026, 11, 16, 5, 10)))), '2026121611');
  // 01:30 KST (12.17) → 12.16 23시
  assert.equal(ymdh(latestShortBase(new Date(Date.UTC(2026, 11, 16, 16, 30)))), '2026121623');
  assert.equal(ymdh(addHours(latestShortBase(new Date(Date.UTC(2026, 11, 16, 16, 30))), 4)), '2026121703');
});

test('키 가리기', () => {
  assert.equal(mask('a?authKey=SECRET&b', 'SECRET'), 'a?authKey=***&b');
  assert.equal(mask('x', ''), 'x');
});
