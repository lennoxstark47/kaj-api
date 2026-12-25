import express, { type Router } from 'express';
import { z } from 'zod';
import { AppError, invalid, notFound } from '../services/errors.js';
import { receiveMessage } from '../services/github/receive.js';
import { githubSettings } from '../services/github/settings.js';
import { signatureFits } from '../services/github/signature.js';

/** GitHub's documentation says apps get JSON, or a form with the JSON in one field. */
function messageIn(body: Buffer, type: string | undefined): unknown {
  const text = body.toString('utf8');
  const isForm = type?.startsWith('application/x-www-form-urlencoded');
  try {
    return JSON.parse(isForm ? (new URLSearchParams(text).get('payload') ?? '') : text);
  } catch {
    throw invalid({ body: 'Send valid JSON' });
  }
}

/**
 * The only address that accepts changes without a session or a token. GitHub's signature takes their
 * place, and is checked before anything is read. What was sent never goes in the logs.
 */
export function githubRouter(): Router {
  const router = express.Router();
  router.post(
    '/',
    (_req, res, next) => {
      res.locals.route = 'POST /api/webhooks/github';
      if (!githubSettings()) throw notFound();
      next();
    },
    // The exact bytes, because the signature covers those. Nothing is unpacked before it is checked.
    express.raw({ type: () => true, limit: '5mb', inflate: false }),
    async (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const { webhookSecret } = githubSettings()!;
      if (!signatureFits(webhookSecret, body, req.get('x-hub-signature-256'))) {
        throw new AppError(401, 'invalid_signature', 'This message was not signed by GitHub.');
      }
      const delivery = z.guid().safeParse(req.get('x-github-delivery'));
      if (!delivery.success) throw invalid({ 'x-github-delivery': 'The number is missing.' });
      const message = messageIn(body, req.get('content-type'));
      await receiveMessage(delivery.data, req.get('x-github-event') ?? '', message);
      res.status(202).end();
    },
  );
  return router;
}
