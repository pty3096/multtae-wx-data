# 물때왔다 바람 지도 자료 공장 (GitHub Actions)

이 가지(`factory`)는 자료를 만드는 **코드와 일정**입니다. 만든 자료는 `main` 가지(한국 앞바다, 기상청)와 Cloudflare R2(전세계, GFS)에 올라갑니다.
`main`은 실행마다 커밋 1개로 덮어쓰니 코드는 여기에만 둡니다.

| 작업 | 일정 (KST) | 받는 곳 → 올리는 곳 |
| --- | --- | --- |
| `한국 앞바다 (기상청)` | 02·05·…·23시 20분 | 기상청 API허브 → 이 저장소 `main` |
| `전세계 (GFS)` | 홀수 시 40분 | NOAA GFS (AWS 공개) → R2 |

- 키는 저장소 **Settings → Secrets and variables → Actions**: `KMA_APIHUB_KEY`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. 기록에는 `***`로 가려집니다.
- 손으로 돌리기: Actions → 작업 → Run workflow → `local`(올리지 않고 시험) · `publish` · `force`.
- 실패하면 GitHub가 메일로 알려 줍니다. 직전 자료는 그대로입니다.
- 원본 코드: 비공개 `claude-skills/fishing-tide-app/server/weather-grid` → `tool/sync_actions.sh`로 이 가지에 복사합니다.
