// Scheduler for the branch war: same schedule/cycle as the main war, its own event/channel/reminders.
// DB / Discord stubbed, like scrim.test.js. Stubs go on the module objects BEFORE scheduler loads.
const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const warService = require('../src/services/warService');
const guildConfigService = require('../src/services/guildConfigService');
const refresher = require('../src/bot/refresher');
const departNotice = require('../src/bot/departNotice');
const offNotice = require('../src/bot/offNotice');
const eventService = require('../src/services/eventService');
const registrationService = require('../src/services/registrationService');
const { vn, oid, sid } = require('./helpers');

const GUILD = '800000000000000088';
const CONFIGS = [];
let CONFIG = null;

refresher.retryPendingSaves = async () => {};
refresher.hasPendingSave = () => false;
refresher.postWarMessage = async (client, config, event) => ({ ...event, saved: true, channelId: warService.announceChannelOf(config, event), messageId: `m-${event._id}` });
refresher.schedulePanelRefresh = () => {};
refresher.scheduleRefresh = () => {};
guildConfigService.listScheduledConfigs = async () => CONFIGS;
guildConfigService.getConfig = async () => CONFIG;
departNotice.noticeDue = async () => {};
offNotice.noticeDue = async () => {};
for (const name of ['findDueLocks', 'lockEvent', 'findDueReminders', 'claimRemind', 'findFinished', 'markDone', 'findDueMinNotices', 'claimMinNotice', 'countsOf']) {
  eventService[name] = async () => (name.startsWith('find') ? [] : null);
}
registrationService.listRegistrations = async () => [];
const scheduler = require('../src/jobs/scheduler');

const WAR_STUBS = {
  listActiveEvents: async () => [],
  createEvent: async () => null,
  findEventByStart: async () => null,
  findFinished: async () => [],
  markDone: async () => null,
  findDueLocks: async () => [],
  lockEvent: async () => null,
  findDueReminders: async () => [],
  claimReminder: async () => false,
};
const original = Object.fromEntries(Object.keys(WAR_STUBS).map((k) => [k, warService[k]]));
after(() => Object.assign(warService, original));

const SCHEDULE = { enabled: true, warDay: 6, warTime: '20:00', openDay: 1, openTime: '09:00', lockBeforeHours: 2, remindBeforeHours: 3, scrim: { enabled: false }, openPing: false };
const SAT_2000 = vn(2026, 12, 12, 20, 0);
const SAT_1800 = vn(2026, 12, 12, 18, 0);
const TUE_1000 = vn(2026, 12, 8, 10, 0);

const makeConfig = (over = {}) => ({
  ...guildConfigService.defaultConfig(GUILD),
  announceChannelId: 'c-chan',
  scrimChannelId: 'c-scrim',
  branchWarChannelId: 'c-branch',
  gateBranchRoleId: 'r-branch',
  warRoleIds: ['r-war'],
  scrimRoleIds: ['r-scrim'],
  memberRoleId: 'r-member',
  schedule: { ...guildConfigService.defaultConfig(GUILD).schedule, ...SCHEDULE },
  ...over,
});

let created;
let active;

beforeEach(() => {
  created = [];
  active = [];
  CONFIG = makeConfig();
  CONFIGS.length = 0;
  CONFIGS.push(CONFIG);
  warService.listActiveEvents = async () => active;
  warService.createEvent = async (data) => {
    created.push(data);
    const event = { _id: oid(created.length + 1), status: 'open', startAt: data.startAt, ...data };
    active.push(event);
    return event;
  };
  warService.findEventByStart = async () => null;
  warService.findFinished = async () => [];
  warService.findDueLocks = async () => [];
  warService.findDueReminders = async () => [];
});

describe('scheduler auto-creates the branch war alongside the main war', () => {
  const client = { guilds: { fetch: async () => null }, channels: { fetch: async () => ({ send: async () => ({ id: 'm' }) }) } };

  it('creates one main war and one branch war on the same cycle, in their own channels', async () => {
    await scheduler.tick(client, TUE_1000);
    const mains = created.filter((e) => e.title.startsWith('Bang chiến '));
    const branches = created.filter((e) => e.title.startsWith('Bang nhánh '));
    assert.equal(mains.length, 1);
    assert.equal(branches.length, 1);
    assert.equal(mains[0].title, 'Bang chiến T7 20:00 (12/12)');
    assert.equal(branches[0].title, 'Bang nhánh T7 20:00 (12/12)');
    assert.equal(mains[0].side, undefined, 'the main war keeps its old create payload');
    assert.equal(branches[0].side, 'branch');
    assert.equal(mains[0].startAt.getTime(), SAT_2000.getTime());
    assert.equal(branches[0].startAt.getTime(), SAT_2000.getTime());
    assert.equal(mains[0].deadlineAt.getTime(), SAT_1800.getTime());
    assert.equal(branches[0].deadlineAt.getTime(), SAT_1800.getTime());
    assert.equal(mains[0].remindAt.getTime(), branches[0].remindAt.getTime());
    assert.equal(warService.announceChannelOf(CONFIG, { ...mains[0], kind: 'war', side: 'main' }), 'c-chan');
    assert.equal(warService.announceChannelOf(CONFIG, { ...branches[0], kind: 'war', side: 'branch' }), 'c-branch');
  });

  it('without a branch role or branch channel only the main war is created', async () => {
    CONFIG.branchWarChannelId = null;
    await scheduler.tick(client, TUE_1000);
    assert.equal(created.filter((e) => e.title.startsWith('Bang nhánh ')).length, 0);
    assert.equal(created.filter((e) => e.title.startsWith('Bang chiến ')).length, 1);

    created.length = 0;
    active.length = 0;
    CONFIG.branchWarChannelId = 'c-branch';
    CONFIG.gateBranchRoleId = null;
    await scheduler.tick(client, TUE_1000);
    assert.equal(created.filter((e) => e.title.startsWith('Bang nhánh ')).length, 0);
  });

  it('does not create a second branch war on the next tick', async () => {
    await scheduler.tick(client, TUE_1000);
    await scheduler.tick(client, new Date(TUE_1000.getTime() + 60 * 1000));
    assert.equal(created.filter((e) => e.title.startsWith('Bang nhánh ')).length, 1);
    assert.equal(created.filter((e) => e.title.startsWith('Bang chiến ')).length, 1);
  });

  it('the main war and the branch war do not block each other at the same start time', async () => {
    // The branch lookup filters by side=main, so a main war within the window does not make the branch pass think it exists.
    const main = { _id: oid(50), guildId: GUILD, title: 'Bang chiến T7 20:00 (12/12)', kind: 'war', side: 'main', status: 'open', startAt: SAT_2000, deadlineAt: SAT_1800 };
    active.push(main);
    warService.findEventByStart = async (guildId, startAt, windowMs, filter = {}) => {
      const side = filter.side || 'main';
      return active.find((e) => (e.side || 'main') === side && Math.abs(new Date(e.startAt) - new Date(startAt)) <= windowMs) || null;
    };
    await scheduler.tick(client, TUE_1000);
    const titles = created.map((e) => e.title);
    assert.ok(titles.some((t) => t === 'Bang nhánh T7 20:00 (12/12)'), `the branch war was still created (${titles.join(' | ')})`);
    assert.ok(!titles.some((t) => t === 'Bang chiến T7 20:00 (12/12)'), 'the existing main war blocks another main war');
  });
});

describe('scheduler reminders are side-aware', () => {
  const member = (id, roleIds, bot = false) => ({ id, user: { bot }, roles: { cache: new Map(roleIds.map((r) => [r, { id: r }])) } });

  it('main war reminds main members only; branch war reminds branch member role holders, in their own channel', async () => {
    const main = { _id: oid(31), guildId: GUILD, kind: 'war', side: 'main', title: 'Bang chiến T7 20:00 (12/12)', startAt: SAT_2000, deadlineAt: SAT_1800, channelId: 'c-chan', messageId: 'm1' };
    const branch = { _id: oid(32), guildId: GUILD, kind: 'war', side: 'branch', title: 'Bang nhánh T7 20:00 (12/12)', startAt: SAT_2000, deadlineAt: SAT_1800, channelId: 'c-branch', messageId: 'm2' };
    warService.findDueReminders = async () => [main, branch];
    warService.claimReminder = async () => true;
    const people = [
      member(sid(1), ['r-war', 'r-member']),
      member(sid(2), ['r-branch', 'r-member']),
      member(sid(3), ['r-war']),
      member(sid(4), ['r-branch'], true),
    ];
    const cache = new Collection(people.map((p) => [p.id, p]));
    const guild = { id: GUILD, memberCount: people.length, members: { cache, fetch: async () => cache } };
    const sent = [];
    const client = {
      guilds: { fetch: async () => guild },
      channels: { fetch: async (id) => ({ id, send: async (content) => sent.push({ channelId: id, ...content }) }) },
    };
    await scheduler.tick(client, TUE_1000);
    const mainMsg = sent.find((s) => s.channelId === 'c-chan');
    const branchMsg = sent.find((s) => s.channelId === 'c-branch');
    assert.ok(mainMsg, 'main reminder sent in the main channel');
    assert.ok(branchMsg, 'branch reminder sent in the branch channel');
    assert.ok(mainMsg.content.includes(`<@${sid(1)}>`));
    assert.ok(!mainMsg.content.includes(`<@${sid(2)}>`), 'branch role excluded from the main reminder');
    assert.ok(!mainMsg.content.includes(`<@${sid(3)}>`), 'without the member role excluded from the main reminder');
    assert.ok(!mainMsg.content.includes(`<@${sid(4)}>`), 'bot excluded');
    assert.ok(branchMsg.content.includes(`<@${sid(2)}>`), 'branch role pinged for the branch war');
    assert.ok(!branchMsg.content.includes(`<@${sid(1)}>`), 'main member not pinged for the branch war');
    assert.ok(!branchMsg.content.includes(`<@${sid(3)}>`));
    assert.ok(!branchMsg.content.includes(`<@${sid(4)}>`));
  });
});
