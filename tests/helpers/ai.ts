import { asOwner, createWorld, type Person, type World } from './world.js';
import { goodKey, startFakeOpenRouter, type FakeOpenRouter } from './fake-openrouter.js';

export * from './fake-openrouter.js';

let shared: Promise<FakeOpenRouter> | undefined;
/** One for the whole test file. */
export const sharedOpenRouter = () => (shared ??= startFakeOpenRouter());

export async function turnOnAi(world: World, fields: object = {}) {
  await sharedOpenRouter();
  await world.admin
    .patch(`${world.base}/ai/settings`, { enabled: true, key: goodKey, ...fields })
    .expect(200);
}
export async function worldWithAi(fields?: object) {
  const world = await createWorld();
  await turnOnAi(world, fields);
  return world;
}

export const refunds = {
  type: 'story',
  title: 'Refunds for cancelled orders',
  description:
    'Customers should get their money back. Show it in the order history, and tell the pharmacy.',
};
export const write = (world: World, body: object = {}, person: Person = world.developer) =>
  person.post(`${world.base}/projects/MED/ticket-check/write`, {
    ...refunds,
    want: 'end',
    ...body,
  });
export const written = (done_when: string | null, question: string | null = null, from = [1]) =>
  JSON.stringify({ done_when, from, question });

type Row = {
  job: string;
  model: string;
  tokens_in: number;
  tokens_out: number;
  cost: string;
  result: string;
};
export const requestsOf = (world: World) =>
  asOwner<Row>('select * from ai_requests where workspace_id = $1 order by created_at', [
    world.workspaceId,
  ]);
export const spentIn = async (world: World) => {
  const { body } = await world.admin.get(`${world.base}/ai/settings`).expect(200);
  return (body as { spentThisMonth: number }).spentThisMonth;
};
