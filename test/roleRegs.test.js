// A role change on the Discord side: losing the war / scrim registration role removes that member from the matching open
// or locked tables (an unrelated role must not), while gains and the member role only repaint the posted messages.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const { setupDb, resetDb } = require('./pgdb');
const warService = require('../src/services/warService');
const regService = require('../src/services/registrationService');
const { updateConfig, clearConfigCache } = require('../src/services/guildConfigService');
const { onMemberRolesChange, pruneIneligible } = require('../src/bot/roleRegs');
const { clearMemberCache } = require('../src/bot/memberCache');
const { sid } = require('./helpers');

const G = '800000000000000002';
const START = new Date('2027-01-10T13:00:00Z');
const day = (n) => new Date(START.getTime() + n * 864e5);

// A GuildMember stand-in: only the role cache and the ids the handler reads.
const member = (id, roleIds, { partial = false, bot = false } = {}) => ({
  id,
  partial,
  user: { bot },
  guild: { id: G, client: null },
  client: null,
  roles: { cache: new Map(roleIds.map((r) => [r, { id: r }])) },
});

async function register(event, ids, status = 'join') {
  for (const id of ids) await regService.upsertRegistration({ eventId: event._id, guildId: G, discordId: id, displayName: id, status, className: 'Tố Vấn' });
}

const registeredIds = async (event) => (await regService.listRegistrations(event._id)).map((r) => r.discordId).sort();

// A guild whose member cache is complete after the fetch ensureMembers performs.
const guildWith = (people) => {
  const cache = new Map(people.map((m) => [m.id, m]));
  return { id: G, memberCount: people.length, members: { cache, fetch: async () => cache } };
};

before(setupDb);
beforeEach(async () => {
  await resetDb();
  clearConfigCache();
  clearMemberCache();
  await db.q('insert into guilds (id) values ($1)', [G]);
});

describe('role change and active registrations', () => {
  it('losing the war role drops the member from open / locked wars, absent answers too; scrim and published stay', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'], scrimRoleIds: ['r-scrim'] });
    const open = await warService.createEvent({ guildId: G, title: 'Bang chiến 1', startAt: day(1), deadlineAt: day(1) });
    const locked = await warService.createEvent({ guildId: G, title: 'Bang chiến 2', startAt: day(2), deadlineAt: day(2) });
    await warService.lockEvent(locked._id);
    const scrim = await warService.createEvent({ guildId: G, title: 'Scrim 1', startAt: day(3), deadlineAt: day(3) });
    const published = await warService.createEvent({ guildId: G, title: 'Bang chiến cũ', startAt: day(4), deadlineAt: day(4) });
    await warService.publishEvent(published._id);
    await register(open, [sid(1)]);
    await register(locked, [sid(1)], 'absent');
    await register(scrim, [sid(1)]);
    await register(published, [sid(1)]);

    await onMemberRolesChange(member(sid(1), ['r-war', 'r-scrim', 'r-member']), member(sid(1), ['r-scrim', 'r-member']));

    assert.deepEqual(await registeredIds(open), []);
    assert.deepEqual(await registeredIds(locked), []);
    assert.deepEqual(await registeredIds(scrim), [sid(1)], 'still has the scrim role');
    assert.deepEqual(await registeredIds(published), [sid(1)], 'a published war keeps its history');
  });

  it('losing the scrim role removes only scrim registrations', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'], scrimRoleIds: ['r-scrim'] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    const scrim = await warService.createEvent({ guildId: G, title: 'Scrim 1', startAt: day(2), deadlineAt: day(2) });
    await register(war, [sid(1)]);
    await register(scrim, [sid(1)]);

    await onMemberRolesChange(member(sid(1), ['r-war', 'r-scrim']), member(sid(1), ['r-war']));

    assert.deepEqual(await registeredIds(war), [sid(1)]);
    assert.deepEqual(await registeredIds(scrim), []);
  });

  it('holding any one of the eligible roles keeps the registration', async () => {
    await updateConfig(G, { warRoleIds: ['r-war-a', 'r-war-b'] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    await register(war, [sid(1)]);

    await onMemberRolesChange(member(sid(1), ['r-war-a', 'r-war-b']), member(sid(1), ['r-war-b']));

    assert.deepEqual(await registeredIds(war), [sid(1)]);
  });

  it('gaining an eligible role never removes a registration', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    await register(war, [sid(1)]);

    await onMemberRolesChange(member(sid(1), []), member(sid(1), ['r-war']));

    assert.deepEqual(await registeredIds(war), [sid(1)]);
  });

  it('an unrelated role change is ignored, even when the member registered without a restriction', async () => {
    await updateConfig(G, { warRoleIds: [] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    await register(war, [sid(1)]);

    await onMemberRolesChange(member(sid(1), ['r-other', 'r-war']), member(sid(1), ['r-other']));

    assert.deepEqual(await registeredIds(war), [sid(1)], 'no eligible roles configured: nothing to lose');
  });

  it('leaving the member role alone does not unregister (only repaints)', async () => {
    await updateConfig(G, { memberRoleId: 'r-member', warRoleIds: ['r-war'] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    await register(war, [sid(1)]);

    await onMemberRolesChange(member(sid(1), ['r-member', 'r-war']), member(sid(1), ['r-war']));

    assert.deepEqual(await registeredIds(war), [sid(1)]);
  });

  it('a partial old member or a bot is a no-op', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    await register(war, [sid(1)]);

    await onMemberRolesChange(member(sid(1), ['r-war'], { partial: true }), member(sid(1), []));
    await onMemberRolesChange(member(sid(1), ['r-war']), member(sid(1), [], { bot: true }));

    assert.deepEqual(await registeredIds(war), [sid(1)]);
  });

  it('only the person who lost the role leaves; teammates stay', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    await register(war, [sid(1), sid(2)]);

    await onMemberRolesChange(member(sid(1), ['r-war']), member(sid(1), []));

    assert.deepEqual(await registeredIds(war), [sid(2)]);
  });
});

describe('startup prune of ineligible registrations', () => {
  it('drops people who no longer hold an eligible role; still-eligible, non-members and published events stay', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'], scrimRoleIds: ['r-scrim'] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    const scrim = await warService.createEvent({ guildId: G, title: 'Scrim 1', startAt: day(2), deadlineAt: day(2) });
    const published = await warService.createEvent({ guildId: G, title: 'Bang chiến cũ', startAt: day(3), deadlineAt: day(3) });
    await warService.publishEvent(published._id);
    for (const ev of [war, scrim, published]) await register(ev, [sid(1), sid(2), sid(3)]);
    const guild = guildWith([member(sid(1), []), member(sid(2), ['r-war', 'r-scrim']), member(sid(3), ['r-other'])]);

    const out = await pruneIneligible(null, guild);

    assert.deepEqual(out.map((x) => [x.eventId, x.removed]).sort(), [[String(war._id), [sid(1), sid(3)]], [String(scrim._id), [sid(1), sid(3)]]].sort());
    assert.deepEqual(await registeredIds(war), [sid(2)]);
    assert.deepEqual(await registeredIds(scrim), [sid(2)]);
    assert.deepEqual(await registeredIds(published), [sid(1), sid(2), sid(3)], 'published history is kept');
  });

  it('does nothing when no eligible roles are configured', async () => {
    await updateConfig(G, { warRoleIds: [] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    await register(war, [sid(1)]);

    await pruneIneligible(null, guildWith([member(sid(1), [])]));

    assert.deepEqual(await registeredIds(war), [sid(1)]);
  });

  it('does nothing when the member cache is not complete', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'] });
    const war = await warService.createEvent({ guildId: G, title: 'Bang chiến', startAt: day(1), deadlineAt: day(1) });
    await register(war, [sid(1)]);
    const guild = { id: G, memberCount: 1, members: { cache: new Map(), fetch: async () => { throw new Error('gateway'); } } };

    assert.deepEqual(await pruneIneligible(null, guild), []);
    assert.deepEqual(await registeredIds(war), [sid(1)]);
  });
});
