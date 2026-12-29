import { eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { aiSettings as answer, updateAiSettingsBody } from '../../contract/index.js';
import { withWorkspace, type Tx } from '../../db/client.js';
import { aiSettings, users } from '../../db/schema.js';
import { record } from '../activity.js';
import type { Ctx } from '../context.js';
import { AppError, conflict, invalid } from '../errors.js';
import { requirePermission } from '../permissions.js';
import { modelProblems } from './catalogue.js';
import { lock, unlock } from './key.js';
import { chosen, isModel, models, type OwnChoice } from './models.js';
import { readKey } from './openrouter.js';
import { aiOff, spentThisMonth } from './spending.js';

const usualLimitCents = 500;

/** Whether the buttons that need a model are shown. */
export async function aiIsOn(tx: Tx) {
  const [row] = await tx.select({ on: aiSettings.enabled }).from(aiSettings);
  return row?.on ?? false;
}

/** For services/ai/ only: the key leaves this folder nowhere but to OpenRouter. */
export async function readForAsking(ctx: Ctx): Promise<{ key: string; own: OwnChoice }> {
  const [row] = await withWorkspace(ctx, (tx) => tx.select().from(aiSettings));
  if (!row?.enabled || !row.keyEncrypted) throw aiOff();
  const key = unlock(row.keyEncrypted, ctx.workspaceId);
  if (key === null) {
    throw new AppError(
      503,
      'ai_key',
      'Kaj can’t read the saved key any more. A workspace admin can replace it in Settings, AI.',
    );
  }
  return { key, own: row.models };
}

async function describe(tx: Tx): Promise<z.input<typeof answer>> {
  const [row] = await tx
    .select({
      enabled: aiSettings.enabled,
      keySetAt: aiSettings.keySetAt,
      keySetBy: { id: users.id, name: users.name },
      limit: aiSettings.monthlyLimitCents,
      models: aiSettings.models,
    })
    .from(aiSettings)
    .leftJoin(users, eq(users.id, aiSettings.keySetBy));
  const own = row?.models ?? {};
  const first = own.first ?? chosen.write.first;
  const second = own.second ?? chosen.write.second;
  return {
    enabled: row?.enabled ?? false,
    key: row?.keySetAt ? { setBy: row.keySetBy!, setAt: row.keySetAt.toISOString() } : null,
    first,
    second,
    choices: models.map(({ id, name }) => ({ id, name })),
    problems: modelProblems([first, second]),
    monthlyLimitCents: row?.limit ?? usualLimitCents,
    spentThisMonth: await spentThisMonth(tx),
    month: new Date().toISOString().slice(0, 7),
  };
}

export function getAiSettings(ctx: Ctx) {
  requirePermission(ctx, 'workspace.integrations');
  return withWorkspace(ctx, describe);
}

/** Asks OpenRouter about the key, so that a wrong one is found now and not by the next person. */
async function checkKey(key: string) {
  let known: Awaited<ReturnType<typeof readKey>>;
  try {
    known = await readKey(key);
  } catch {
    throw new AppError(
      503,
      'openrouter_unavailable',
      'OpenRouter didn’t answer, so Kaj couldn’t check the key. Try again in a few minutes.',
    );
  }
  if (!known) throw invalid({ key: 'OpenRouter doesn’t know this key. Copy it again.' });
}

export async function updateAiSettings(ctx: Ctx, change: z.infer<typeof updateAiSettingsBody>) {
  requirePermission(ctx, 'workspace.integrations');
  for (const choice of ['first', 'second'] as const) {
    const id = change[choice];
    if (id !== undefined && !isModel(id)) {
      throw invalid({ [choice]: 'Choose one of the models in the list' });
    }
  }
  const read = (tx: Tx) => tx.select().from(aiSettings);
  const [now] = await withWorkspace(ctx, read);
  const willHave =
    change.key === undefined
      ? now?.keyEncrypted
        ? unlock(now.keyEncrypted, ctx.workspaceId)
        : null
      : change.key;
  // Taking the key away turns AI off.
  const willBeOn = change.key === null ? false : (change.enabled ?? now?.enabled ?? false);
  const noKey = () => conflict('ai_key_missing', 'Add an OpenRouter key first, then turn AI on.');
  if (willBeOn && willHave === null) throw noKey();
  // While AI stays off nothing is sent, not even this. The key is checked when it is turned on.
  if (willBeOn && willHave && (change.key || !now?.enabled)) await checkKey(willHave);

  return withWorkspace(ctx, async (tx) => {
    await tx
      .insert(aiSettings)
      .values({ workspaceId: ctx.workspaceId })
      .onConflictDoNothing({ target: aiSettings.workspaceId });
    const [before] = await read(tx).for('update');
    const old = before!;
    // Someone else took the key away, or replaced it, while OpenRouter was asked.
    if (change.key === undefined && willBeOn && old.keyEncrypted !== now?.keyEncrypted) {
      throw conflict('ai_key_changed', 'Someone else just changed the key. Look again, then save.');
    }
    const nextModels: OwnChoice = {
      first: change.first ?? old.models.first,
      second: change.second ?? old.models.second,
    };
    const first = nextModels.first ?? chosen.write.first;
    if (first === (nextModels.second ?? chosen.write.second)) {
      throw invalid({ second: 'Choose two different models, so that one can stand in' });
    }
    const say = (field: string, oldValue: unknown, newValue: unknown) =>
      oldValue === newValue
        ? Promise.resolve()
        : record(tx, ctx, { action: 'workspace.ai', field, oldValue, newValue });

    await say('enabled', old.enabled, willBeOn);
    await say(
      'monthlyLimitCents',
      old.monthlyLimitCents,
      change.monthlyLimitCents ?? old.monthlyLimitCents,
    );
    await say('first', old.models.first ?? null, nextModels.first ?? null);
    await say('second', old.models.second ?? null, nextModels.second ?? null);
    // That it changed, never what it is.
    if (change.key) await record(tx, ctx, { action: 'workspace.ai_key', newValue: 'saved' });
    if (change.key === null && old.keyEncrypted) {
      await record(tx, ctx, { action: 'workspace.ai_key', newValue: 'removed' });
    }
    await tx.update(aiSettings).set({
      enabled: willBeOn,
      monthlyLimitCents: change.monthlyLimitCents ?? old.monthlyLimitCents,
      models: nextModels,
      updatedAt: sql`now()`,
      ...(change.key
        ? {
            keyEncrypted: lock(change.key, ctx.workspaceId),
            keySetBy: ctx.userId,
            keySetAt: new Date(),
          }
        : {}),
      ...(change.key === null ? { keyEncrypted: null, keySetBy: null, keySetAt: null } : {}),
    });
    return describe(tx);
  });
}
