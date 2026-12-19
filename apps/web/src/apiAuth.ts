/**
 * Frontend API auth helpers.
 *
 * When the gateway is started with `MOMO_API_TOKEN`, every `/api/*` request
 * (except health/public assets) and the `/ws` upgrade must present the token.
 * We read it from `localStorage.momo_api_token` first (set via
 * `setApiToken` or the browser console), then fall back to the build-time
 * `VITE_MOMO_API_TOKEN`.
 */

const TOKEN_STORAGE_KEY = "momo_api_token";

function readEnvToken(): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    return (env?.VITE_MOMO_API_TOKEN || "").trim();
  } catch {
    return "";
  }
}

export function getApiToken(): string {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const stored = window.localStorage.getItem(TOKEN_STORAGE_KEY);
      if (stored && stored.trim()) return stored.trim();
    }
  } catch {
    // ignore restricted storage
  }
  return readEnvToken();
}

export function setApiToken(token: string | null): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (!token || !token.trim()) {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    } else {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    }
  } catch {
    // ignore
  }
}

export function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token = getApiToken();
  if (token) {
    const hasAuth = Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
    if (!hasAuth) headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function normalizeHeaders(init?: RequestInit): Record<string, string> {
  if (!init?.headers) return {};
  try {
    return Object.fromEntries(new Headers(init.headers).entries());
  } catch {
    return {};
  }
}

/** fetch() wrapper that attaches the gateway bearer token when configured. */
export function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = authHeaders(normalizeHeaders(init));
  return fetch(input, { ...init, headers });
}

/** Appends `?token=...` to a WS URL when a token is configured. */
export function withWsToken(url: string): string {
  const token = getApiToken();
  if (!token) return url;
  try {
    const base = typeof window !== "undefined" ? window.location.href : "http://localhost/";
    const parsed = new URL(url, base);
    parsed.searchParams.set("token", token);
    return parsed.toString();
  } catch {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}token=${encodeURIComponent(token)}`;
  }
}
