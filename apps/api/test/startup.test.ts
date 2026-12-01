import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { holdPort, MAX_WAIT_MS, UnsafeRoleError, waitForDatabase, waitMs } from '../src/startup.ts';

const unreachable = () =>
  Object.assign(new Error('getaddrinfo ENOTFOUND db.secret-host.example'), { code: 'ENOTFOUND' });
const freePort = () =>
  new Promise<number>(resolve => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => {
        resolve(port);
      });
    });
  });

describe('waiting for the database', () => {
  it('waits through an outage, holding once and letting go, without naming the host', async () => {
    let calls = 0;
    const slept: number[] = [];
    const codes: string[] = [];
    let held = 0;
    let released = 0;
    await waitForDatabase(
      () => {
        calls += 1;
        return calls < 4 ? Promise.reject(unreachable()) : Promise.resolve();
      },
      {
        sleep: ms => {
          slept.push(ms);
          return Promise.resolve();
        },
        onWait: code => codes.push(code),
        hold: () => {
          held += 1;
          return Promise.resolve(() => {
            released += 1;
            return Promise.resolve();
          });
        },
      },
    );
    expect(slept).toEqual([1000, 2000, 4000]);
    expect(codes).toEqual(['ENOTFOUND', 'ENOTFOUND', 'ENOTFOUND']);
    expect([held, released]).toEqual([1, 1]);
    expect(waitMs(50)).toBe(MAX_WAIT_MS);
  });

  it('never waits on an unsafe login, and lets go of the port if one appears later', async () => {
    let calls = 0;
    let released = 0;
    const options = {
      sleep: () => Promise.resolve(),
      hold: () =>
        Promise.resolve(() => {
          released += 1;
          return Promise.resolve();
        }),
    };
    await expect(waitForDatabase(() => Promise.reject(new UnsafeRoleError('superuser')), options)).rejects.toThrow(
      'superuser',
    );
    expect(released).toBe(0);
    await expect(
      waitForDatabase(() => {
        calls += 1;
        return Promise.reject(calls === 1 ? new Error('no code') : new UnsafeRoleError('owner'));
      }, options),
    ).rejects.toThrow('owner');
    expect(released).toBe(1);
  });

  it('treats a check that never answers as an outage, so it still holds the port', async () => {
    let calls = 0;
    const codes: string[] = [];
    await waitForDatabase(
      () => {
        calls += 1;
        return calls === 1 ? new Promise<void>(() => undefined) : Promise.resolve();
      },
      {
        checkTimeoutMs: 20,
        sleep: () => Promise.resolve(),
        onWait: code => codes.push(code),
        hold: () => Promise.resolve(() => Promise.resolve()),
      },
    );
    expect(codes).toEqual(['ETIMEDOUT']);
  });

  it('answers 503 at once while it holds, then frees the port for the real server', async () => {
    const port = await freePort();
    const release = await holdPort('127.0.0.1', port, 'https://site.example');
    const res = await fetch(`http://127.0.0.1:${String(port)}/health`);
    expect(res.status).toBe(503);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://site.example');
    expect(await res.json()).toMatchObject({ status: 'unavailable' });
    const preflight = await fetch(`http://127.0.0.1:${String(port)}/me`, { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toBe('authorization, content-type');
    await release();
    const again = await holdPort('127.0.0.1', port, 'x');
    await expect(holdPort('127.0.0.1', port, 'x')).rejects.toThrow();
    await again();
  });
});

describe('alerts on a device', () => {
  it('accept every kind of problem the server sends', () => {
    const sw = readFileSync(new URL('../../web/public/sw.js', import.meta.url), 'utf8');
    const pattern = /\/(\^\(slo\|job[^/]+\$)\//.exec(sw)?.[1];
    const accepted = new RegExp(pattern ?? 'missing');
    for (const key of [
      'slo:availability:60',
      'job:ad-audiences',
      'rollout:step_up_auth',
      'rollout:learned_search_ranking',
    ])
      expect(accepted.test(key), key).toBe(true);
    expect(accepted.test('rollout:<img>')).toBe(false);
  });
});
