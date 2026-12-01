// Waiting for the database at start. Being unable to reach it isn't a reason to exit: the host then restarts the
// process over and over, visitors' requests hang, and a paused free database can only come back to a server that
// is still there. Meanwhile every address answers 503 at once. An unsafe login is different: that always exits.
import { createServer } from 'node:http';

/** The database login could bypass row-level security: never served, never retried. */
export class UnsafeRoleError extends Error {
  override name = 'UnsafeRoleError';
}

export const MAX_WAIT_MS = 60_000;

/** Seconds, as the attempts go: 1, 2, 4 … up to a minute. */
export const waitMs = (attempt: number) => Math.min(MAX_WAIT_MS, 1000 * 2 ** Math.min(attempt, 10));

export async function waitForDatabase(
  check: () => Promise<void>,
  options: {
    sleep: (ms: number) => Promise<void>;
    /** Only a code such as ENOTFOUND: an error's message can hold the host's name. */
    onWait?: (code: string, attempt: number) => void;
    /** Called once, before the first wait. Returns how to stop holding. */
    hold: () => Promise<() => Promise<void>>;
  },
): Promise<void> {
  let release: (() => Promise<void>) | null = null;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await check();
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
    const server = createServer((_req, res) => {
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
