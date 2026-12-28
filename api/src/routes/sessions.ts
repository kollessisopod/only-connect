import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { bearerToken, signToken, signEntryToken, verifySessionAccess, verifyToken } from '../auth.js';
import { loginLimits, TokenBucket } from '../ratelimit.js';
import { matchesPassword, type HostedSession } from '../sessions/store.js';

const createSchema = z.object({ name: z.string().trim().min(1).max(80), adminPassword: z.string().min(8).max(200), entryPassword: z.string().max(200).optional() }).strict();
const passwordSchema = z.object({ password: z.string().max(200).default('') });
const creates = new TokenBucket({ capacity: 10, refillPerSecond: 1 / 60 });

declare module 'fastify' { interface FastifyRequest { hostedSession?: HostedSession; } }

export async function registerSessionRoutes(app: FastifyInstance) {
  // Resolve once per request. Never mutate a shared "current session" across requests.
  app.addHook('preHandler', async (request, reply) => {
    const id = request.headers['x-session-id'];
    if (id === undefined) return;
    const session = typeof id === 'string' ? app.sessions.get(id) : undefined;
    if (!session) return reply.code(404).send({ error: 'Session not found or closed', code: 'session_closed' });
    request.hostedSession = session;
    if (request.url.split('?')[0] === '/api/state' && session.record.entryPassword && !verifySessionAccess(bearerToken(request.headers.authorization), session.record.id)) {
      return reply.code(401).send({ error: 'Enter the session password', code: 'unauthorized' });
    }
  });
  app.get('/api/sessions', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return app.sessions.list();
  });
  app.post('/api/sessions', async (request, reply) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Provide a session name and a host password of 8–200 characters', code: 'validation' });
    if (!creates.tryTake(request.ip)) return reply.code(429).send({ error: 'Too many sessions created; please wait', code: 'rate_limited' });
    const { name, adminPassword, entryPassword } = parsed.data;
    const session = await app.sessions.create(name, adminPassword, entryPassword);
    return reply.code(201).send({ id: session.record.id, ...signToken(session.record.id, session.record.id) });
  });
  for (const role of ['host', 'join'] as const) {
    app.post<{ Params: { id: string } }>(`/api/sessions/:id/${role}`, async (request, reply) => {
      const session = app.sessions.get(request.params.id);
      if (!session) return reply.code(404).send({ error: 'Session not found or closed', code: 'session_closed' });
      const parsed = passwordSchema.safeParse(request.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid password', code: 'validation' });
      const key = request.ip;
      const retry = Math.max(loginLimits.perClient.retryAfterSeconds(key), loginLimits.global.retryAfterSeconds('global'));
      if (retry > 0) return reply.code(429).header('Retry-After', String(retry)).send({ error: 'Too many attempts; please wait', code: 'rate_limited' });
      const hash = role === 'host' ? session.record.adminPassword : session.record.entryPassword;
      if (hash && !await matchesPassword(parsed.data.password, hash)) {
        loginLimits.perClient.tryTake(key); loginLimits.global.tryTake('global');
        return reply.code(401).send({ error: 'Incorrect password', code: 'bad_credentials' });
      }
      return role === 'host' ? signToken(session.record.id, session.record.id) : signEntryToken(session.record.id);
    });
  }
  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    const claims = verifyToken(bearerToken(request.headers.authorization));
    if (claims?.sessionId !== request.params.id) return reply.code(401).send({ error: 'Unauthorized', code: 'unauthorized' });
    await app.sessions.close(request.params.id);
    return reply.code(204).send();
  });
}
