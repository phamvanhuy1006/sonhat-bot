// Multi-role membership lists: overlapping roles count once in the tracked / unregistered lists, and the dashboard
// picker exposes the three lists. Pure helpers + roster grouping; the admin handler lives in roleListAdmin.test.js.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const warService = require('../src/services/warService');
const roster = require('../src/services/rosterService');
const { buildRolesView } = require('../src/bot/ui/panel');
const { sid } = require('./helpers');

const CONFIG = {
  classes: ['Tố Vấn', 'Thiết Y'],
  strangerRoleId: 'r-stranger',
  warRoleIds: ['r-war-a', 'r-war-b'],
  branchRoleIds: ['r-branch-a', 'r-branch-b'],
  scrimRoleIds: ['r-scrim-a', 'r-scrim-b', 'r-scrim-c'],
};
const scrim = { kind: 'scrim', side: 'main', title: 'Scrim T5 20:30' };
const mainWar = { kind: 'war', side: 'main', title: 'Bang chiến T7 20:00' };
const branchWar = { kind: 'war', side: 'branch', title: 'Bang nhánh T7 20:00' };
const info = (n, roleIds, { bot = false, name = `Người ${n}` } = {}) => ({
  id: sid(n),
  name,
  username: `user${n}`,
  bot,
  roleIds,
  roleNames: roleIds,
  joinedAt: null,
});

describe('role-list helpers', () => {
  it('falls back to legacy single roles when the new lists are empty; scrim has no legacy fallback', () => {
    assert.deepEqual(warService.warRoleIdsOf({ warRoleIds: [], memberRoleId: 'r-old' }), ['r-old']);
    assert.deepEqual(warService.warRoleIdsOf({ warRoleIds: ['r-a', 'r-b'], memberRoleId: 'r-old' }), ['r-a', 'r-b']);
    assert.deepEqual(warService.warRoleIdsOf({}), []);
    assert.deepEqual(warService.branchRoleIdsOf({ branchRoleIds: [], gateBranchRoleId: 'r-old-branch' }), ['r-old-branch']);
    assert.deepEqual(warService.branchRoleIdsOf({ branchRoleIds: ['r-n1'], gateBranchRoleId: 'r-old-branch' }), ['r-n1']);
    assert.deepEqual(warService.scrimRoleIdsOf({ gateBranchRoleId: 'r-old-branch', memberRoleId: 'r-old' }), []);
  });

  it('tracks the union of all three lists once; guild roles are Bang chiến + Bang nhánh only', () => {
    const cfg = { ...CONFIG, warRoleIds: [...CONFIG.warRoleIds, 'r-war-a'] };
    assert.deepEqual(warService.trackedRoleIdsOf(cfg), [
      'r-war-a', 'r-war-b', 'r-branch-a', 'r-branch-b', 'r-scrim-a', 'r-scrim-b', 'r-scrim-c',
    ]);
    assert.deepEqual(warService.guildRoleIdsOf(CONFIG), ['r-war-a', 'r-war-b', 'r-branch-a', 'r-branch-b']);
  });

  it('eligibility: any role in the matching list; branch war uses the branch list; overlap is still eligible', () => {
    assert.equal(warService.memberEligible(CONFIG, ['r-scrim-a'], scrim), true);
    assert.equal(warService.memberEligible(CONFIG, ['r-scrim-a', 'r-scrim-b', 'r-scrim-c'], scrim), true);
    assert.equal(warService.memberEligible(CONFIG, ['r-war-a'], scrim), false);
    assert.equal(warService.memberEligible(CONFIG, ['r-branch-b'], branchWar), true);
    assert.equal(warService.memberEligible(CONFIG, ['r-branch-a', 'r-war-a'], branchWar), true);
    assert.equal(warService.memberEligible(CONFIG, ['r-war-b'], mainWar), true);
    assert.equal(warService.memberEligible(CONFIG, ['r-war-a', 'r-branch-a'], mainWar), false, 'branch holders are excluded from the main war');
  });
});

describe('tracked / unregistered lists across roles', () => {
  it('includes everyone holding any of the three scrim roles, counting overlapping holders once', () => {
    const infos = [
      info(1, ['r-scrim-a'], { name: 'Chỉ A' }),
      info(2, ['r-scrim-a', 'r-scrim-b'], { name: 'A và B' }),
      info(3, ['r-scrim-a', 'r-scrim-b', 'r-scrim-c'], { name: 'Cả ba' }),
      info(4, ['r-scrim-c'], { name: 'Chỉ C' }),
      info(5, ['r-war-a'], { name: 'Không scrim' }),
      info(6, ['r-scrim-b'], { bot: true, name: 'Bot' }),
      info(7, ['r-war-a', 'r-stranger'], { name: 'Người lạ' }),
    ];

    const all = roster.tracked(infos, CONFIG, scrim);
    assert.deepEqual(all.map((m) => m.id), [sid(1), sid(2), sid(3), sid(4)]);

    const unreg = roster.groupUnregistered(infos, new Set([sid(3)]), CONFIG, scrim);
    assert.deepEqual(unreg.groups.flatMap((g) => g.ids).sort(), [sid(1), sid(2), sid(4)].sort(), 'registered member is subtracted, others stay once');
    assert.equal(unreg.total, 3);

    const opened = roster.groupUnregistered(infos, new Set(), CONFIG, scrim);
    assert.equal(opened.total, 4);
    assert.equal(opened.groups.flatMap((g) => g.ids).length, 4, 'no duplicate rows for overlapping roles');
  });

  it('without an event, tracked covers the union of Bang chiến / Bang nhánh / scrim and still counts once', () => {
    const infos = [
      info(1, ['r-war-a', 'r-branch-a', 'r-scrim-a']),
      info(2, ['r-scrim-b']),
      info(3, ['r-branch-b', 'r-war-b']),
      info(4, ['r-other']),
    ];
    assert.deepEqual(roster.tracked(infos, CONFIG).map((m) => m.id), [sid(1), sid(2), sid(3)]);
    assert.equal(roster.tracked(infos, { ...CONFIG, warRoleIds: [], branchRoleIds: [], scrimRoleIds: [] }).length, 4, 'no lists configured = everybody');
  });
});

describe('buildRolesView', () => {
  it('renders the three role selects + sync button with the saved lists selected', () => {
    const view = buildRolesView(CONFIG, { note: 'Đã lưu', memberCount: 4 });
    assert.match(view.content, /\*\*🎭 Role thành viên\*\*/);
    assert.match(view.content, /\*\*4\*\* người/);
    assert.match(view.content, /<@&r-war-a> <@&r-war-b>/);
    assert.match(view.content, /<@&r-branch-a> <@&r-branch-b>/);
    assert.match(view.content, /<@&r-scrim-a> <@&r-scrim-b> <@&r-scrim-c>/);
    assert.match(view.content, /Đã lưu/);
    assert.deepEqual(view.components.map((row) => row.toJSON().components[0].custom_id), [
      'adm:rolelist:war', 'adm:rolelist:branch', 'adm:rolelist:scrim', 'adm:rolesync',
    ]);
    const select = (i) => view.components[i].toJSON().components[0];
    assert.deepEqual(select(0).default_values.map((v) => v.id), CONFIG.warRoleIds);
    assert.deepEqual(select(1).default_values.map((v) => v.id), CONFIG.branchRoleIds);
    assert.deepEqual(select(2).default_values.map((v) => v.id), CONFIG.scrimRoleIds);
    assert.equal(select(0).min_values, 0);
    assert.equal(select(0).max_values, 10);
  });

  it('shows legacy single roles as selected and marks unset lists', () => {
    const view = buildRolesView({ memberRoleId: 'r-old', gateBranchRoleId: 'r-old-branch' });
    assert.match(view.content, /✅ ⚔️ Bang chiến: <@&r-old>/);
    assert.match(view.content, /✅ 🌿 Bang nhánh: <@&r-old-branch>/);
    assert.match(view.content, /⚪ 🟣 Scrim: _chưa chọn_/);
    assert.equal(view.components[0].toJSON().components[0].default_values[0].id, 'r-old');
    assert.equal(view.components[1].toJSON().components[0].default_values[0].id, 'r-old-branch');
    assert.equal(view.components[2].toJSON().components[0].default_values, undefined);
  });
});
