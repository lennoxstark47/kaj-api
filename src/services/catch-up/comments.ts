import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import { comments, users } from '../../db/schema.js';
import { forModel, sentencesOf } from '../ai/text.js';

/** A comment by a person, or by Claude for them. */
export type Said = {
  id: string;
  at: Date;
  by: { id: string; name: string };
  throughClaude: boolean;
  body: string;
};

/** Older ones say little about where an issue stands now. */
const mostRead = 200;

/** Newest first. What a rule wrote is left out: it asks nothing, answers nothing and decides nothing. */
export async function readSaid(tx: Tx, issueId: string): Promise<{ said: Said[]; total: number }> {
  const byPeople = and(
    eq(comments.issueId, issueId),
    isNull(comments.deletedAt),
    isNull(comments.automationRuleId),
  );
  const rows = await tx
    .select({
      id: comments.id,
      at: comments.createdAt,
      by: { id: users.id, name: users.name },
      tokenId: comments.accessTokenId,
      body: comments.body,
    })
    .from(comments)
    .innerJoin(users, eq(users.id, comments.authorId))
    .where(byPeople)
    .orderBy(desc(comments.createdAt), desc(comments.id))
    .limit(mostRead);
  return {
    said: rows.map(({ tokenId, ...row }) => ({ ...row, throughClaude: tokenId !== null })),
    total: rows.length < mostRead ? rows.length : await tx.$count(comments, byPeople),
  };
}

/** Claude and the person it writes for are two voices: one can answer the other. */
export const voiceOf = ({ by, throughClaude }: Pick<Said, 'by' | 'throughClaude'>) =>
  `${by.id} ${throughClaude ? 'claude' : 'person'}`;

export const commentSource = ({ id, at, by, throughClaude }: Said) => ({
  kind: 'comment' as const,
  id,
  at: at.toISOString(),
  by,
  throughClaude,
  rule: null,
});

const mark = /^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\p{Nd}+[.)]\s+)/u;
const asks = /[?？؟][)\]”"’'*_]*$/u;
const longestQuestion = 200;

/** The questions in a comment, without marks. What is quoted or in code isn't asked here. */
export function questionsIn(body: string) {
  const { text, restore } = forModel(body);
  return text
    .split('\n')
    .flatMap((line) => sentencesOf(line.replace(mark, '')))
    .filter((sentence) => asks.test(sentence) && /\p{L}/u.test(sentence))
    .map((sentence) => {
      const plain = restore(sentence)
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\*\*|__|`/g, '');
      return plain.length > longestQuestion
        ? `${plain.slice(0, longestQuestion - 1).trimEnd()}…`
        : plain;
    });
}

/**
 * Comments with a question that nobody else has written after, newest first. Whether a later comment
 * really answers it can't be told by code, so any comment by someone else counts as an answer.
 */
export function unanswered(said: Said[]) {
  const last = said[0] && voiceOf(said[0]);
  const end = said.findIndex((comment) => voiceOf(comment) !== last);
  return said.slice(0, end === -1 ? undefined : end).flatMap((comment) => {
    const questions = questionsIn(comment.body);
    return questions.length > 0 ? [{ comment, questions }] : [];
  });
}
