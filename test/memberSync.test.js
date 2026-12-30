// discord_members follow the guild's Bang chiến / Bang nhánh / scrim role lists: add holders, rename them, delete rows
// that no longer hold a listed role (unless history depends on the row), and hooks on startup / role change / leave.
const { describe, it, before, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const { setupDb, resetDb } = require('./pgdb');
const cfgService = require('../src/services/guildConfigService');
const warService = require('../src/services/warService');
const regService = require('../src/services/registrationService');
const memberSync = require('../src/services/memberSync');
const { onMemberRolesChange } = require('../src/bot/roleRegs');
const { onMemberLeave } = require('../src/bot/leaverRegs');
const { clearMemberCache } = require('../src/bot/memberCache');
const { sid } = require('./helpers');

const G = '800000000000000099';
const G2 = '800000000000000098';
const START = new Date('2027-02-10T13:00:00Z');
const CONFIG = {
  strangerRoleId: 'r-stranger',
  warRoleIds: ['r-war-a', 'r-war-b'],
  branchRoleIds: ['r-branch-a', 'r-branch-b'],
  scrimRoleIds: ['r-scrim-a', 'r-scrim-b', 'r-scrim-c'],
};

const member = (n, roleIds = [], { name = `Tên ${n}`, bot = false, guildId = G } = {}) => ({
  id: sid(n),
  displayName: name,
  guild: { id: guildId, client: null },
  client: null,
  joinedAt: null,
  user: { id: sid(n), username: `user${n}`, globalName: name, bot },
  roles: { cache: new Map(roleIds.map((id) => [id, { id, name: id }])) },
});
const info = (m) => require('../src/services/rosterService').memberInfo(m);
const rows = async (guildId = G) =>
  db.q('select discord_id as "discordId", display_name as "displayName" from discord_members where guild_id = $1 order by discord_id', [guildId]);

before(setupDb);
beforeEach(async () => {
  await resetDb();
  cfgService.clearConfigCache();
  clearMemberCache();
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
  await db.q('insert into guilds (id) values ($1), ($2)', [G, G2]);
});

describe('syncInfos', () => {
  it('inserts each holder of any listed role once, even when they hold several overlapping roles', async () => {
    const infos = [
      info(member(1, ['r-war-a', 'r-war-b'])),
      info(member(2, ['r-war-a', 'r-scrim-a', 'r-scrim-b'])),
      info(member(3, ['r-branch-a', 'r-branch-b', 'r-scrim-c'])),
      info(member(4, ['r-scrim-a'], { name: 'Scrim chỉ' })),
      info(member(5, ['r-other'])),
      info(member(6, ['r-war-a'], { bot: true })),
      info(member(7, ['r-war-a', 'r-stranger'])),
      info(member(8, [])),
    ];

    const out = await memberSync.syncInfos(G, infos, CONFIG);

    assert.deepEqual(out, { added: 4, updated: 0, removed: 0, tracked: 4 });
    assert.deepEqual((await rows()).map((r) => r.discordId), [sid(1), sid(2), sid(3), sid(4)]);
  });

  it('updates a renamed holder, adds a new one and removes someone who no longer holds a listed role', async () => {
    await memberSync.syncInfos(G, [info(member(1, ['r-war-a'], { name: 'Cũ' })), info(member(2, ['r-branch-a']))], CONFIG);

    const out = await memberSync.syncInfos(
      G,
      [info(member(1, ['r-war-a'], { name: 'Mới' })), info(member(3, ['r-scrim-c'], { name: 'Ba' }))],
      CONFIG
    );

    assert.deepEqual(out, { added: 1, updated: 1, removed: 1, tracked: 2 });
    assert.deepEqual(await rows(), [
      { discordId: sid(1), displayName: 'Mới' },
      { discordId: sid(3), displayName: 'Ba' },
    ]);
  });

  it('keeps the row of someone with registration history; removes only rows without history', async () => {
    await memberSync.syncInfos(G, [info(member(1, ['r-war-a'], { name: 'Có lịch sử' })), info(member(2, ['r-war-a']))], CONFIG);
    const event = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: START, deadlineAt: START });
    await regService.upsertRegistration({ eventId: event._id, guildId: G, discordId: sid(1), displayName: 'Có lịch sử', status: 'join', className: 'Tố Vấn' });

    const out = await memberSync.syncInfos(G, [info(member(3, ['r-scrim-a'], { name: 'Mới' }))], CONFIG);

    assert.deepEqual(out, { added: 1, updated: 0, removed: 1, tracked: 1 });
    assert.deepEqual((await rows()).map((r) => r.discordId), [sid(1), sid(3)]);
    assert.equal((await regService.listRegistrations(event._id)).length, 1, 'history survives the role loss');
  });

  it('does nothing at all when no role list is configured (never deletes existing rows)', async () => {
    await memberSync.syncInfos(G, [info(member(1, ['r-war-a']))], CONFIG);
    const out = await memberSync.syncInfos(G, [], { warRoleIds: [], branchRoleIds: [], scrimRoleIds: [] });
    assert.deepEqual(out, { added: 0, updated: 0, removed: 0, tracked: 0, skipped: true });
    assert.deepEqual((await rows()).map((r) => r.discordId), [sid(1)]);
  });
});

describe('syncMember / removeMember', () => {
  it('adds or updates a tracked member and removes one who lost every listed role', async () => {
    assert.deepEqual(await memberSync.syncMember(G, member(1, ['r-war-a'], { name: 'Một' }), CONFIG), { added: true });
    assert.deepEqual(await rows(), [{ discordId: sid(1), displayName: 'Một' }]);

    await memberSync.syncMember(G, member(1, ['r-war-a', 'r-scrim-a'], { name: 'Một Mới' }), CONFIG);
    assert.deepEqual(await rows(), [{ discordId: sid(1), displayName: 'Một Mới' }]);

    assert.deepEqual(await memberSync.syncMember(G, member(1, ['r-other'], { name: 'Một Mới' }), CONFIG), { removed: true });
    assert.deepEqual(await rows(), []);
  });

  it('leaves the row alone when history references it; removes it after the history is gone', async () => {
    await memberSync.syncInfos(G, [info(member(1, ['r-war-a'], { name: 'Một' }))], CONFIG);
    const event = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: START, deadlineAt: START });
    await regService.upsertRegistration({ eventId: event._id, guildId: G, discordId: sid(1), displayName: 'Một', status: 'join', className: 'Tố Vấn' });

    assert.deepEqual(await memberSync.syncMember(G, member(1, ['r-other']), CONFIG), { removed: false });
    assert.deepEqual(await memberSync.removeMember(G, sid(1)), { removed: false });
    assert.deepEqual((await rows()).map((r) => r.discordId), [sid(1)], 'row survives while registered');

    await db.q('delete from registrations where war_id = $1', [String(event._id)]);
    assert.deepEqual(await memberSync.removeMember(G, sid(1)), { removed: true });
    assert.deepEqual(await rows(), []);
  });

  it('skips bots and does nothing when no role list is configured', async () => {
    assert.deepEqual(await memberSync.syncMember(G, member(1, ['r-war-a'], { bot: true }), CONFIG), { skipped: true });
    assert.deepEqual(await rows(), []);
    assert.deepEqual(await memberSync.syncMember(G, member(1, ['r-war-a']), { warRoleIds: [] }), { skipped: true });
    assert.deepEqual(await rows(), []);
  });
});

describe('syncGuild (startup / config change)', () => {
  const guildWith = (people, { fetch } = {}) => {
    const cache = new Map(people.map((m) => [m.id, m]));
    return {
      id: G,
      memberCount: people.length,
      members: { cache, fetch: fetch || (async () => cache) },
    };
  };

  it('needs a complete member list; returns null without members.fetch or after a failed fetch', async () => {
    await cfgService.updateConfig(G, { warRoleIds: ['r-war-a'] });
    assert.equal(await memberSync.syncGuild({ id: G }), null);
    assert.equal(await memberSync.syncGuild(guildWith([], { fetch: async () => { throw new Error('gateway'); } })), null);
    assert.deepEqual(await rows(), []);
  });

  it('syncs every tracked holder from the stored role lists', async () => {
    await cfgService.updateConfig(G, { ...CONFIG });
    const guild = guildWith([
      member(1, ['r-war-a', 'r-branch-a']),
      member(2, ['r-scrim-b'], { name: 'Hai' }),
      member(3, ['r-other']),
    ]);

    const out = await memberSync.syncGuild(guild);

    assert.deepEqual(out, { added: 2, updated: 0, removed: 0, tracked: 2 });
    assert.deepEqual((await rows()).map((r) => r.discordId), [sid(1), sid(2)]);
    clearMemberCache();
    assert.deepEqual(await memberSync.syncGuild(guild), { added: 0, updated: 0, removed: 0, tracked: 2 });
  });

  it('skips a guild with no role list configured', async () => {
    const out = await memberSync.syncGuild(guildWith([member(1, [])], { fetch: async () => { throw new Error('must not fetch'); } }));
    assert.deepEqual(out, { added: 0, updated: 0, removed: 0, tracked: 0, skipped: true });
  });
});

describe('class sync from Discord roles (Discord is the source of truth)', () => {
  const CLASSES = ['Thiết Y', 'Tố Vấn', 'Huyết Hà'];
  const CONFIG_C = { ...CONFIG, classes: CLASSES };
  const classMember = (n, trackedRoles, classRoles = [], { name = `Tên ${n}` } = {}) => {
    const m = member(n, trackedRoles, { name });
    for (const c of classRoles) m.roles.cache.set(`rc-${c}`, { id: `rc-${c}`, name: c });
    return m;
  };
  const classOf = async (guildId = G) =>
    db.q('select discord_id as "discordId", display_name as "displayName", class_name as "className" from discord_members where guild_id = $1 order by discord_id', [guildId]);

  it('a new member gets the class of their single Discord class role (name and class from Discord)', async () => {
    const out = await memberSync.syncInfos(
      G,
      [info(classMember(1, ['r-war-a'], ['Thiết Y'], { name: 'Discord Name' })), info(classMember(2, ['r-war-a'], ['Tố Vấn', 'Thiết Y'])), info(classMember(3, ['r-war-a']))],
      CONFIG_C
    );
    assert.deepEqual(out, { added: 3, updated: 0, removed: 0, tracked: 3 });
    assert.deepEqual(await classOf(), [
      { discordId: sid(1), displayName: 'Discord Name', className: 'Thiết Y' },
      { discordId: sid(2), displayName: 'Tên 2', className: null }, // two class roles: ambiguous, no class
      { discordId: sid(3), displayName: 'Tên 3', className: null },
    ]);
  });

  it('a class role change on its own (tracked war role kept) is picked up by the role change handler', async () => {
    await cfgService.updateConfig(G, { ...CONFIG_C });
    await memberSync.syncInfos(G, [info(classMember(1, ['r-war-a'], ['Thiết Y']))], CONFIG_C);
    const open = await warService.createEvent({ guildId: G, title: 'Đang mở', startAt: START, deadlineAt: START });
    await regService.upsertRegistration({ eventId: open._id, guildId: G, discordId: sid(1), displayName: 'Tên 1', status: 'join', className: 'Thiết Y' });

    await onMemberRolesChange(classMember(1, ['r-war-a'], ['Thiết Y']), classMember(1, ['r-war-a'], ['Huyết Hà']));

    const rows = await classOf();
    assert.equal(rows[0].className, 'Huyết Hà');
    const openRegs = await regService.listRegistrations(open._id);
    assert.equal(openRegs.find((r) => r.discordId === sid(1)).className, 'Huyết Hà');
  });

  it('a class role change updates the member and the active wars of the guild, but not done wars', async () => {
    await cfgService.updateConfig(G, { ...CONFIG_C });
    await memberSync.syncInfos(G, [info(classMember(1, ['r-war-a'], ['Thiết Y']))], CONFIG_C);
    const open = await warService.createEvent({ guildId: G, title: 'Đang mở', startAt: START, deadlineAt: START });
    const done = await warService.createEvent({ guildId: G, title: 'Đã xong', startAt: new Date(START.getTime() + 86400000), deadlineAt: new Date(START.getTime() + 86400000) });
    await warService.publishEvent(done._id);
    await warService.markDone(done._id);
    const reg = (e, status) => regService.upsertRegistration({ eventId: e._id, guildId: G, discordId: sid(1), displayName: 'Tên 1', status, className: 'Thiết Y' });
    await reg(open, 'join');
    await regService.upsertRegistration({ eventId: open._id, guildId: G, discordId: sid(2), displayName: 'Tên 2', status: 'join', className: 'Thiết Y' });
    await reg(done, 'join');

    // member 1 changes class role from Thiết Y to Tố Vấn
    await memberSync.syncInfos(G, [info(classMember(1, ['r-war-a'], ['Tố Vấn']))], CONFIG_C);

    const rows = await classOf();
    assert.equal(rows[0].className, 'Tố Vấn');
    const openRegs = await regService.listRegistrations(open._id);
    assert.equal(openRegs.find((r) => r.discordId === sid(1)).className, 'Tố Vấn');
    assert.equal(openRegs.find((r) => r.discordId === sid(2)).className, 'Thiết Y', 'other members keep their class');
    const doneRegs = await regService.listRegistrations(done._id);
    assert.equal(doneRegs.find((r) => r.discordId === sid(1)).className, 'Thiết Y', 'done wars keep history');
  });

  it('an absent registration keeps its snapshot when the class role changes', async () => {
    await memberSync.syncInfos(G, [info(classMember(1, ['r-war-a'], ['Thiết Y']))], CONFIG_C);
    const e = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: START, deadlineAt: START });
    await regService.upsertRegistration({ eventId: e._id, guildId: G, discordId: sid(1), displayName: 'Tên 1', status: 'absent', className: 'Thiết Y' });
    await memberSync.syncMember(G, classMember(1, ['r-war-a'], ['Tố Vấn']), CONFIG_C);
    assert.equal((await classOf())[0].className, 'Tố Vấn');
    assert.equal((await regService.getRegistration(e._id, sid(1))).className, 'Thiết Y');
  });

  it('without a class role the stored class is kept (not cleared)', async () => {
    await memberSync.syncInfos(G, [info(classMember(1, ['r-war-a'], ['Thiết Y']))], CONFIG_C);
    const out = await memberSync.syncInfos(G, [info(classMember(1, ['r-war-a'], []))], CONFIG_C);
    assert.deepEqual(out, { added: 0, updated: 0, removed: 0, tracked: 1 });
    assert.equal((await classOf())[0].className, 'Thiết Y');
  });

  it('syncMember propagates a class change to the member\'s open war registrations', async () => {
    const e = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: START, deadlineAt: START });
    await memberSync.syncMember(G, classMember(1, ['r-war-a'], ['Thiết Y']), CONFIG_C);
    await regService.upsertRegistration({ eventId: e._id, guildId: G, discordId: sid(1), displayName: 'Tên 1', status: 'reserve', className: 'Thiết Y' });

    await memberSync.syncMember(G, classMember(1, ['r-war-a'], ['Huyết Hà']), CONFIG_C);

    assert.equal((await classOf())[0].className, 'Huyết Hà');
    assert.equal((await regService.getRegistration(e._id, sid(1))).className, 'Huyết Hà');
  });
});

describe('role change and leave hooks', () => {
  it('a role change adds a tracked member and removes one who lost every listed role', async () => {
    await cfgService.updateConfig(G, { warRoleIds: ['r-war-a'] });

    await onMemberRolesChange(member(1, ['r-other'], { name: 'Một' }), member(1, ['r-war-a'], { name: 'Một' }));
    assert.deepEqual(await rows(), [{ discordId: sid(1), displayName: 'Một' }]);

    await onMemberRolesChange(member(1, ['r-war-a'], { name: 'Một' }), member(1, ['r-other'], { name: 'Một' }));
    assert.deepEqual(await rows(), []);
  });

  it('a member who leaves loses their row unless they have history', async () => {
    await memberSync.syncInfos(G, [info(member(1, ['r-war-a'])), info(member(2, ['r-war-a']))], CONFIG);
    const event = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: START, deadlineAt: START });
    await regService.upsertRegistration({ eventId: event._id, guildId: G, discordId: sid(1), displayName: 'Tên 1', status: 'join', className: 'Tố Vấn' });
    await warService.publishEvent(event._id); // published history stays when someone leaves

    await onMemberLeave(member(1, [], { name: 'Tên 1' }));
    await onMemberLeave(member(2, [], { name: 'Tên 2' }));

    assert.deepEqual((await rows()).map((r) => r.discordId), [sid(1)]);
  });
});
