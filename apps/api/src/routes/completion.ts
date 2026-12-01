// POST /search/complete (ADR 0035): ways to finish what was typed, from public question titles only. Off by default.
// Nothing typed here is stored or logged, and like search itself it's never in an address, which proxies and
// browsers keep.
import type { FastifyInstance } from 'fastify';
import type { Completer } from '../search/completion.ts';
import { fail } from './common.ts';

export function registerCompletionRoutes(
  app: FastifyInstance,
  deps: { enabled: () => boolean; completer: Completer | null },
) {
  app.post(
    '/search/complete',
    {
      config: { auth: 'optional' },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['q'],
          properties: { q: { type: 'string', minLength: 1, maxLength: 150 } },
        },
      },
    },
    async (req, reply) => {
      const completer = deps.completer;
      if (!deps.enabled() || !completer)
        return fail(reply, 404, 'completion_off', 'Search suggestions aren’t available yet.');
      return { suggestions: completer.complete((req.body as { q: string }).q) };
    },
  );
}
