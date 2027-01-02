# 물때왔다 바람 흐름 지도 자료

기상청 API허브 단기예보 격자(바람·파고·하늘·강수형태)를 3시간마다 지도용 격자로 바꿔 올린 자료입니다.
출처: 기상청 (공공누리). 만드는 코드와 형식: claude-skills/fishing-tide-app/server/weather-grid.

- 목록: `wx/v1/manifest.json`
- 시각 파일: `wx/v1/<발표>/<시각>.bin.gz` (gzip, int16 little-endian)

이 저장소는 매번 커밋 1개로 덮어씁니다.
