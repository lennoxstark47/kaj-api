import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as activityService from '../src/services/activity.js';
import { asOwner, createWorld, type World } from './helpers/world.js';

let world: World;
beforeAll(async () => {
  world = await createWorld();
});
const actions = async (projectId: string) =>
  (
    await asOwner<{ action: string }>(
      'select action from activity where project_id = $1 order by created_at',
      [projectId],
    )
  ).map((row) => row.action);

describe('projects', () => {
  it('start with four statuses, and the creator as manager and lead', async () => {
    const { body } = await world.member.post(`${world.base}/projects`, {
      name: ' Pharmacy portal ',
      key: 'phr',
    });
    expect(body).toMatchObject({
      key: 'PHR',
      name: 'Pharmacy portal',
      role: 'manager',
      archived: false,
      lead: { id: world.member.id },
    });
    expect(
      body.statuses.map((s: { name: string; category: string }) => `${s.name}:${s.category}`),
    ).toEqual(['To do:todo', 'In progress:active', 'In review:active', 'Done:done']);
    expect(await actions(body.id)).toEqual(['project.created']);
  });

  it('can share a key across workspaces, but not inside one', async () => {
    const other = await createWorld(); // also creates MED
    expect((await other.manager.get(`${other.base}/projects/MED`)).body.id).not.toBe(
      world.projectId,
    );
    const again = await world.member.post(`${world.base}/projects`, { name: 'Again', key: 'MED' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('key_taken');
  });

  it.each(['M', '1AB', 'TOOLONGKEY1', 'A-B', 'কাজ', ''])('refuse the key "%s"', async (key) => {
    await world.member.post(`${world.base}/projects`, { name: 'X', key }).expect(400);
  });

  it('are listed only for their members and for admins', async () => {
    const own = await createWorld();
    const keys = async (who: 'admin' | 'member' | 'viewer') =>
      (await own[who].get(`${own.base}/projects`)).body.map((p: { key: string }) => p.key);
    expect(await keys('viewer')).toEqual(['MED']);
    expect(await keys('admin')).toEqual(['MED']);
    expect(await keys('member')).toEqual([]);
    const { body } = await own.viewer.get(`${own.base}/projects`);
    expect(body[0].permissions).toEqual(['project.view', 'comment.create']);
  });

  it('tell someone outside nothing: a hidden project and a missing one look the same', async () => {
    const hidden = await world.member.get(`${world.base}/projects/MED`);
    const missing = await world.member.get(`${world.base}/projects/NOPE`);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(missing.body);
  });

  it('can be renamed, archived and restored, and keep their key', async () => {
    const own = await createWorld();
    const path = `${own.base}/projects/MED`;
    const renamed = await own.manager.patch(path, { name: 'Medicine delivery', key: 'NEW' });
    expect(renamed.body).toMatchObject({ name: 'Medicine delivery', key: 'MED' });
    await own.manager.patch(path, { archived: true }).expect(200);
    expect((await own.manager.get(`${own.base}/projects`)).body).toEqual([]);
    expect((await own.manager.get(`${own.base}/projects?archived=true`)).body).toHaveLength(1);
    await own.manager.patch(path, { archived: false }).expect(200);
    await own.manager.patch(path, { archived: false }).expect(200); // no change, so no history
    expect((await actions(own.projectId)).slice(-3)).toEqual([
      'project.renamed',
      'project.archived',
      'project.restored',
    ]);
  });
});

describe('project members', () => {
  it('always include a manager', async () => {
    const own = await createWorld();
    const members = `${own.base}/projects/MED/members`;
    const self = `${members}/${own.manager.id}`;
    for (const response of [
      await own.manager.put(self, { role: 'viewer' }),
      await own.manager.delete(self),
      await own.admin.delete(self),
    ]) {
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('last_manager');
    }
    await own.manager.put(`${members}/${own.developer.id}`, { role: 'manager' }).expect(200);
    const both = await Promise.all([
      own.manager.delete(`${members}/${own.developer.id}`),
      own.developer.delete(self),
    ]);
    expect(both.filter((r) => r.status === 204)).toHaveLength(1);
    const list = (await own.admin.get(members)).body as { role: string }[];
    expect(list.filter((m) => m.role === 'manager')).toHaveLength(1);
  });

  it('lose access on the next request when removed', async () => {
    const own = await createWorld();
    await own.viewer.get(`${own.base}/projects/MED`).expect(200);
    await own.manager.delete(`${own.base}/projects/MED/members/${own.viewer.id}`).expect(204);
    await own.viewer.get(`${own.base}/projects/MED`).expect(404);
    expect((await actions(own.projectId)).at(-1)).toBe('member.removed');
  });

  it('show an admin outside the project as able to do everything', async () => {
    const { body } = await world.admin.get(`${world.base}/projects/MED`);
    expect(body.role).toBeNull();
    expect(body.permissions).toContain('project.members');
    const viewer = await world.viewer.get(`${world.base}/projects/MED`);
    expect(viewer.body.permissions).toEqual(['project.view', 'comment.create']);
  });
});

describe('history', () => {
  it('is saved with the change or not at all', async () => {
    const own = await createWorld();
    const failing = vi
      .spyOn(activityService, 'record')
      .mockRejectedValue(new Error('history failed'));
    try {
      await own.manager.patch(`${own.base}/projects/MED`, { name: 'Lost' }).expect(500);
      await own.manager.delete(`${own.base}/projects/MED/members/${own.viewer.id}`).expect(500);
    } finally {
      failing.mockRestore();
    }
    expect((await own.manager.get(`${own.base}/projects/MED`)).body.name).toBe('Medicine');
    await own.viewer.get(`${own.base}/projects/MED`).expect(200);
  });
});
