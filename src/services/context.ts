import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { theme, WorkspaceRole } from '../contract/index.js';
import { database } from '../db/client.js';
import type { Automation } from './automation/events.js';
import { hashToken } from './secrets.js';

/** Who is asking, in which workspace. Every service function that touches a workspace needs it. */
export type Ctx = {
  workspaceId: string;
  workspaceSlug: string;
  userId: string;
  workspaceRole: WorkspaceRole;
  /** Set when the request came through Claude. */
  accessTokenId: string | null;
  requestId: string;
  /** Set when a rule does it, for this person. */
  automation?: Automation;
};

export type Session = {
  userId: string;
  email: string;
  name: string;
  theme: z.infer<typeof theme>;
};

type Row = {
  user_id: string;
  email: string;
  name: string;
  theme: Session['theme'];
  workspace_id: string | null;
  workspace_role: WorkspaceRole | null;
};

/**
 * Turns a session cookie into a person, and checks their membership of the workspace in the address.
 * It runs on every request, so a removed person or suspended workspace is refused at once.
 */
export async function resolveSession(
  token: string,
  requestId: string,
  slug?: string,
): Promise<{ session: Session; ctx: Ctx | null } | null> {
  const { rows } = await database().execute<Row>(
    sql`select * from session_context(${hashToken(token)}, ${slug ?? null})`,
  );
  const row = rows[0];
  if (!row) return null;
  const session = { userId: row.user_id, email: row.email, name: row.name, theme: row.theme };
  if (!slug || !row.workspace_id || !row.workspace_role) return { session, ctx: null };
  return {
    session,
    ctx: {
      workspaceId: row.workspace_id,
      workspaceSlug: slug,
      userId: row.user_id,
      workspaceRole: row.workspace_role,
      accessTokenId: null,
      requestId,
    },
  };
}
