// The real server against a throwaway database, with a test key standing in
// for Supabase's signing key and a clock the test controls. Shared by the
// integration tests that go through HTTP.
import { randomUUID } from 'node:crypto';
import { createTokenVerifier } from '../../src/auth.ts';
import type { Embedder } from '../../src/embeddings.ts';
import type { Speller } from '../../src/ml/spelling.ts';
import type { GraphAnalyzer } from '../../src/graph-analyzer.ts';
import { createEvents } from '../../src/events.ts';
import type { Rankers } from '../../src/search/rankers.ts';
import { buildServer, defaultLimits } from '../../src/server.ts';
import { createTestDatabase } from './database.ts';
import { fakeAuthAdmin, TEST_ISSUER, testIssuer } from './tokens.ts';

import type { MetricsRecorder } from '../../src/ops/metrics.ts';
import type { AdServer } from '../../src/ads/serve.ts';
import type { RazorpayKeys } from '../../src/config.ts';
import type { PaymentFetcher } from '../../src/payments/razorpay.ts';
import type { Completer } from '../../src/search/completion.ts';
import type { ShadowRecorder } from '../../src/search/shadow.ts';

export const IP_HASH_KEY = Buffer.alloc(32, 9);

export async function startApp(
  now: () => number,
  opts: {
    vapidPublicKey?: string;
    embedder?: Embedder;
    speller?: Pick<Speller, 'correctDraft'>;
    recommendationsEnabled?: () => boolean;
    searchEnabled?: () => boolean;
    /** Position-bias swaps: by default never, so results are predictable; a test asks for them. */
    searchRandom?: () => number;
    searchRankers?: (viewer: string | null) => Rankers;
    limits?: Partial<typeof defaultLimits>;
    graphAnalyzer?: GraphAnalyzer;
    metrics?: MetricsRecorder;
    adsEnabled?: () => boolean;
    enterpriseEnabled?: () => boolean;
    paymentsEnabled?: () => boolean;
    completionEnabled?: () => boolean;
    affiliatesEnabled?: () => boolean;
    completer?: Completer | null;
    searchShadow?: ShadowRecorder | null;
    razorpay?: { keys: RazorpayKeys; fetcher: PaymentFetcher } | null;
    adServer?: AdServer;
    stepUpEnabled?: () => boolean;
  } = {},
) {
  const t = await createTestDatabase();
  const issuer = await testIssuer();
  const admin = fakeAuthAdmin();
  const events = createEvents();
  const app = await buildServer({
    config: {
      production: true,
      environment: 'production',
      release: null,
      webOrigin: 'https://graphinity.pages.dev',
      trustProxyHops: 0,
      ipHashKey: IP_HASH_KEY,
    },
    db: t.database,
    clock: { now },
    auth: createTokenVerifier({ issuer: TEST_ISSUER, keys: issuer.keys }),
    authAdmin: admin,
    events,
    vapidPublicKey: opts.vapidPublicKey ?? null,
    embedder: opts.embedder ?? null,
    speller: opts.speller ?? null,
    ...(opts.graphAnalyzer ? { graphAnalyzer: opts.graphAnalyzer } : {}),
    ...(opts.metrics ? { metrics: opts.metrics } : {}),
    ...(opts.adsEnabled ? { adsEnabled: opts.adsEnabled } : {}),
    ...(opts.enterpriseEnabled ? { enterpriseEnabled: opts.enterpriseEnabled } : {}),
    ...(opts.paymentsEnabled ? { paymentsEnabled: opts.paymentsEnabled } : {}),
    ...(opts.completionEnabled ? { completionEnabled: opts.completionEnabled } : {}),
    ...(opts.affiliatesEnabled ? { affiliatesEnabled: opts.affiliatesEnabled } : {}),
    ...(opts.completer ? { completer: opts.completer } : {}),
    ...(opts.searchShadow ? { searchShadow: opts.searchShadow } : {}),
    ...(opts.razorpay ? { razorpay: opts.razorpay } : {}),
    ...(opts.adServer ? { adServer: opts.adServer } : {}),
    ...(opts.stepUpEnabled ? { stepUpEnabled: opts.stepUpEnabled } : {}),
    ...(opts.recommendationsEnabled ? { recommendationsEnabled: opts.recommendationsEnabled } : {}),
    ...(opts.searchEnabled ? { searchEnabled: opts.searchEnabled } : {}),
    searchRandom: opts.searchRandom ?? (() => 0.999),
    ...(opts.searchRankers ? { searchRankers: opts.searchRankers } : {}),
    // Generous limits: these tests are about behaviour, not rate limiting.
    limits: {
      ...defaultLimits,
      adCharges: { capacity: 10_000, refillPerSecond: 1000, maxKeys: 100 },
      global: { capacity: 100_000, refillPerSecond: 10_000, maxKeys: 1 },
      visitor: { capacity: 10_000, refillPerSecond: 1000, maxKeys: 10 },
      userWrites: { capacity: 1000, refillPerSecond: 100, maxKeys: 100 },
      search: { capacity: 10_000, refillPerSecond: 1000, maxKeys: 100 },
      searchEvents: { capacity: 10_000, refillPerSecond: 1000, maxKeys: 100 },
      ...opts.limits,
    },
    logStream: { write: () => {} },
  });

  /** A new person: their id and a valid token. */
  async function person() {
    const id = randomUUID();
    return { id, token: await issuer.sign({}, { sub: id }) };
  }

  function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, token?: string, payload?: object) {
    return app.inject({
      method,
      url,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload ? { payload } : {}),
    });
  }

  return {
    t,
    issuer,
    admin,
    events,
    app,
    person,
    call,
    close: async () => {
      await app.close();
      await t.close();
    },
  };
}

export type TestApp = Awaited<ReturnType<typeof startApp>>;
