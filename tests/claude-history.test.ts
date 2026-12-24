import { describe, expect, it } from 'vitest';
import { claudeOf } from './helpers/claude.js';
import { asOwner, createWorld } from './helpers/world.js';

describe('what changed', () => {
  it('tells changes through Claude from those in the web app', async () => {
    const one = await createWorld();
    const claude = await claudeOf(one.developer, one);
    await claude.ok('create_issues', { project: 'MED', issues: [{ title: 'Made by Claude' }] });
    await claude.ok('update_issues', { keys: ['MED-1'], changes: { status: 'In progress' } });
    await claude.ok('add_comment', { key: 'MED-1', body: 'Private words' });
    await one.manager.patch(`${one.base}/issues/MED-1`, { version: 2, title: 'By hand' });

    const answer = await claude.ok('list_activity', { via: 'claude', since: 'today' });
    expect(
      answer.changes.map((c: { by: string; action: string; old: unknown; new: unknown }) => [
        c.by,
        c.action,
        c.old,
        c.new,
      ]),
    ).toEqual([
      ['Claude for Developer', 'comment.added', null, null],
      ['Claude for Developer', 'issue.updated', 'To do', 'In progress'],
      ['Claude for Developer', 'issue.created', null, 'Made by Claude'],
    ]);
    expect(JSON.stringify(answer)).not.toContain('Private words');
    const web = await claude.ok('list_activity', { via: 'web', issue: 'MED-1' });
    expect(web.changes).toHaveLength(1);
    expect(web.changes[0]).toMatchObject({ by: 'Manager', field: 'title', new: 'By hand' });
    const byName = await claude.ok('list_activity', { actor: 'manager', limit: 1 });
    expect(byName.changes).toHaveLength(1);
    const next = await claude.ok('list_activity', { cursor: byName.next_cursor, actor: 'manager' });
    expect(next.changes.map((c: { action: string }) => c.action)).toContain('project.created');
    expect(next.changes.find((c: { person?: string }) => c.person)?.person).toMatch(/Viewer|Dev/);
  });

  it('uses the time zone of the workspace for "today"', async () => {
    const one = await createWorld();
    const claude = await claudeOf(one.developer, one);
    await claude.ok('create_issues', { project: 'MED', issues: [{ title: 'Now' }] });
    // In this zone the day has just begun or is about to, whatever the time of the test is.
    const hour = new Date().getUTCHours();
    const zone = `Etc/GMT${hour < 12 ? '+' : '-'}${hour < 12 ? hour + 1 : 23 - hour}`;
    await asOwner('update workspaces set time_zone = $1 where id = $2', [zone, one.workspaceId]);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
    expect((await claude.ok('get_workspace')).workspace).toMatchObject({ today, time_zone: zone });
    expect((await claude.ok('search_issues', { updated_since: 'today' })).total).toBe(1);
    expect((await claude.ok('search_issues', { updated_since: today })).total).toBe(1);
    expect((await claude.use('search_issues', { updated_since: '2026-02-31' })).error).toMatch(
      /not a time/,
    );
  });
});

describe('the same change', () => {
  it('leaves the same data through Claude and through the web app', async () => {
    const one = await createWorld();
    const claude = await claudeOf(one.developer, one);
    const issue = {
      title: 'Twin',
      description: '**Text**',
      type: 'story',
      priority: 'high',
      points: 5,
    } as const;
    const { statuses } = (await one.developer.get(`${one.base}/projects/MED`)).body;

    await one.developer
      .post(`${one.base}/issues`, {
        ...issue,
        project: 'MED',
        dueOn: '2027-02-01',
        assigneeId: one.manager.id,
        labels: ['b', 'a'],
      })
      .expect(201);
    await one.developer
      .patch(`${one.base}/issues/MED-1`, {
        version: 1,
        title: 'Twin two',
        statusId: statuses[3].id,
        assigneeId: null,
        labels: ['a', 'c'],
      })
      .expect(200);
    await one.developer.post(`${one.base}/issues/MED-1/comments`, { body: 'Same' }).expect(201);
    await one.developer.post(`${one.base}/issues/MED-1/archive`).expect(200);

    await claude.ok('create_issues', {
      project: 'MED',
      issues: [{ ...issue, due: '2027-02-01', assignee: 'Manager', labels: ['b', 'a'] }],
    });
    await claude.ok('update_issues', {
      keys: ['MED-2'],
      changes: {
        title: 'Twin two',
        status: 'Done',
        assignee: null,
        add_labels: ['c'],
        remove_labels: ['b'],
      },
      expected_version: 1,
    });
    await claude.ok('add_comment', { key: 'MED-2', body: 'Same' });
    await claude.ok('archive_issues', { keys: ['MED-2'], archived: true });

    const stored = async (number: number) => {
      const [row] = await asOwner(
        `select to_jsonb(i) - array['id', 'number', 'rank', 'created_at', 'updated_at', 'completed_at', 'archived_at'] as issue,
           i.completed_at is not null as completed, i.archived_at is not null as archived,
           (select jsonb_agg(l.name order by l.name) from issue_labels il join labels l on l.id = il.label_id where il.issue_id = i.id) as labels,
           (select jsonb_agg(jsonb_build_array(c.author_id, c.body)) from comments c where c.issue_id = i.id) as comments,
           (select jsonb_agg(jsonb_build_array(a.actor_id, a.action, a.field, a.old_value, a.new_value)
              order by a.created_at, a.field) from activity a where a.issue_id = i.id and a.action not like 'comment.%') as history
         from issues i where i.workspace_id = $1 and i.number = $2`,
        [one.workspaceId, number],
      );
      return row;
    };
    expect(await stored(2)).toEqual(await stored(1));
    const [through] = await asOwner(
      `select count(*) filter (where i.number = 1 and a.access_token_id is not null)::int as web,
         count(*) filter (where i.number = 2 and a.access_token_id is null)::int as claude
       from activity a join issues i on i.id = a.issue_id where a.workspace_id = $1`,
      [one.workspaceId],
    );
    expect(through).toEqual({ web: 0, claude: 0 });
  });
});
