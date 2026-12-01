// Click tokens (ADR 0036) are kept 90 days: long enough for a network to report a sale, then gone. Sales are kept 13
// months, as the consent's own words promise.
import type { Database } from '../db.ts';

export const TOKEN_DAYS = 90;

export async function sweepAffiliateTokens(db: Pick<Database, 'asSystem'>): Promise<number> {
  return db.asSystem(async q => {
    const tokens = await q.query('DELETE FROM app.affiliate_click_tokens WHERE created_on < current_date - $1::int', [
      TOKEN_DAYS,
    ]);
    const sales = await q.query(
      "DELETE FROM app.affiliate_conversions WHERE reported_at < now() - interval '13 months'",
    );
    return (tokens.rowCount ?? 0) + (sales.rowCount ?? 0);
  });
}
