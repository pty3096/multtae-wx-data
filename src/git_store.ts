/**
 * GitHub 공개 저장소를 자료 창고로 쓴다 (가입·결제 없이 raw.githubusercontent.com 으로 앱이 받음).
 * 파일을 작업 폴더에 쓰고, 끝에 '커밋 1개짜리 main'으로 강제 푸시한다 → 기록이 쌓이지 않아 저장소가 커지지 않는다.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Store } from './r2.ts';

export type Git = (args: string[]) => string;

export const realGit = (dir: string): Git => (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export const DATA_README = `# 물때왔다 바람 흐름 지도 자료

기상청 API허브 단기예보 격자(바람·파고·하늘·강수형태)를 3시간마다 지도용 격자로 바꿔 올린 자료입니다.
출처: 기상청 (공공누리). 만드는 코드와 형식: claude-skills/fishing-tide-app/server/weather-grid.

- 목록: \`wx/v1/manifest.json\`
- 시각 파일: \`wx/v1/<발표>/<시각>.bin.gz\` (gzip, int16 little-endian)

이 저장소는 매번 커밋 1개로 덮어씁니다.
`;

export function gitStore(dir: string, git: Git = realGit(dir), branch = 'main'): Store {
  return {
    async put(key, body) {
      const p = join(dir, key);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body);
    },
    async del(key) {
      rmSync(join(dir, key), { force: true });
    },
    async prune(prefix, keep) {
      const root = join(dir, prefix);
      if (!existsSync(root)) return;
      for (const e of readdirSync(root, { withFileTypes: true })) {
        if (e.isDirectory() && /^\d{10}$/.test(e.name) && !keep.includes(e.name)) rmSync(join(root, e.name), { recursive: true, force: true });
      }
    },
    async flush(message) {
      writeFileSync(join(dir, 'README.md'), DATA_README);
      try {
        git(['branch', '-D', '_next']); // 지난번이 중간에 끊겼으면 남아 있음
      } catch {
        /* 없음 */
      }
      git(['checkout', '-q', '--orphan', '_next']);
      git(['add', '-A']);
      git(['commit', '-q', '-m', message]);
      try {
        git(['branch', '-D', branch]);
      } catch {
        /* 처음엔 없음 */
      }
      git(['branch', '-m', branch]);
      git(['push', '-q', '-f', 'origin', branch]);
    },
  };
}

/** https://github.com/<owner>/<repo>(.git) → 앱이 받을 manifest 주소. */
export function rawManifestUrl(remote: string, branch = 'main'): string | null {
  const m = remote.trim().match(/github\.com[/:]([^/]+)\/([^/\s]+?)(\.git)?$/);
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${branch}/wx/v1/manifest.json` : null;
}
