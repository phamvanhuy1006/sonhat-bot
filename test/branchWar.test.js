// The branch war: a second weekly event for the branch guild (side = branch), its own channel, its own eligibility,
// while scrims stay shared between both guilds.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const db = require('../src/db');
const { setupDb, resetDb } = require('./pgdb');
const warService = require('../src/services/warService');
const guildConfigService = require('../src/services/guildConfigService');
const { updateConfig, clearConfigCache } = require('../src/services/guildConfigService');
const regService = require('../src/services/registrationService');
const { onMemberRolesChange, pruneIneligible } = require('../src/bot/roleRegs');
const { clearMemberCache } = require('../src/bot/memberCache');
const { sendOpenPing } = require('../src/bot/openPing');
const { buildPanel } = require('../src/bot/ui/panel');
const { buildUnregView } = require('../src/bot/ui/unreg');
const { buildCreateModal } = require('../src/bot/ui/settingsModal');
const { vn, sid, oid } = require('./helpers');

const G = '800000000000000077';
const MAIN = { warRoleIds: ['r-war'], scrimRoleIds: ['r-scrim'], gateBranchRoleId: 'r-branch', memberRoleId: 'r-member', announceChannelId: 'c-chan', scrimChannelId: 'c-scrim', branchWarChannelId: 'c-branch' };
const mainWar = { kind: 'war', side: 'main', title: 'Bang chiến T7 20:00 (12/12)' };
const branchWar = { kind: 'war', side: 'branch', title: 'Bang nhánh T7 20:00 (12/12)' };
const scrim = { kind: 'scrim', side: 'main', title: 'Scrim T5 20:30 (10/12)' };

describe('branch war pure helpers', () => {
  it('side / kind / labels and channel', () => {
    assert.equal(warService.sideOf(branchWar), 'branch');
    assert.equal(warService.sideOf(mainWar), 'main');
    assert.equal(warService.sideOf(scrim), 'main');
    assert.equal(warService.sideOf({ title: 'Bang nhánh T7 (12/12)' }), 'branch', 'old rows fall back to the title');
    assert.equal(warService.cardKindOf(branchWar), 'war-branch');
    assert.equal(warService.cardKindOf(mainWar), 'war');
    assert.equal(warService.cardKindOf(scrim), 'scrim');
    assert.equal(warService.eventLabel(branchWar), 'Bang nhánh');
    assert.equal(warService.eventLabel(mainWar), 'Bang chiến');
    assert.equal(warService.eventLabel(scrim), 'Scrim');
    assert.equal(warService.announceChannelOf(MAIN, branchWar), 'c-branch');
    assert.equal(warService.announceChannelOf(MAIN, 'war-branch'), 'c-branch');
    assert.equal(warService.announceChannelOf(MAIN, mainWar), 'c-chan');
    assert.equal(warService.announceChannelOf({ ...MAIN, branchWarChannelId: null }, branchWar), 'c-chan', 'no branch channel: falls back');
    assert.equal(warService.buildTitle(vn(2026, 12, 12, 20, 0), { warDay: 6, warTime: '20:00' }, 'branch'), 'Bang nhánh T7 20:00 (12/12)');
    assert.equal(warService.buildTitle(vn(2026, 12, 12, 20, 0), { warDay: 6, warTime: '20:00' }), 'Bang chiến T7 20:00 (12/12)');
  });

  it('branch mode / branch war switches', () => {
    assert.equal(warService.isBranchMode(MAIN), true);
    assert.equal(warService.isBranchMode({ gateBranchRoleId: null }), false);
    assert.equal(warService.branchWarEnabled(MAIN), true);
    assert.equal(warService.branchWarEnabled({ ...MAIN, branchWarChannelId: null }), false);
    assert.equal(warService.branchWarEnabled({ ...MAIN, gateBranchRoleId: null }), false);
  });

  it('eligibility roles per kind', () => {
    assert.deepEqual(warService.eligibleRoleIdsOf(MAIN, 'war'), ['r-war']);
    assert.deepEqual(warService.eligibleRoleIdsOf(MAIN, mainWar), ['r-war']);
    assert.deepEqual(warService.eligibleRoleIdsOf(MAIN, branchWar), ['r-branch']);
    assert.deepEqual(warService.eligibleRoleIdsOf(MAIN, 'scrim'), ['r-scrim'], 'scrims use the scrim list only');
    assert.deepEqual(warService.eligibleRoleIdsOf({ ...MAIN, scrimRoleIds: [] }, 'scrim'), [], 'open scrim stays open to all');
    assert.deepEqual(warService.eligibleRoleIdsOf({ ...MAIN, gateBranchRoleId: null, scrimRoleIds: ['r-scrim'] }, 'scrim'), ['r-scrim']);
    assert.deepEqual(warService.displayRoleIdsOf(MAIN, branchWar), ['r-branch']);
    assert.deepEqual(warService.displayRoleIdsOf(MAIN, mainWar), ['r-war']);
    assert.deepEqual(warService.displayRoleIdsOf({ ...MAIN, warRoleIds: [], memberRoleId: 'r-member' }, mainWar), ['r-member'], 'branch mode, no war roles: shows the member role');
  });

  it('memberEligible: branch war = branch role only; main war excludes branch role; scrim uses its own list', () => {
    const roles = (...x) => x;
    assert.equal(warService.memberEligible(MAIN, roles('r-branch'), branchWar), true);
    assert.equal(warService.memberEligible(MAIN, roles('r-branch', 'r-member'), branchWar), true);
    assert.equal(warService.memberEligible(MAIN, roles('r-war', 'r-member'), branchWar), false);
    assert.equal(warService.memberEligible({ ...MAIN, gateBranchRoleId: null }, roles('r-war'), branchWar), false, 'no branch role configured: nobody');
    assert.equal(warService.memberEligible(MAIN, roles('r-war', 'r-member'), mainWar), true);
    assert.equal(warService.memberEligible(MAIN, roles('r-war', 'r-member', 'r-branch'), mainWar), false, 'branch members cannot register the main war');
    assert.equal(warService.memberEligible(MAIN, roles('r-war'), mainWar), true, 'any role in the Bang chiến list is enough');
    assert.equal(warService.memberEligible({ ...MAIN, gateBranchRoleId: null }, roles('r-war'), mainWar), true, 'branch mode off keeps old rules');
    assert.equal(warService.memberEligible(MAIN, roles('r-scrim'), scrim), true);
    assert.equal(warService.memberEligible(MAIN, roles('r-branch'), scrim), false, 'the branch role is not in the scrim list');
    assert.equal(warService.memberEligible(MAIN, roles('r-scrim', 'r-branch'), scrim), true, 'overlapping roles count once');
    assert.equal(warService.memberEligible(MAIN, roles('r-other'), scrim), false);
    assert.equal(warService.memberEligible({ ...MAIN, scrimRoleIds: [] }, roles('r-other'), scrim), true, 'open scrim: everyone');
    assert.equal(warService.memberEligible(MAIN, new Set(['r-branch']), branchWar), true, 'Set roles');
  });

  it('tracksEvent: branch war is tracked by its branch role/member role', () => {
    assert.equal(warService.tracksEvent(MAIN, branchWar), true);
    assert.equal(warService.tracksEvent({ ...MAIN, memberRoleId: null }, branchWar), true);
    assert.equal(warService.tracksEvent({ gateBranchRoleId: 'r-branch', branchWarChannelId: 'c-b', warRoleIds: [], scrimRoleIds: [] }, branchWar), true);
    assert.equal(warService.tracksEvent({ gateBranchRoleId: 'r-branch', warRoleIds: [], scrimRoleIds: [] }, mainWar), true);
    assert.equal(warService.tracksEvent({ warRoleIds: [], memberRoleId: null }, mainWar), false);
  });

  it('modal / panel / unreg ids', () => {
    assert.equal(buildCreateModal({ branch: true }).toJSON().custom_id, 'adm:branch');
    assert.equal(buildCreateModal({ branch: true }).toJSON().title, 'Tạo bang nhánh');
    assert.equal(buildCreateModal({}).toJSON().custom_id, 'adm:createModal');

    const panel = buildPanel({ config: MAIN });
    const raw = JSON.parse(JSON.stringify(panel));
    const j = JSON.stringify(raw);
    assert.ok(j.includes('🌿 Chưa có bang nhánh tuần này'));
    const ids = [];
    const walk = (o) => {
      if (Array.isArray(o)) return o.forEach(walk);
      if (o && typeof o === 'object') {
        if (o.custom_id) ids.push(o.custom_id);
        Object.values(o).forEach(walk);
      }
    };
    walk(raw);
    assert.ok(ids.includes('adm:branchModal'));
    assert.ok(ids.includes('adm:lock:none-war-branch'));
    assert.ok(ids.includes('tm:pub:none-war-branch'));
    assert.ok(ids.includes('adm:unreg:none-war-branch'));
    assert.ok(ids.includes('adm:regexp:none-war-branch'));

    const withEvent = buildPanel({
      cards: [
        { kind: 'war-branch', event: { _id: oid(9), title: 'Bang nhánh T7', status: 'open', deadlineAt: new Date('2027-01-10T13:00:00Z') }, stats: { join: 3, absent: 1, capacity: 20, unregistered: 5, missing: [] } },
      ],
      config: MAIN,
    });
    const j2 = JSON.stringify(withEvent);
    assert.ok(j2.includes(oid(9)));
    assert.ok(j2.includes('🌿 **Bang nhánh T7**'));
  });

  it('a scoped unreg view carries the event id; the unscoped one keeps old ids', () => {
    const event = { _id: oid(7), title: 'Bang nhánh T7', status: 'open', deadlineAt: new Date('2027-01-10T13:00:00Z') };
    const grouped = { total: 0, groups: [], trackedCount: 0, complete: true };
    const branchView = JSON.stringify(buildUnregView(event, grouped, { styles: {}, scopeId: event._id }));
    assert.ok(branchView.includes(`adm:unreg:r:${oid(7)}`));
    const mainView = JSON.stringify(buildUnregView({ ...event, side: 'main' }, grouped, { styles: {} }));
    assert.ok(mainView.includes('adm:unreg:r'));
    assert.ok(!mainView.includes(`adm:unreg:r:${oid(7)}`));
  });
});

describe('branch war in the database', () => {
  before(setupDb);
  beforeEach(async () => {
    await resetDb();
    clearConfigCache();
    clearMemberCache();
    await db.q('insert into guilds (id) values ($1)', [G]);
  });

  it('main and branch wars share the same start time; stored kind/side are distinct', async () => {
    const start = vn(2026, 12, 12, 20, 0);
    const deadline = vn(2026, 12, 12, 18, 0);
    const main = await warService.createEvent({ guildId: G, title: 'Bang chiến T7 (12/12)', startAt: start, deadlineAt: deadline });
    const branch = await warService.createEvent({ guildId: G, title: 'Bang nhánh T7 (12/12)', startAt: start, deadlineAt: deadline, side: 'branch' });
    assert.equal(main.kind, 'war');
    assert.equal(main.side, 'main');
    assert.equal(branch.kind, 'war');
    assert.equal(branch.side, 'branch');

    const foundMain = await warService.findEventByStart(G, start);
    const foundBranch = await warService.findEventByStart(G, start, warService.DUPLICATE_WINDOW, { kind: 'war', side: 'branch' });
    assert.equal(foundMain._id, main._id);
    assert.equal(foundBranch._id, branch._id);

    const active = await warService.listActiveEvents(G);
    assert.deepEqual(active.map((e) => e._id).sort(), [main._id, branch._id].sort());
    const current = await warService.getCurrentEvent(G);
    assert.equal(current._id, main._id, 'the main war stays the default current event');

    // A second branch war at the same start collides with the new unique index.
    await assert.rejects(() => warService.createEvent({ guildId: G, title: 'Bang nhánh 2', startAt: start, deadlineAt: deadline, side: 'branch' }), (err) => db.isUniqueViolation(err));
  });

  it('old title-only rows are recognised as scrim / branch; main-only listings ignore branch wars', async () => {
    const start = vn(2026, 12, 10, 20, 30);
    const scrim = await warService.createEvent({ guildId: G, title: 'Scrim T5 20:30 (10/12)', startAt: start, deadlineAt: vn(2026, 12, 10, 12, 0) });
    const branch = await warService.createEvent({ guildId: G, title: 'Bang nhánh T7 20:00 (12/12)', startAt: vn(2026, 12, 12, 20, 0), deadlineAt: vn(2026, 12, 12, 18, 0) });
    assert.equal(scrim.kind, 'scrim');
    assert.equal(scrim.side, 'main');
    assert.equal(branch.kind, 'war');
    assert.equal(branch.side, 'branch');

    const since = vn(2026, 12, 1, 0, 0);
    const listed = await warService.listSince(G, since);
    assert.deepEqual(listed.map((e) => e._id), [scrim._id], 'branch wars are not listed alongside main events');
    assert.equal((await warService.getLatestEvent(G))._id, scrim._id, 'latest main-side event ignores the newer branch war');
  });

  it('branch channel + branch role setup are persisted as config', async () => {
    await updateConfig(G, { gateBranchRoleId: 'r-branch', branchWarChannelId: 'c-branch', warRoleIds: ['r-war'], scrimRoleIds: ['r-scrim'], memberRoleId: 'r-member' });
    const cfg = (await guildConfigService.getConfig(G));
    assert.equal(cfg.branchWarChannelId, 'c-branch');
    assert.equal(cfg.gateBranchRoleId, 'r-branch');
    assert.equal(warService.branchWarEnabled(cfg), true);
  });
});

describe('branch war results and role checks with the DB', () => {
  before(setupDb);
  beforeEach(async () => {
    await resetDb();
    clearConfigCache();
    clearMemberCache();
    await db.q('insert into guilds (id) values ($1)', [G]);
  });

  it('losing the branch role drops only branch war registrations; losing the main role drops main war', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'], scrimRoleIds: ['r-scrim'], gateBranchRoleId: 'r-branch', memberRoleId: 'r-member' });
    const open = await warService.createEvent({ guildId: G, title: 'Bang chiến T7', startAt: new Date('2027-01-10T13:00:00Z'), deadlineAt: new Date('2027-01-10T13:00:00Z') });
    const branch = await warService.createEvent({ guildId: G, title: 'Bang nhánh T7', startAt: new Date('2027-01-10T13:00:00Z'), deadlineAt: new Date('2027-01-10T13:00:00Z'), side: 'branch' });
    const scrim = await warService.createEvent({ guildId: G, title: 'Scrim T5', startAt: new Date('2027-01-11T13:00:00Z'), deadlineAt: new Date('2027-01-11T13:00:00Z') });
    const member = (id, roleIds) => ({ id, user: { bot: false }, guild: { id: G, client: null }, client: null, roles: { cache: new Map(roleIds.map((r) => [r, { id: r }])) } });
    for (const [event, id] of [[open, sid(1)], [branch, sid(2)], [scrim, sid(2)]]) {
      await regService.upsertRegistration({ eventId: event._id, guildId: G, discordId: id, displayName: id, status: 'join', className: 'Tố Vấn' });
    }
    await onMemberRolesChange(member(sid(2), ['r-branch', 'r-member', 'r-scrim']), member(sid(2), ['r-member', 'r-scrim']));
    assert.deepEqual((await regService.listRegistrations(branch._id)).map((r) => r.discordId), [], 'branch role lost -> dropped from branch war');
    assert.deepEqual((await regService.listRegistrations(scrim._id)).map((r) => r.discordId), [sid(2)], 'still in scrim');

    await onMemberRolesChange(member(sid(1), ['r-war', 'r-member']), member(sid(1), ['r-member']));
    assert.deepEqual((await regService.listRegistrations(open._id)).map((r) => r.discordId), [], 'war role lost -> dropped from main war');
  });

  it('startup prune drops branch members from the main war and non-branch members from the branch war', async () => {
    await updateConfig(G, { warRoleIds: ['r-war'], scrimRoleIds: ['r-scrim'], gateBranchRoleId: 'r-branch', memberRoleId: 'r-member' });
    const main = await warService.createEvent({ guildId: G, title: 'Bang chiến T7', startAt: new Date('2027-01-10T13:00:00Z'), deadlineAt: new Date('2027-01-10T13:00:00Z') });
    const branch = await warService.createEvent({ guildId: G, title: 'Bang nhánh T7', startAt: new Date('2027-01-10T13:00:00Z'), deadlineAt: new Date('2027-01-10T13:00:00Z'), side: 'branch' });
    const member = (id, roleIds) => ({ id, user: { bot: false }, roles: { cache: new Map(roleIds.map((r) => [r, { id: r }])) } });
    const people = [member(sid(1), ['r-war', 'r-member']), member(sid(2), ['r-branch'])];
    await regService.upsertRegistration({ eventId: main._id, guildId: G, discordId: sid(1), displayName: sid(1), status: 'join', className: 'Tố Vấn' });
    await regService.upsertRegistration({ eventId: main._id, guildId: G, discordId: sid(2), displayName: sid(2), status: 'join', className: 'Tố Vấn' });
    await regService.upsertRegistration({ eventId: branch._id, guildId: G, discordId: sid(1), displayName: sid(1), status: 'join', className: 'Tố Vấn' });
    await regService.upsertRegistration({ eventId: branch._id, guildId: G, discordId: sid(2), displayName: sid(2), status: 'join', className: 'Tố Vấn' });
    const cache = new Collection(people.map((p) => [p.id, p]));
    const guild = { id: G, memberCount: people.length, members: { cache, fetch: async () => cache } };
    const removed = await pruneIneligible({ channels: {} }, guild);
    assert.equal(removed.length, 2);
    assert.deepEqual((await regService.listRegistrations(main._id)).map((r) => r.discordId), [sid(1)]);
    assert.deepEqual((await regService.listRegistrations(branch._id)).map((r) => r.discordId), [sid(2)]);
  });
});

describe('branch war open ping and per-user split', () => {
  before(setupDb);
  beforeEach(async () => {
    await resetDb();
    clearConfigCache();
    clearMemberCache();
    await db.q('insert into guilds (id) values ($1)', [G]);
  });

  function guildClient(people, sent) {
    const cache = new Collection(people.map((m) => [m.id, m]));
    const guild = { id: G, memberCount: people.length, members: { cache, fetch: async () => cache } };
    return {
      guilds: { fetch: async () => guild },
      channels: { fetch: async (id) => ({ id, send: async (p) => sent.push({ channelId: id, ...p }) }) },
    };
  }
  const member = (id, roleIds, bot = false) => ({ id, user: { bot }, roles: { cache: new Map(roleIds.map((r) => [r, { id: r }])) } });

  it('main war pings each main-guild member individually, excluding branch-role holders', async () => {
    const config = { ...MAIN, guildId: G, schedule: { openPing: true }, warRoleIds: ['r-war'], memberRoleId: 'r-member', gateBranchRoleId: 'r-branch' };
    const event = await warService.createEvent({ guildId: G, title: 'Bang chiến T7', startAt: vn(2026, 12, 12, 20, 0), deadlineAt: vn(2026, 12, 12, 18, 0) });
    await warService.setMessage(event._id, 'c-chan', 'm1');
    const people = [
      member(sid(1), ['r-war', 'r-member']),
      member(sid(2), ['r-branch', 'r-member']),
      member(sid(3), ['r-war']),
      member(sid(4), ['r-war', 'r-member'], true),
    ];
    const sent = [];
    const full = await warService.getEvent(event._id);
    assert.equal(await sendOpenPing(guildClient(people, sent), config, full), true);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].allowedMentions, { users: [sid(1), sid(3)] });
    assert.ok(sent[0].content.includes(`<@${sid(1)}>`));
    assert.ok(!sent[0].content.includes(`<@&`), 'individual tags, not a role mention');
    assert.ok(!sent[0].content.includes(`<@${sid(2)}>`), 'branch role member excluded');
    assert.ok(sent[0].content.includes(`<@${sid(3)}>`), 'any Bang chiến list role is enough');
    assert.ok(!sent[0].content.includes(`<@${sid(4)}>`), 'bot excluded');
    assert.equal(sent[0].channelId, 'c-chan');
  });

  it('buildUserOpenPing splits into multiple payloads under the content limit', () => {
    const { buildUserOpenPing } = require('../src/bot/openPing');
    const ids = Array.from({ length: 160 }, (_, i) => sid(i));
    const payloads = buildUserOpenPing({ title: 'Bang chiến T7', deadlineAt: vn(2026, 12, 12, 18, 0), guildId: G, channelId: 'c', messageId: 'm' }, ids);
    assert.ok(payloads.length >= 2);
    const mentioned = payloads.flatMap((p) => p.allowedMentions.users);
    assert.deepEqual(mentioned, ids);
    for (const p of payloads) {
      assert.ok(p.content.length <= 2000);
      assert.ok(p.content.includes(`https://discord.com/channels/${G}/c/m`));
      assert.ok(p.content.includes('(tiếp)') === (p !== payloads[0]));
    }
  });

  it('branch war pings the branch role in the branch channel (no per-user selection)', async () => {
    const config = { ...MAIN, guildId: G, schedule: { openPing: true }, warRoleIds: ['r-war'], memberRoleId: 'r-member', gateBranchRoleId: 'r-branch', branchWarChannelId: 'c-branch' };
    const event = await warService.createEvent({ guildId: G, title: 'Bang nhánh T7', startAt: vn(2026, 12, 12, 20, 0), deadlineAt: vn(2026, 12, 12, 18, 0), side: 'branch' });
    await warService.setMessage(event._id, 'c-branch', 'mb');
    const people = [member(sid(1), ['r-branch']), member(sid(2), ['r-war', 'r-member'])];
    const sent = [];
    const full = await warService.getEvent(event._id);
    assert.equal(await sendOpenPing(guildClient(people, sent), config, full), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].channelId, 'c-branch');
    assert.deepEqual(sent[0].allowedMentions, { roles: ['r-branch'] });
    assert.ok(sent[0].content.includes('<@&r-branch>'));
  });

  it('scrim open ping tags the scrim roles once', async () => {
    const config = { ...MAIN, guildId: G, schedule: { openPing: true }, scrimRoleIds: ['r-scrim'], gateBranchRoleId: 'r-branch', memberRoleId: 'r-member' };
    const event = await warService.createEvent({ guildId: G, title: 'Scrim T5', startAt: vn(2026, 12, 10, 20, 30), deadlineAt: vn(2026, 12, 10, 12, 0) });
    await warService.setMessage(event._id, 'c-scrim', 'ms');
    const sent = [];
    const full = await warService.getEvent(event._id);
    assert.equal(await sendOpenPing(guildClient([], sent), config, full), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].channelId, 'c-scrim');
    assert.deepEqual(sent[0].allowedMentions, { roles: ['r-scrim'] });
  });
});
