# jpeg2000 (복사본)

GFS 파도 격자(GRIB2 템플릿 5.40)는 JPEG2000으로 압축돼 있다. 순수 JS 해독기
[jpeg2000 1.1.3](https://www.npmjs.com/package/jpeg2000) (Apache-2.0, pdf.js 에서 나옴, 저작권 표기는 각 파일 머리와 LICENCE)을
그대로 복사하고 한 군데만 고쳤다.

- 파일 이름을 `.cjs` 로 바꾸고 서로 부르는 `require` 경로를 맞춤
- `jpx.cjs` `transformComponents`: 결과가 8비트(Uint8ClampedArray)로만 나와 GRIB 값이 잘리므로,
  첫 성분의 원래 정수 값을 `tile.raw`(Float64Array)로도 남김 — `[물때왔다 수정]` 주석

npm 설치 없이 돌아가게 하려고 저장소에 넣었다.
