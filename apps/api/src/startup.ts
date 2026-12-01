// Waiting for the database at start, instead of exiting the moment it can't be reached: one failed lookup shouldn't
// end the process, and whoever asks meanwhile gets a 503 at once rather than a hang. An unsafe login always exits.
// Render stops routing after 15 seconds of failed checks and restarts after 60 (render.com/docs/health-checks), so a
// long outage still means a restart a minute; each one tries again, so the API returns by itself with the database.
import { createServer } from 'node:http';

/** The database login could bypass row-level security: never served, never retried. */
export class UnsafeRoleError extends Error {
  override name = 'UnsafeRoleError';
}

export const MAX_WAIT_MS = 60_000;
/** A connection that goes dead after it opens never answers: the wait must not hang on it, holding nothing. */
export const CHECK_TIMEOUT_MS = 10_000;

/** Seconds, as the attempts go: 1, 2, 4 … up to a minute. */
export const waitMs = (attempt: number) => Math.min(MAX_WAIT_MS, 1000 * 2 ** Math.min(attempt, 10));

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

export async function waitForDatabase(
  check: () => Promise<void>,
  options: {
    sleep: (ms: number) => Promise<void>;
    /** Only a code such as ENOTFOUND: an error's message can hold the host's name. */
    onWait?: (code: string, attempt: number) => void;
    /** Called once, before the first wait. Returns how to stop holding. */
    hold: () => Promise<() => Promise<void>>;
    checkTimeoutMs?: number;
  },
): Promise<void> {
  let release: (() => Promise<void>) | null = null;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await withTimeout(check(), options.checkTimeoutMs ?? CHECK_TIMEOUT_MS);
        return;
      } catch (err) {
        if (err instanceof UnsafeRoleError) throw err;
        const code = (err as { code?: unknown }).code;
        options.onWait?.(typeof code === 'string' ? code : 'unknown', attempt);
        release ??= await options.hold();
        await options.sleep(waitMs(attempt));
      }
    }
  } finally {
    await release?.();
  }
}

/** Answers everything with 503 on the port the API will use, until released. */
export function holdPort(host: string, port: number, webOrigin: string): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      // A signed-in request asks permission first; refused, the browser hides the answer below.
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': webOrigin,
          'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE',
          'access-control-allow-headers': 'authorization, content-type',
          connection: 'close',
        });
        res.end();
        return;
      }
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'retry-after': '60',
        'cache-control': 'no-store',
        // Without this the browser hides the answer and the site can only say it can't be reached.
        'access-control-allow-origin': webOrigin,
        connection: 'close',
      });
      res.end(
        JSON.stringify({
          status: 'unavailable',
          error: 'starting',
          message: 'Graphinity can’t reach its database right now. Try again in a few minutes.',
        }),
      );
    });
    server.once('error', reject);
    server.listen(port, host, () => {
      resolve(
        () =>
          new Promise(done => {
            server.close(() => {
              done();
            });
            server.closeAllConnections();
          }),
      );
    });
  });
}
