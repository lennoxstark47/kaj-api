import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { createTokenBody, WorkspaceRole } from '../contract/index.js';
import { database, withWorkspace, type Tx } from '../db/client.js';
import { accessTokens, workspaces } from '../db/schema.js';
import { record } from './activity.js';
import type { Ctx } from './context.js';
import { AppError, conflict, notFound } from './errors.js';
import { requirePermission } from './permissions.js';
import { hashToken, newToken } from './secrets.js';

/** The start makes a leaked token easy to recognise, for people and for secret scanners. */
const prefix = 'kaj_pat_';
const day = 24 * 60 * 60 * 1000;
export const readScope = 'kaj:read';
export const writeScope = 'kaj:write';

// The app's database user can't read token_hash, so columns are always named.
const columns = {
  id: accessTokens.id,
  name: accessTokens.name,
  scopes: accessTokens.scopes,
  createdAt: accessTokens.createdAt,
  lastUsedAt: accessTokens.lastUsedAt,
  expiresAt: accessTokens.expiresAt,
};

type Row = {
  id: string;
  name: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date;
};

const show = ({ scopes, ...row }: Row) => ({
  ...row,
  canChange: scopes.includes(writeScope),
  createdAt: row.createdAt.toISOString(),
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  expiresAt: row.expiresAt.toISOString(),
  expired: row.expiresAt <= new Date(),
});

/** Your own only. An admin turns Claude off or deactivates a person instead. */
export async function listTokens(ctx: Ctx) {
  requirePermission(ctx, 'token.manage_own');
  const rows = await withWorkspace(ctx, (tx) =>
    tx
      .select(columns)
      .from(accessTokens)
      .where(and(eq(accessTokens.userId, ctx.userId), isNull(accessTokens.revokedAt)))
      .orderBy(desc(accessTokens.createdAt)),
  );
  return rows.map(show);
}

export async function createToken(ctx: Ctx, input: z.infer<typeof createTokenBody>) {
  requirePermission(ctx, 'token.manage_own');
  const token = prefix + newToken();
  const row = await withWorkspace(ctx, async (tx) => {
    const [workspace] = await tx.select({ on: workspaces.mcpEnabled }).from(workspaces);
    if (!workspace?.on) {
      throw conflict('claude_off', 'An admin has turned Claude off for this workspace.');
    }
    const scopes = input.canChange ? [readScope, writeScope] : [readScope];
    const [created] = await tx
      .insert(accessTokens)
      .values({
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        name: input.name,
        tokenHash: hashToken(token),
        scopes,
        expiresAt: new Date(Date.now() + input.expiresInDays * day),
      })
      .returning(columns);
    await record(tx, ctx, {
      action: 'token.created',
      newValue: { tokenId: created!.id, name: input.name, scopes },
    });
    return created!;
  });
  return { ...show(row), token };
}

export async function revokeToken(ctx: Ctx, id: string) {
  requirePermission(ctx, 'token.manage_own');
  await withWorkspace(ctx, async (tx) => {
    const [row] = await tx
      .update(accessTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(accessTokens.id, id),
          eq(accessTokens.userId, ctx.userId),
          isNull(accessTokens.revokedAt),
        ),
      )
      .returning({ name: accessTokens.name });
    if (!row) throw notFound('This token');
    await record(tx, ctx, { action: 'token.revoked', oldValue: { tokenId: id, name: row.name } });
  });
}

/** For someone who is being deactivated. The record of that covers this too. */
export const revokeAllTokens = (tx: Tx, userId: string) =>
  tx
    .update(accessTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(accessTokens.userId, userId), isNull(accessTokens.revokedAt)));

type ContextRow = {
  token_id: string;
  user_id: string;
  workspace_id: string;
  workspace_slug: string;
  workspace_role: WorkspaceRole;
  scopes: string[];
  mcp_enabled: boolean;
};

/**
 * Turns an access token into a person in one workspace. It runs on every call, so a revoked or
 * expired token, a removed person or a suspended workspace is refused at once.
 */
export async function resolveAccessToken(
  token: string,
  requestId: string,
): Promise<{ ctx: Ctx; scopes: string[] } | null> {
  if (!token.startsWith(prefix)) return null;
  const { rows } = await database().execute<ContextRow>(
    sql`select * from access_token_context(${hashToken(token)})`,
  );
  const row = rows[0];
  if (!row) return null;
  if (!row.mcp_enabled) {
    throw new AppError(403, 'claude_off', 'An admin has turned Claude off for this workspace.');
  }
  return {
    scopes: row.scopes,
    ctx: {
      workspaceId: row.workspace_id,
      workspaceSlug: row.workspace_slug,
      userId: row.user_id,
      workspaceRole: row.workspace_role,
      accessTokenId: row.token_id,
      requestId,
    },
  };
}
