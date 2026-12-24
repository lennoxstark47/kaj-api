import { toNodeHandler } from '@modelcontextprotocol/node';
import express, { type ErrorRequestHandler, type RequestHandler, type Router } from 'express';
import { config } from '../config.js';
import { hints } from '../mcp/tool.js';
import { createToolServer } from '../mcp/server.js';
import { tools } from '../mcp/tools.js';
import type { Ctx } from '../services/context.js';
import { AppError } from '../services/errors.js';
import { limits } from '../services/rate-limit.js';
import { resolveAccessToken } from '../services/tokens.js';
import { log, safeError } from './log.js';
import { toAppError } from './errors.js';

/** Browsers send where a request comes from, and only Kaj's own pages may call. Claude sends nothing. */
const originOnly: RequestHandler = (req, _res, next) => {
  const origin = req.get('origin');
  if (origin !== undefined && origin !== new URL(config().KAJ_URL).origin) {
    throw new AppError(403, 'cross_site_request', 'This request did not come from Kaj.');
  }
  next();
};

/** The token decides the person and the workspace. A session cookie is never looked at. */
const signIn: RequestHandler = async (req, res, next) => {
  const token = /^Bearer ([\w-]{1,200})$/i.exec(req.get('authorization') ?? '')?.[1];
  const found = token ? await resolveAccessToken(token, res.locals.requestId as string) : null;
  if (!token || !found) {
    throw new AppError(
      401,
      'invalid_token',
      'This access token is missing, revoked or expired. Create a new one in Kaj, under Claude connection.',
    );
  }
  const { ctx, scopes } = found;
  Object.assign(res.locals, { userId: ctx.userId, workspaceId: ctx.workspaceId });
  limits.claudeCalls.take(ctx.accessTokenId!);
  // The name the SDK looks for. It hands this to the tools.
  Object.assign(req, { auth: { token: '', clientId: ctx.accessTokenId!, scopes, extra: { ctx } } });
  res.locals.accessTokenId = ctx.accessTokenId;
  next();
};

const changing = new Set(
  tools.filter((tool) => hints[tool.kind].readOnlyHint !== true).map((tool) => tool.name),
);
const known = new Set(tools.map((tool) => tool.name));

/** Counts changes, and names the tool in the log. What was sent to it is never logged. */
const countChanges: RequestHandler = (req, res, next) => {
  const body = req.body as { method?: unknown; params?: { name?: unknown } } | undefined;
  // Several in one request would get past the limits, and the protocol no longer allows it.
  if (Array.isArray(body)) {
    throw new AppError(400, 'bad_request', 'Send one message in each request.');
  }
  const name = body?.method === 'tools/call' ? body.params?.name : undefined;
  if (typeof name === 'string' && known.has(name)) {
    res.locals.route = `POST /mcp ${name}`;
    if (changing.has(name)) limits.claudeChanges.take(res.locals.accessTokenId as string);
  }
  next();
};

/** Errors before a tool runs, in the shape this protocol uses. */
const showError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  const shown = toAppError(error, res.locals.requestId as string);
  if (shown.status === 429) res.set('retry-after', String(shown.details.retryAfterSeconds));
  if (shown.status === 401) res.set('www-authenticate', 'Bearer error="invalid_token"');
  res.status(shown.status).json({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32_000, message: shown.message, data: { code: shown.code } },
  });
};

/** What Claude connects to. It shares nothing with /api/v1 except the services. */
export function mcpRouter(): Router {
  const unexpected = (error: unknown, ctx?: Ctx) =>
    log.error({ requestId: ctx?.requestId, ...safeError(error) }, 'Claude request failed');
  const server = toNodeHandler(createToolServer(unexpected), {
    onerror: (error) => unexpected(error),
  });
  const router = express.Router();
  router.use((_req, res, next) => {
    res.locals.route = 'POST /mcp';
    res.set('cache-control', 'no-store');
    next();
  });
  router.use(originOnly);
  // No sessions and no stream to open, so POST is all there is.
  router.all('/', (req, res, next) => {
    if (req.method === 'POST') return next();
    res.set('allow', 'POST');
    throw new AppError(405, 'method_not_allowed', 'Use POST.');
  });
  // The token first, so only someone with one can send a large body.
  router.post(
    '/',
    signIn,
    express.json({ limit: '4mb' }),
    countChanges,
    (req, res) => void server(req, res, req.body),
  );
  router.use(showError);
  return router;
}
