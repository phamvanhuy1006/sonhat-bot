// The weekly scrim: its own cycle (vote opens Monday 00:00, closes Thursday 12:00) and its own auto-create, next to the war.
// DB / Discord stubbed, like dupWeek.test.js. `vn(year, month, day, ...)` takes a 1-based month.
const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const warService = require('../src/services/warService');
const guildConfigService = require('../src/services/guildConfigService');
const refresher = require('../src/bot/refresher');
const { vn, oid } = require('./helpers');

// scheduler.js destructures the refresher at require time, so the stubs must be on the module objects BEFORE it loads.
refresher.retryPendingSaves = async () => {};
refresher.hasPendingSave = () => false;
refresher.postWarMessage = async (client, config, event) => ({ ...event, saved: true });
refresher.schedulePanelRefresh = () => {};
refresher.scheduleRefresh = () => {};
guildConfigService.listScheduledConfigs = async () => CONFIGS; // looked up at call time, so it survives require
const scheduler = require('../src/jobs/scheduler');

// warService is used as a namespace object (looked up at call time), so these can be replaced per test; the scheduler
// tests in scheduler.test.js replace them too, so undo them afterwards instead of leaving the globals patched.
const WAR_STUBS = {
  listActiveEvents: async () => [],
  createEvent: async () => null,
  findEventByStart: async () => null,
};
const original = Object.fromEntries(Object.keys(WAR_STUBS).map((k) => [k, warService[k]]));
after(() => Object.assign(warService, original));
const GUILD = '800000000000000001';
const CONFIGS = []; // what listScheduledConfigs returns (only the scrim tests fill it)
const SCRIM = { enabled: true, warDay: 4, warTime: '20:30', warDurationMinutes: 60, openDay: 1, openTime: '00:00', lockDay: 4, lockTime: '12:00', remindBeforeHours: 1 };

// 8/12/2026 is a Tuesday. Vietnam times.
const TUE_0000 = vn(2026, 12, 8, 0, 0); // vote opens (Monday 00:00 of that week: the 7th)
const THU_1200 = vn(2026, 12, 10, 12, 0); // vote closes
const THU_2030 = vn(2026, 12, 10, 20, 30); // the scrim
const MON_0000 = vn(2026, 12, 7, 0, 0);

describe('computeScrimCycle', () => {
  it('Monday 00:00 opens, Thursday 12:00 closes, Thursday 20:30 match, 11:00 reminder', () => {
    const c = warService.computeScrimCycle(SCRIM, vn(2026, 12, 8, 9, 0)); // Tuesday morning
    assert.equal(c.openAt.getTime(), MON_0000.getTime());
    assert.equal(c.deadline.getTime(), THU_1200.getTime());
    assert.equal(c.warStart.getTime(), THU_2030.getTime());
    assert.equal(c.remindAt.getTime(), vn(2026, 12, 10, 11, 0).getTime());
  });
  it('the boundary: still open at 12:00:00, closed a second later', () => {
    const c = warService.computeScrimCycle(SCRIM, THU_1200);
    assert.ok(THU_1200 <= c.deadline, 'exactly at the deadline the vote is still open');
    assert.equal(c.warStart.getTime(), THU_2030.getTime(), 'the same match is still the next one');
    // The window is [openAt, deadline]: one second past it, autoCreate no longer runs (shouldAutoCreate).
    const late = new Date(THU_1200.getTime() + 1000);
    const after = warService.computeScrimCycle(SCRIM, late);
    assert.equal(warService.shouldAutoCreate({ ...after, openAt: after.openAt }, late, []), false);
  });
  it('remindBeforeHours 0 turns the reminder off', () => {
    assert.equal(warService.computeScrimCycle({ ...SCRIM, remindBeforeHours: 0 }, TUE_0000).remindAt, null);
  });
  it('after the match the next week is the one ahead', () => {
    const c = warService.computeScrimCycle(SCRIM, THU_2030);
    assert.equal(c.warStart.getTime(), vn(2026, 12, 17, 20, 30).getTime());
    assert.equal(c.openAt.getTime(), vn(2026, 12, 14, 0, 0).getTime());
    assert.equal(c.deadline.getTime(), vn(2026, 12, 17, 12, 0).getTime());
  });
  it('title and kind: a Scrim title is told apart from a war', () => {
    const c = warService.computeScrimCycle(SCRIM, TUE_0000);
    const title = warService.buildScrimTitle(c.warStart, SCRIM);
    assert.equal(title, 'Scrim T5 20:30 (10/12)');
    assert.equal(warService.kindOf({ title }), 'scrim');
    assert.equal(warService.kindOf({ title: 'Bang chiến T7 20:00 (12/12)' }), 'war');
    assert.equal(warService.kindOf(null), 'war');
  });
  it('the scrim window is much narrower than the war one, so an evening war is not mistaken for it', () => {
    assert.ok(warService.SCRIM_DUPLICATE_WINDOW <= 2 * 60 * 60 * 1000);
    assert.ok(warService.DUPLICATE_WINDOW >= 12 * 60 * 60 * 1000);
  });
});

describe('announceChannelOf', () => {
  const config = { announceChannelId: 'c-war', scrimChannelId: 'c-scrim' };
  const war = { title: 'Bang chiến T7 20:00 (12/12)' };
  const scrim = { title: 'Scrim T5 20:30 (10/12)' };
  it('a scrim goes to its own channel, a war to the announce channel', () => {
    assert.equal(warService.announceChannelOf(config, 'war'), 'c-war');
    assert.equal(warService.announceChannelOf(config, 'scrim'), 'c-scrim');
    assert.equal(warService.announceChannelOf(config, war), 'c-war');
    assert.equal(warService.announceChannelOf(config, scrim), 'c-scrim');
  });
  it('no scrim channel (or no config) falls back to the announce channel / null', () => {
    assert.equal(warService.announceChannelOf({ announceChannelId: 'c-war' }, scrim), 'c-war');
    assert.equal(warService.announceChannelOf({ scrimChannelId: 'c-scrim' }, 'war'), null);
    assert.equal(warService.announceChannelOf(null, scrim), null);
  });
  it('canMoveMessage compares the event with its own kind of channel', () => {
    const moved = { title: scrim.title, channelId: 'c-war', messageId: 'm', status: 'open' };
    assert.equal(warService.canMoveMessage(moved, config), true, 'a scrim posted in the war channel is moved to c-scrim');
    moved.channelId = 'c-scrim';
    assert.equal(warService.canMoveMessage(moved, config), false);
  });
});

describe('eligibleRoleIdsOf', () => {
  const config = { warRoleIds: ['r-a'], scrimRoleIds: ['r-a', 'r-b'] };
  const war = { title: 'Bang chiến T7 20:00 (12/12)' };
  const scrim = { title: 'Scrim T5 20:30 (10/12)' };
  it('war and scrim keep their own lists; an event picks its kind', () => {
    assert.deepEqual(warService.eligibleRoleIdsOf(config, 'war'), ['r-a']);
    assert.deepEqual(warService.eligibleRoleIdsOf(config, 'scrim'), ['r-a', 'r-b']);
    assert.deepEqual(warService.eligibleRoleIdsOf(config, war), ['r-a']);
    assert.deepEqual(warService.eligibleRoleIdsOf(config, scrim), ['r-a', 'r-b']);
  });
  it('an untouched list (or no config) means no restriction', () => {
    assert.deepEqual(warService.eligibleRoleIdsOf({}, war), []);
    assert.deepEqual(warService.eligibleRoleIdsOf({ scrimRoleIds: [] }, scrim), []);
    assert.deepEqual(warService.eligibleRoleIdsOf(null, 'scrim'), []);
  });
});

describe('scheduler creates the scrim', () => {
  let config;
  let created;
  let active;

  beforeEach(() => {
    created = [];
    active = [];
    config = {
      ...guildConfigService.defaultConfig(GUILD),
      announceChannelId: 'chan',
      schedule: { ...guildConfigService.defaultConfig(GUILD).schedule, enabled: false, scrim: { ...SCRIM } },
    };
    warService.listActiveEvents = async () => active;
    warService.createEvent = async (data) => {
      created.push(data);
      const event = { _id: oid(created.length + 1), status: 'open', ...data };
      active.push(event);
      return event;
    };
    warService.findEventByStart = async () => null;
    // scheduler.js destructures listScheduledConfigs at require time: the module object is patched before it loads and
    // reads this array at call time, so the box is refilled per test instead of replacing the function again.
    CONFIGS.length = 0;
    CONFIGS.push(config);
  });

  // The scheduler's Discord side is stubbed away: nothing is actually sent.
  const client = { guilds: { fetch: async () => null }, channels: { fetch: async () => ({ send: async () => ({ id: 'm' }) }) } };
  const scrims = () => created.filter((e) => String(e.title).startsWith('Scrim '));

  it('creates the scrim while its window is open, with the reminder of its own cycle', async () => {
    await scheduler.tick(client, vn(2026, 12, 9, 10, 0)); // Wednesday
    const scrim = scrims()[0];
    assert.ok(scrim, `a scrim event was created (created: ${JSON.stringify(created.map((e) => e.title))}, config: ${JSON.stringify(config.schedule.scrim)})`);
    assert.equal(scrim.startAt.getTime(), THU_2030.getTime());
    assert.equal(scrim.deadlineAt.getTime(), THU_1200.getTime());
    assert.equal(scrim.remindAt.getTime(), vn(2026, 12, 10, 11, 0).getTime());
    assert.equal(scrim.auto, true);
  });
  it('does not create it before the vote opens', async () => {
    await scheduler.tick(client, vn(2026, 12, 6, 23, 0)); // Sunday night
    assert.deepEqual(scrims(), []);
  });
  it('a disabled scrim is left alone even when the war schedule is on', async () => {
    config.schedule = { ...config.schedule, scrim: { ...SCRIM, enabled: false } };
    await scheduler.tick(client, vn(2026, 12, 9, 10, 0));
    assert.deepEqual(scrims(), []);
  });
  it('it is not created twice', async () => {
    await scheduler.tick(client, vn(2026, 12, 9, 10, 0));
    const first = scrims().length;
    await scheduler.tick(client, vn(2026, 12, 9, 10, 1));
    assert.equal(scrims().length, first);
  });
  it('a scrim and a war on the same evening do not block each other', async () => {
    config.schedule = { ...config.schedule, enabled: true, warDay: 4, warTime: '20:00', openDay: 1, openTime: '00:00', lockBeforeHours: 2, remindBeforeHours: 3, scrim: { ...SCRIM } };
    await scheduler.tick(client, vn(2026, 12, 9, 10, 0));
    const titles = created.map((e) => String(e.title));
    assert.ok(titles.some((t) => t.startsWith('Scrim ')), `the scrim was created (${titles.join(' | ')})`);
    assert.ok(titles.some((t) => t.startsWith('Bang chiến ')), `the war was created too (${titles.join(' | ')})`);
  });
});
