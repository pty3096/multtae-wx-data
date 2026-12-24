/**
 * Cloudflare R2(S3 호환)에 올리기·지우기. 외부 패키지 없이 AWS 서명 v4를 직접 만든다.
 * 키(R2_SECRET_ACCESS_KEY 등)는 서명에만 쓰고 어디에도 출력하지 않는다.
 */
import { createHash, createHmac } from 'node:crypto';

const sha256hex = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const hmac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest();

export interface SignInput {
  method: string;
  host: string;
  path: string; // '/버킷/키' (이미 인코딩된 것)
  query?: string; // 정렬·인코딩된 것
  headers: Record<string, string>; // 서명할 머리글 (host 제외, 소문자 이름)
  payloadHash: string;
  amzDate: string; // 20130524T000000Z
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** Authorization 머리글 값. */
export function signV4(i: SignInput): string {
  const h: Record<string, string> = { host: i.host, ...i.headers };
  const names = Object.keys(h).map((n) => n.toLowerCase()).sort();
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) lower[k.toLowerCase()] = String(v).trim();
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonical = [i.method, i.path, i.query ?? '', canonicalHeaders, signedHeaders, i.payloadHash].join('\n');
  const day = i.amzDate.slice(0, 8);
  const scope = `${day}/${i.region}/${i.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', i.amzDate, scope, sha256hex(canonical)].join('\n');
  const kDate = hmac(`AWS4${i.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, i.region), i.service), 'aws4_request');
  const sig = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
}

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export interface Store {
  put(key: string, body: Buffer, headers: Record<string, string>): Promise<void>;
  del(key: string): Promise<void>;
  /** 모아 두었다 한 번에 내보내는 저장소(git)만: 끝에 한 번 부른다. */
  flush?(message: string): Promise<void>;
  /** 모아 내보내는 저장소(git)만: [prefix] 아래 발표 폴더 가운데 [keep]에 없는 것을 지운다 (상태 기록이 없던 옛 폴더 정리, GitHub Actions 첫 실행). */
  prune?(prefix: string, keep: string[]): Promise<void>;
}

export function r2ConfigFromEnv(env: NodeJS.ProcessEnv): R2Config | null {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) return null;
  return { accountId: R2_ACCOUNT_ID, accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY, bucket: R2_BUCKET };
}

const amzNow = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const encKey = (k: string) => k.split('/').map(encodeURIComponent).join('/');

export function r2Store(c: R2Config, fetchFn: typeof fetch = fetch, now = amzNow): Store {
  const host = `${c.accountId}.r2.cloudflarestorage.com`;
  async function send(method: string, key: string, body: Buffer | undefined, extra: Record<string, string>) {
    const path = `/${encodeURIComponent(c.bucket)}/${encKey(key)}`;
    const payloadHash = sha256hex(body ?? '');
    const headers: Record<string, string> = { 'x-amz-content-sha256': payloadHash, 'x-amz-date': now(), ...extra };
    const auth = signV4({ method, host, path, headers, payloadHash, amzDate: headers['x-amz-date'], region: 'auto', service: 's3', ...c });
    let last = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await fetchFn(`https://${host}${path}`, {
          method,
          headers: { ...headers, authorization: auth },
          body: body ? new Uint8Array(body) : undefined,
          signal: AbortSignal.timeout(60_000),
        });
        if (r.ok || (method === 'DELETE' && r.status === 404)) return;
        last = `HTTP ${r.status} ${(await r.text()).slice(0, 200)}`;
        if (r.status === 401 || r.status === 403) break; // 키·권한 문제는 다시 해도 같다
      } catch (e) {
        last = String(e);
      }
      await new Promise((res) => setTimeout(res, 1000 * attempt));
    }
    throw new Error(`R2 ${method} ${key} 실패: ${last}`);
  }
  return {
    put: (key, body, headers) => send('PUT', key, body, headers),
    del: (key) => send('DELETE', key, undefined, {}),
  };
}
