// Reads configuration from the environment once, at startup, and refuses to
// start if anything is missing or unsafe. A server that boots with a weak or
// absent secret is worse than one that doesn't boot.
import { tlsProblem } from './db-target.ts';
import { createECDH } from 'node:crypto';
import type { VapidKeys } from './push.ts';

/** Where this server runs. Each has its own database, sign-in and secrets (docs/adr/0002). */
export type Environment = 'development' | 'staging' | 'production';

export interface Config {
  production: boolean;
  environment: Environment;
  /** The commit this build came from (set when the image is built); null on your computer. */
  release: string | null;
  host: string;
  port: number;
  databaseUrl: string;
  /** The CA that signed the database's certificate, when Node doesn't trust it by itself. */
  databaseCaPem: string | null;
  /** The one website origin allowed to call this API from a browser. */
  webOrigin: string;
  /**
   * How many reverse proxies sit in front of the server. Only that many
   * X-Forwarded-For entries are trusted; anything further left was written
   * by the client and could be forged to dodge rate limits. Measure it on
   * each host before setting it (docs/RUNBOOK.md).
   */
  trustProxyHops: number;
  /**
   * Key for one-way hashes: visitor addresses (rate limits) and deleted
   * account ids. Neither is ever stored in readable form.
   */
  ipHashKey: Buffer;
  /** Supabase project URL, e.g. https://abcd.supabase.co. Tokens must be issued by it. */
  supabaseUrl: string;
  /** Supabase secret key, used only to delete a person's sign-in. */
  supabaseSecretKey: string;
  /** Web push keys; push is off without them. */
  vapid: VapidKeys | null;
  /** Razorpay keys (ADR 0034); payments are unavailable without them, whatever the `payments` switch says. */
  razorpay: RazorpayKeys | null;
}

export interface RazorpayKeys {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const production = env.NODE_ENV === 'production';

  // A deployed server names its environment; nothing defaults to production.
  const environment = env.APP_ENV ?? (production ? '' : 'development');
  if (production ? environment !== 'staging' && environment !== 'production' : environment !== 'development') {
    problems.push(
      production
        ? 'APP_ENV must be staging or production'
        : 'APP_ENV must be development (or unset) outside NODE_ENV=production',
    );
  }
  const release = env.RELEASE ?? null;
  if (release !== null && !/^[0-9a-f]{40}$/.test(release)) problems.push('RELEASE must be a full commit hash');

  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PORT must be a port number');

  const databaseUrl = env.DATABASE_URL ?? '';
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) problems.push('DATABASE_URL must be a postgres:// URL');
  else if (production) {
    const tls = tlsProblem(databaseUrl);
    if (tls) problems.push(`DATABASE_URL ${tls}`);
  }
  const databaseCaPem = env.DATABASE_CA_PEM ?? null;

  const webOrigin = env.WEB_ORIGIN ?? (production ? '' : 'http://localhost:5173');
  if (!isOrigin(webOrigin)) problems.push('WEB_ORIGIN must be an origin like https://example.pages.dev (no path)');
  else if (production && !webOrigin.startsWith('https://')) problems.push('WEB_ORIGIN must use https in production');

  // In development there is no proxy. In production the value must be
  // measured and set deliberately, so there is no default.
  const hopsRaw = env.TRUST_PROXY_HOPS ?? (production ? undefined : '0');
  const trustProxyHops = Number(hopsRaw);
  if (hopsRaw === undefined || !Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 5) {
    problems.push('TRUST_PROXY_HOPS must be set to the measured number of proxies (0-5)');
  }

  const keyHex = env.IP_HASH_KEY ?? '';
  if (!/^[0-9a-f]{64,}$/i.test(keyHex))
    problems.push('IP_HASH_KEY must be at least 32 random bytes in hex (openssl rand -hex 32)');

  const supabaseUrl = env.SUPABASE_URL ?? (production ? '' : 'http://localhost:54321');
  if (!isOrigin(supabaseUrl)) problems.push('SUPABASE_URL must be an origin like https://abcd.supabase.co');
  else if (production && !supabaseUrl.startsWith('https://'))
    problems.push('SUPABASE_URL must use https in production');

  const supabaseSecretKey = env.SUPABASE_SECRET_KEY ?? '';
  if (supabaseSecretKey.length < 20)
    problems.push('SUPABASE_SECRET_KEY must be set (Supabase: Project Settings → API Keys → secret)');

  // Web push: both keys or neither. A mismatched pair would sign every push
  // wrongly, so it is caught here (the public key must come from the private).
  let vapid: VapidKeys | null = null;
  const vapidPublic = env.VAPID_PUBLIC_KEY ?? '';
  const vapidPrivate = env.VAPID_PRIVATE_KEY ?? '';
  if (vapidPublic || vapidPrivate) {
    let matches = false;
    try {
      const ecdh = createECDH('prime256v1');
      ecdh.setPrivateKey(Buffer.from(vapidPrivate, 'base64url'));
      matches = /^[A-Za-z0-9_-]{43}$/.test(vapidPrivate) && ecdh.getPublicKey().toString('base64url') === vapidPublic;
    } catch {
      /* reported below */
    }
    if (!matches)
      problems.push(
        'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be a matching P-256 pair (node scripts/vapid-keys.mjs)',
      );
    else vapid = { publicKey: vapidPublic, privateKey: vapidPrivate, subject: env.VAPID_SUBJECT ?? webOrigin };
  }

  // Payments (ADR 0034): all three or none. Live keys only on a deployed production server.
  let razorpay: RazorpayKeys | null = null;
  const keyId = env.RAZORPAY_KEY_ID ?? '';
  const keySecret = env.RAZORPAY_KEY_SECRET ?? '';
  const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET ?? '';
  if (keyId || keySecret || webhookSecret) {
    if (!keyId || !keySecret || !webhookSecret)
      problems.push('RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET must be set together, or none');
    else if (!/^rzp_(test|live)_[A-Za-z0-9]{8,40}$/.test(keyId))
      problems.push('RAZORPAY_KEY_ID must be a Razorpay key id (rzp_test_… or rzp_live_…)');
    else if (keyId.startsWith('rzp_test_') && environment === 'production')
      problems.push('RAZORPAY_KEY_ID: a test key on production would record test cards as paid; use a rzp_live_ key');
    else if (keyId.startsWith('rzp_live_') && environment !== 'production')
      problems.push('RAZORPAY_KEY_ID: live keys only on the production server; use a rzp_test_ key here');
    else if (keySecret.length < 16 || webhookSecret.length < 16)
      problems.push('RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET must each be at least 16 characters');
    else razorpay = { keyId, keySecret, webhookSecret };
  }

  // Values are never echoed: they may be secrets.
  if (problems.length) throw new ConfigError(`Configuration problems:\n  - ${problems.join('\n  - ')}`);

  return {
    production,
    environment: environment as Environment,
    release,
    host: env.HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
    port,
    databaseUrl,
    databaseCaPem,
    webOrigin,
    trustProxyHops,
    ipHashKey: Buffer.from(keyHex, 'hex'),
    supabaseUrl,
    supabaseSecretKey,
    vapid,
    razorpay,
  };
}

function isOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === value;
  } catch {
    return false;
  }
}
