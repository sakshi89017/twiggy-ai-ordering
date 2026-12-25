import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { join } from 'node:path';
import { z } from 'zod';
import { q } from './db.ts';
import { createEvalToken, getUserProfile, loginUser, signupUser, updateUserProfile, verifyToken } from './auth.ts';
import * as commerce from './commerce.ts';
import { handleMcpRequest } from './mcp.ts';
import { resolveLlmConfig, runGenieChat } from './genie.ts';
import { ensureSeeded } from './seed.ts';
import { CITY_COORDS, HIGH_VALUE_THRESHOLD } from './safety.ts';

export const app = express();
const PORT = Number(process.env.PORT ?? 4000);

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(join(process.cwd(), 'public')));

// Ensure schema & seed exist once per cold start (idempotent for Neon/Postgres & Vercel /tmp PGlite).
app.use(async (req, _res, next) => {
  if (req.path.startsWith('/api/') || req.path === '/mcp') {
    try { await ensureSeeded(); } catch (err) { return next(err); }
  }
  next();
});

// --- Public endpoints ---
app.get('/api/health', async (_req, res) => {
  const counts = (await q(`SELECT (SELECT count(*)::int FROM restaurants) restaurants, (SELECT count(*)::int FROM dishes) dishes`))[0];
  const llm = resolveLlmConfig();
  res.json({ status: 'ok', mcp_endpoint: '/mcp', llm_provider: llm.provider, llm_model: llm.model, high_value_threshold: HIGH_VALUE_THRESHOLD, counts });
});

app.get('/api/meta', (_req, res) => {
  res.json({
    cities: Object.keys(CITY_COORDS),
    demo_users: [
      { email: 'asha@twiggy.local', label: 'Asha · Bengaluru · Veg · No peanut' },
      { email: 'kiran@twiggy.local', label: 'Kiran · Mumbai · Jain' },
      { email: 'ravi@twiggy.local', label: 'Ravi · Hyderabad · Non-veg · No shellfish' },
    ],
    demo_password: process.env.DEV_PASSWORD ?? 'twiggy-dev',
  });
});

// Required contract: creates a fresh isolated user and returns { token }.
app.post('/api/eval/token', async (req, res, next) => {
  try { res.json(await createEvalToken(req.body)); } catch (err) { next(err); }
});

app.post('/api/auth/signup', async (req, res, next) => {
  try { res.status(201).json(await signupUser(req.body)); } catch (err) { next(err); }
});

app.post('/api/auth/login', async (req, res) => {
  try { res.json(await loginUser(req.body?.email, req.body?.password)); }
  catch (err) { res.status(401).json({ error: err instanceof Error ? err.message : 'Invalid login' }); }
});

// Remote Streamable HTTP MCP endpoint (/mcp)
app.all('/mcp', handleMcpRequest);

// --- Protected REST & Genie endpoints ---
function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? (typeof req.query.token === 'string' ? req.query.token : undefined);
  const userId = verifyToken(header);
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.locals.userId = userId;
  res.locals.token = header!.startsWith('Bearer ') ? header!.slice(7).trim() : header!.trim();
  next();
}

const wrap = (fn: (u: string, req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try { res.json(await fn(res.locals.userId, req)); } catch (err) { next(err); }
  };

const num = (v: unknown) => (v != null && v !== '' ? Number(v) : undefined);

app.get('/api/profile', requireAuth, wrap((u) => getUserProfile(u)));
app.put('/api/profile', requireAuth, wrap((u, req) => updateUserProfile(u, req.body)));

app.get('/api/restaurants', requireAuth, wrap((u, req) => commerce.searchRestaurants(u, {
  city: req.query.city ? String(req.query.city) : undefined,
  cuisine: req.query.cuisine ? String(req.query.cuisine) : undefined,
  query: req.query.q ? String(req.query.q) : undefined,
  min_rating: num(req.query.min_rating),
  include_closed: req.query.include_closed === 'true',
  limit: num(req.query.limit) ?? 30,
})));

app.get('/api/restaurants/:id/menu', requireAuth, wrap((u, req) => commerce.getMenu(u, String(req.params.id), {
  safe_only: req.query.safe_only === 'true',
  query: req.query.q ? String(req.query.q) : undefined,
})));

app.get('/api/cart', requireAuth, wrap((u) => commerce.viewCart(u)));
app.post('/api/cart/items', requireAuth, wrap((u, req) => {
  const b = z.object({ dish_id: z.string(), quantity: z.coerce.number().int().min(1).max(50).default(1), constraints: z.record(z.unknown()).optional() }).parse(req.body);
  return commerce.addToCart(u, b.dish_id, b.quantity, b.constraints);
}));
app.delete('/api/cart/items/:id', requireAuth, wrap((u, req) => commerce.removeFromCart(u, String(req.params.id))));
app.delete('/api/cart', requireAuth, wrap((u) => commerce.clearCart(u)));

app.post('/api/orders/preview', requireAuth, wrap((u) => commerce.previewOrder(u)));
app.post('/api/orders', requireAuth, wrap((u, req) => {
  const b = z.object({ confirmation_id: z.string().uuid(), confirm_high_value: z.boolean().optional() }).parse(req.body);
  return commerce.placeOrder(u, b.confirmation_id, Boolean(b.confirm_high_value));
}));
app.get('/api/orders', requireAuth, wrap((u) => commerce.listOrders(u)));
app.get('/api/orders/:id', requireAuth, wrap((u, req) => commerce.trackOrder(u, String(req.params.id))));
app.post('/api/orders/:id/cancel', requireAuth, wrap((u, req) => commerce.cancelOrder(u, String(req.params.id))));
app.post('/api/orders/:id/advance', requireAuth, wrap((u, req) => commerce.advanceOrder(u, String(req.params.id))));

// SSE live order tracking stream
app.get('/api/orders/:id/stream', requireAuth, async (req, res) => {
  const userId = res.locals.userId as string;
  const orderId = String(req.params.id);
  let last: any;
  try { last = await commerce.trackOrder(userId, orderId); }
  catch (err) { res.status(404).json({ error: err instanceof Error ? err.message : 'Not found' }); return; }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  let status = last.status;
  const send = (data: any) => res.write(`event: status\ndata: ${JSON.stringify(data)}\n\n`);
  send(last);

  const onUpdate = (data: any) => {
    if (data.status !== status) { status = data.status; send(data); }
    if (data.status === 'DELIVERED' || data.status === 'CANCELLED') { cleanup(); res.end(); }
  };
  commerce.orderEvents.on(`order:${orderId}`, onUpdate);
  const timer = setInterval(async () => {
    try { const latest = await commerce.trackOrder(userId, orderId); if (latest.status !== status) onUpdate(latest); }
    catch { cleanup(); res.end(); }
  }, 2000);
  const cleanup = () => { clearInterval(timer); commerce.orderEvents.off(`order:${orderId}`, onUpdate); };
  req.on('close', cleanup);
});

// Genie streaming chat
app.get('/api/genie/history', requireAuth, wrap(async (u) => ({
  messages: await q(`SELECT id, role, content, tool_trace, created_at FROM chat_messages WHERE user_id=$1 ORDER BY id ASC LIMIT 50`, [u]),
})));
app.delete('/api/genie/history', requireAuth, wrap(async (u) => {
  await q(`DELETE FROM chat_messages WHERE user_id=$1`, [u]);
  return { cleared: true };
}));

app.post('/api/genie/chat', requireAuth, async (req, res) => {
  const message = String(req.body?.message ?? '').trim();
  if (!message) { res.status(400).json({ error: 'message is required' }); return; }
  const args = {
    userId: res.locals.userId as string,
    bearerToken: res.locals.token as string,
    port: process.env.VERCEL ? 0 : Number(req.socket.localPort || PORT),
    message,
    persist: req.body?.persist !== false,
  };

  if (req.body?.stream === false) {
    try { res.json(await runGenieChat(args)); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : 'Genie error' }); }
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (e: { type: string; data: unknown }) => !res.writableEnded && res.write(`event: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`);

  try { await runGenieChat({ ...args, emit: send }); }
  catch (err) { send({ type: 'error', data: { error: err instanceof Error ? err.message : 'Genie error' } }); }
  finally { if (!res.writableEnded) res.end(); }
});

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  const msg = err?.name === 'ZodError'
    ? err.issues.map((i: any) => `${i.path.join('.')}: ${i.message}`).join('; ')
    : err?.message || 'Request failed';
  res.status(400).json({ error: msg });
});

if (process.argv[1]?.endsWith('server.ts')) {
  app.listen(PORT, () => console.log(`Twiggy + MCP (/mcp) + Genie UI listening on http://localhost:${PORT} [LLM: ${resolveLlmConfig().provider}]`));
}

export default app;
