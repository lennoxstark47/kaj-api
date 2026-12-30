import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import cookieParser from 'cookie-parser';
import express, {
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import helmet from 'helmet';
import type { z } from 'zod';
import { config } from '../config.js';
import { sessionLifetimeMs } from '../services/auth.js';
import { resolveSession, type Ctx, type Session } from '../services/context.js';
import type { ReadableFile } from '../services/files/attachments.js';
import type { Download } from '../services/project-moves/export.js';
import { AppError, invalid, notFound } from '../services/errors.js';
import { toAppError } from './errors.js';
import { log } from './log.js';
import { githubRouter } from './github.js';
import { mcpRouter } from './mcp.js';
import type { File, Route } from './route.js';
import { routes as allRoutes } from './routes.js';

const secure = () => config().KAJ_URL.startsWith('https://');
// The __Host- prefix stops another site on the same domain from setting this cookie.
const cookieName = () => (secure() ? '__Host-kaj_session' : 'kaj_session');

/**
 * Refuses changes sent by another website. The cookie is SameSite=Lax, and this adds two checks:
 * a header that a plain form can't send, and the address of the page that sent the request.
 */
const sameSiteOnly: RequestHandler = (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (req.get('x-kaj-request') !== '1' || (origin && origin !== new URL(config().KAJ_URL).origin)) {
    throw new AppError(403, 'cross_site_request', 'This request did not come from Kaj.');
  }
  next();
};

function parse(schema: z.ZodType | undefined, value: unknown) {
  if (!schema) return undefined;
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) fields[issue.path.join('.') || 'body'] ??= issue.message;
  throw invalid(fields);
}

/**
 * Reads a file into memory, and never onto a disk. It is only called for someone who is signed in. The
 * name comes in a header, because addresses are logged by servers on the way.
 */
async function receiveFile(req: Request, res: Response, most: number) {
  const read = express.raw({ type: () => true, limit: most, inflate: false });
  await new Promise<void>((done, fail) => {
    read(req, res, (error?: unknown) => {
      if (error) fail(error instanceof Error ? error : new Error('The file was cut off'));
      else done();
    });
  });
  let name = '';
  try {
    name = decodeURIComponent(req.get('x-kaj-file-name') ?? '');
  } catch {
    // The contract says what is missing.
  }
  return { name, bytes: Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array() };
}

/**
 * Sends a file that someone attached. Whatever is in it must never act as a page of Kaj: only pictures
 * are named for what they are, and everything else can only be saved.
 */
async function sendAttachment(req: Request, res: Response, file: ReadableFile) {
  if (file.address) {
    // The address is a key to this file for a few minutes, so nothing on the way may keep it.
    return res.set('cache-control', 'no-store').redirect(302, file.address);
  }
  res.set({
    'content-type': file.type,
    'content-disposition': file.disposition,
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    // A browser may keep it, but asks each time, so that access can end at any moment.
    'cache-control': 'private, no-cache',
    etag: `"${file.id}"`,
  });
  if (req.fresh) return void res.status(304).end();
  // Before anything is sent, so that a problem with the storage can still be told.
  const bytes = await file.read();
  res.set('content-length', String(file.bytes));
  await pipeline(Readable.from(bytes), res);
}

/** Sends a project while it is put together, so that it is never in memory as a whole. */
async function sendDownload(res: Response, { name, bytes, read }: Download) {
  res.attachment(name).type('application/zip').set('content-length', String(bytes));
  await pipeline(Readable.from(read()), res);
}

function handle(route: Route): RequestHandler {
  return async (req, res) => {
    const requestId = res.locals.requestId as string;
    res.locals.route = `${route.method.toUpperCase()} ${route.path}`;
    const token = (req.cookies as Record<string, string | undefined>)[cookieName()];

    let session: Session | null = null;
    let ctx: Ctx | null = null;
    if (route.access.kind !== 'public') {
      const slug = route.access.kind === 'workspace' ? String(req.params.workspace) : undefined;
      const found = token ? await resolveSession(token, requestId, slug) : null;
      if (!found) throw new AppError(401, 'not_signed_in', 'Sign in to continue.');
      ({ session, ctx } = found);
      res.locals.userId = session.userId;
      res.locals.workspaceId = ctx?.workspaceId;
      if (route.access.kind === 'workspace' && !ctx) throw notFound('This workspace');
    }

    // An address that can't exist is "not found", the same as one that doesn't.
    if (route.params && !route.params.safeParse(req.params).success) throw notFound();

    const cookie = { httpOnly: true, secure: secure(), sameSite: 'lax', path: '/' } as const;
    const result = await route.handler(
      {
        params: parse(route.params, req.params),
        query: parse(route.query, req.query),
        body: parse(
          route.body,
          route.upload === null ? req.body : await receiveFile(req, res, route.upload),
        ),
        address: req.ip ?? 'unknown',
        requestId,
        cookie: {
          token,
          set: (value) =>
            void res.cookie(cookieName(), value, { ...cookie, maxAge: sessionLifetimeMs }),
          clear: () => void res.clearCookie(cookieName(), cookie),
        },
      },
      { session, ctx },
    );
    res.status(route.status);
    if (route.attachment) await sendAttachment(req, res, result as ReadableFile);
    else if (route.download) await sendDownload(res, result as Download);
    else if (route.file) {
      const { name, text } = result as File;
      res.attachment(name).type('text/csv').send(text);
    } else if (route.response) res.json(route.response.parse(result));
    else res.end();
  };
}

const logRequests: RequestHandler = (_req, res, next) => {
  const started = performance.now();
  res.locals.requestId = randomUUID();
  res.setHeader('x-request-id', res.locals.requestId as string);
  // The pattern of the route, never the address: addresses can hold tokens or text.
  res.on('finish', () => {
    const { requestId, route = 'unknown', userId, workspaceId } = res.locals;
    const ms = Math.round(performance.now() - started);
    log.info({ requestId, route, userId, workspaceId, status: res.statusCode, ms }, 'request');
  });
  next();
};

/** The person closed the page, or stopped the download. */
const isGone = (error: unknown) =>
  (error as { code?: string }).code === 'ERR_STREAM_PREMATURE_CLOSE';

const showError: ErrorRequestHandler = (error: unknown, _req: Request, res, _next) => {
  if (res.headersSent) {
    // In the middle of a file. Cutting it off is the only way left to say so.
    if (!isGone(error)) toAppError(error, res.locals.requestId as string);
    return void res.destroy();
  }
  const shown = toAppError(error, res.locals.requestId as string);
  if (shown.status === 429) res.set('retry-after', String(shown.details.retryAfterSeconds));
  // Set for a file that couldn't be sent after all.
  for (const name of ['content-type', 'content-disposition', 'content-length', 'etag'])
    res.removeHeader(name);
  const { code, message, details } = shown;
  res.status(shown.status).json({ error: { code, message, details } });
};

export function createApp(routes: Route[] = allRoutes) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config().TRUST_PROXY);
  app.use(
    logRequests,
    // This server only answers with data, so its answers may load nothing.
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { 'default-src': ["'none'"], 'frame-ancestors': ["'none'"] },
      },
    }),
  );
  app.use('/api', (_req, res, next) => {
    res.set('cache-control', 'no-store');
    next();
  });
  // Before the cookie is read, so a session can never work there.
  app.use('/mcp', mcpRouter());
  app.use('/api/webhooks/github', githubRouter());
  app.use(sameSiteOnly, cookieParser(), express.json({ limit: '200kb' }));
  for (const route of routes) app[route.method](route.path, handle(route));
  app.use(() => {
    throw notFound();
  });
  app.use(showError);
  return app;
}
