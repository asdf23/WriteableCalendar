export type CalDavFetch = (url: string, options: RequestInit) => Promise<Response>;
type Method = 'OPTIONS' | 'PROPFIND' | 'REPORT' | 'PUT';

// Wake-up requests are small and safe to repeat. Transfers get longer deadlines:
// an upload already took 199 seconds on this server. Never blindly repeat a PUT;
// Retry sync first downloads server state and reconciles strokes and ETags.
export const calDavRequestPolicies = {
  OPTIONS: { timeoutMs: 45_000, attempts: 3 },
  PROPFIND: { timeoutMs: 120_000, attempts: 2 },
  REPORT: { timeoutMs: 120_000, attempts: 2 },
  PUT: { timeoutMs: 300_000, attempts: 1 },
} as const;
const retryDelayMs = 2_000;
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);

class RequestFailure extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}

export function createCalDavRequest(fetch: CalDavFetch, authorization: string, onRetry?: () => void) {
  return async function request(url: string, method: Method, headers: Record<string, string> = {}, body?: string) {
    const policy = calDavRequestPolicies[method];
    for (let attempt = 1; ; attempt++) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), policy.timeoutMs);
      let failure: RequestFailure;
      try {
        const response = await fetch(url, { method, body, redirect: 'error', signal: abort.signal,
          headers: { ...headers, Authorization: authorization } });
        if (response.status === 401 || response.status === 403) {
          throw new RequestFailure('Radicale denied access. Check the login and use the Edit URL.');
        }
        // A provider that disables OPTIONS is nevertheless awake. The subsequent
        // PROPFIND still validates both the collection and the credentials.
        if (method === 'OPTIONS' && response.status === 405) return '';
        if (response.status === 404 || response.status === 405) {
          throw new RequestFailure('Use the Edit URL of the specific Radicale calendar.');
        }
        if (response.status === 412) {
          throw new RequestFailure('The server changed during sync. Tap Retry sync to try again.');
        }
        if (!response.ok) {
          throw new RequestFailure(`Radicale returned HTTP ${response.status}.`, transientStatuses.has(response.status));
        }
        // Keep the timer active through the response body, not only the headers.
        return method === 'PUT' || method === 'OPTIONS' ? '' : await response.text();
      } catch (cause) {
        if (abort.signal.aborted) {
          failure = new RequestFailure(method === 'PUT'
            ? 'Upload confirmation took too long. Tap Retry sync to check the server and finish safely.'
            : method === 'OPTIONS' ? 'The server did not wake in time. Tap Retry sync to try again.'
              : method === 'PROPFIND' ? 'Checking Radicale took too long. Tap Retry sync to try again.'
                : 'Downloading from Radicale took too long. Tap Retry sync to try again.', true);
        } else if (cause instanceof RequestFailure) {
          failure = cause;
        } else {
          failure = new RequestFailure(method === 'PUT'
            ? 'Could not confirm the upload. Tap Retry sync to check the server and finish safely.'
            : 'Could not reach Radicale. Check your connection and tap Retry sync.', true);
        }
      } finally {
        clearTimeout(timer);
      }
      if (!failure.retryable || attempt >= policy.attempts) throw failure;
      onRetry?.();
      await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
    }
  };
}
