/**
 * Client-side API helper.
 *
 * Every failure arrives as an ApiError carrying the server's code, so callers
 * can distinguish "your session expired", "someone else edited this" and
 * "the network is gone" — the three the note editor has to handle differently.
 */

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: unknown;
  reason?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly reason?: string;

  constructor(status: number, body: ApiErrorBody) {
    super(body.message);
    this.name = 'ApiError';
    this.status = status;
    this.code = body.code;
    this.details = body.details;
    this.reason = body.reason;
  }

  /** A concurrent edit — the editor shows a conflict panel rather than a toast. */
  get isConflict(): boolean {
    return this.status === 409;
  }
  get isAuth(): boolean {
    return this.status === 401;
  }
  /** Signed out for inactivity, as distinct from an ordinary expiry. */
  get isIdleTimeout(): boolean {
    return this.reason === 'idle';
  }
}

/** Thrown when the request never reached the server — offline, or DNS/TLS failure. */
export class NetworkError extends Error {
  constructor() {
    super('Could not reach the server.');
    this.name = 'NetworkError';
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
  } catch {
    // fetch only rejects on a transport failure, which is precisely the
    // "clinician on a train" case.
    throw new NetworkError();
  }

  if (!response.ok) {
    let body: ApiErrorBody = { code: 'internal', message: 'Something went wrong.' };
    try {
      const parsed = (await response.json()) as { error?: ApiErrorBody };
      if (parsed.error) body = parsed.error;
    } catch {
      /* non-JSON error body; keep the generic message */
    }
    throw new ApiError(response.status, body);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export const post = <T>(path: string, body: unknown) =>
  api<T>(path, { method: 'POST', body: JSON.stringify(body) });

export const put = <T>(path: string, body: unknown) =>
  api<T>(path, { method: 'PUT', body: JSON.stringify(body) });

export const patch = <T>(path: string, body: unknown) =>
  api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
