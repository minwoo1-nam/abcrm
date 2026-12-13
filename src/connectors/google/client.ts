import { OAuth2Client } from "google-auth-library";
import { openSecret } from "../secrets.js";

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
];

/** 커넥터가 쓰는 최소 Google API 호출 인터페이스 (테스트에서 가짜로 바꿔 끼운다) */
export interface GoogleApi {
  get<T>(url: string, params?: Record<string, string | number | boolean | string[] | undefined>): Promise<T>;
}

export class GoogleApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function oauthClient(redirectUri?: string) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET 환경변수가 필요합니다 (README의 Google 연결 참고)");
  }
  return new OAuth2Client({ clientId, clientSecret, redirectUri });
}

/** 저장된 refresh token으로 동작하는 실제 Google API 클라이언트 */
export function googleApiFromSecret(sealed: string): GoogleApi {
  const { refresh_token } = JSON.parse(openSecret(sealed)) as { refresh_token: string };
  const client = oauthClient();
  client.setCredentials({ refresh_token });
  return {
    async get<T>(url: string, params?: Record<string, unknown>) {
      try {
        const res = await client.request<T>({ url, method: "GET", params: clean(params) });
        return res.data;
      } catch (err) {
        const e = err as { response?: { status?: number }; message?: string };
        throw new GoogleApiError(e.response?.status ?? 0, e.message ?? String(err));
      }
    },
  };
}

function clean(params?: Record<string, unknown>) {
  if (!params) return undefined;
  return Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
}
