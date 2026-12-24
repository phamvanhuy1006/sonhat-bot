// The 60-person join list with a reserve list: capacity refusals, automatic promotion on an absent / removal,
// and promotion in sign-up order.
const { describe, it, before, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const { setupDb, resetDb } = require('./pgdb');
const cfg = require('../src/services/guildConfigService');
const war = require('../src/services/warService');
const reg = require('../src/services/registrationService');
const { sid } = require('./helpers');

const G = '800000000000000001';
const START = new Date('2026-10-10T13:00:00Z');
const CAP = 2;

before(setupDb);
beforeEach(async () => {
  await resetDb();
  cfg.clearConfigCache();
  mock.method(console, 'warn', () => {});
});

async function makeEvent() {
  await db.q('insert into guilds (id) values ($1)', [G]);
  return war.createEvent({ guildId: G, title: 'Bang chiến', startAt: START, deadlineAt: START });
}
const up = (e, n, status, capacity = CAP) =>
  reg.upsertRegistration({ eventId: e._id, guildId: G, discordId: sid(n), displayName: `P${n}`, status, className: 'Tố Vấn', capacity });
const statusOf = async (e, n) => {
  const rows = await reg.listRegistrations(e._id);
  const r = rows.find((x) => x.discordId === sid(n));
  return r ? r.status : null;
};

describe('upsertRegistration with a capacity', () => {
  it('fills join up to the capacity, then refuses join and accepts Dự bị', async () => {
    const e = await makeEvent();
    assert.equal((await up(e, 1, 'join')).status, 'join');
    assert.equal((await up(e, 2, 'join')).status, 'join');
    assert.deepEqual(await up(e, 3, 'join'), { rejected: 'full', existing: null });
    assert.equal(await statusOf(e, 3), null, 'a refused join writes nothing');
    assert.equal((await up(e, 3, 'reserve')).status, 'reserve');
    assert.equal((await up(e, 4, 'reserve')).status, 'reserve');
    const rows = await reg.listRegistrations(e._id);
    assert.deepEqual(rows.map((r) => [r.discordId, r.status]), [[sid(1), 'join'], [sid(2), 'join'], [sid(3), 'reserve'], [sid(4), 'reserve']]);
  });

  it('Dự bị before the join list is full is refused with not_full', async () => {
    const e = await makeEvent();
    await up(e, 1, 'join');
    assert.deepEqual(await up(e, 2, 'reserve'), { rejected: 'not_full' });
    assert.equal(await statusOf(e, 2), null);
  });

  it('a joined member pressing Tham gia again stays joined; pressing Dự bị is refused with already_join', async () => {
    const e = await makeEvent();
    await up(e, 1, 'join');
    await up(e, 2, 'join');
    assert.equal((await up(e, 1, 'join')).status, 'join');
    assert.deepEqual(await up(e, 1, 'reserve'), { rejected: 'already_join' });
    assert.equal(await statusOf(e, 1), 'join');
  });

  it('a joined member who reports absent is taken out and the earliest reserve is promoted', async () => {
    const e = await makeEvent();
    await up(e, 1, 'join');
    await up(e, 2, 'join');
    await up(e, 3, 'reserve');
    await up(e, 4, 'reserve');

    const res = await up(e, 1, 'absent');

    assert.equal(res.status, 'absent');
    assert.deepEqual(res.promoted.map((p) => p.discordId), [sid(3)]);
    assert.deepEqual([await statusOf(e, 1), await statusOf(e, 2), await statusOf(e, 3), await statusOf(e, 4)], ['absent', 'join', 'join', 'reserve']);
  });

  it('promotion follows sign-up time, not display order', async () => {
    const e = await makeEvent();
    await up(e, 1, 'join');
    await up(e, 2, 'join');
    await up(e, 3, 'reserve');
    await up(e, 4, 'reserve');
    // member 4 signed up first
    await db.q(
      'update registrations set created_at = $1 from discord_members m where m.id = member_id and m.discord_id = $2',
      [new Date('2026-10-01T00:00:00Z'), sid(4)]
    );

    const res = await up(e, 2, 'absent');

    assert.deepEqual(res.promoted.map((p) => p.discordId), [sid(4)]);
    assert.equal(await statusOf(e, 3), 'reserve');
  });

  it('a reserve member changing to join when a place is open is promoted directly', async () => {
    const e = await makeEvent();
    await up(e, 1, 'join');
    await up(e, 2, 'join');
    await up(e, 3, 'reserve');
    await up(e, 1, 'absent');
    // now 2 = join, 3 was promoted automatically: free one place, re-check joining is idempotent
    assert.equal(await statusOf(e, 3), 'join');
    assert.equal((await up(e, 3, 'join')).status, 'join');
  });
});

describe('removeRegistrations with a capacity', () => {
  it('removing a join frees a place and promotes the earliest reserve; without capacity nothing is promoted', async () => {
    const e = await makeEvent();
    await up(e, 1, 'join');
    await up(e, 2, 'join');
    await up(e, 3, 'reserve');
    await up(e, 4, 'reserve');

    // a manager unregisters member 1: member 3 moves up
    const removed = await reg.removeRegistrations(e._id, [sid(1)], { capacity: CAP });
    assert.deepEqual(removed, [sid(1)]);
    assert.deepEqual([await statusOf(e, 2), await statusOf(e, 3), await statusOf(e, 4)], ['join', 'join', 'reserve']);

    // without a capacity the freed place simply stays empty
    await reg.removeRegistrations(e._id, [sid(2)]);
    assert.deepEqual([await statusOf(e, 3), await statusOf(e, 4)], ['join', 'reserve']);
  });

  it('removing an absent person does not promote anyone', async () => {
    const e = await makeEvent();
    await up(e, 1, 'join');
    await up(e, 2, 'join');
    await up(e, 3, 'reserve');
    await up(e, 4, 'absent');
    await reg.removeRegistrations(e._id, [sid(4)], { withAbsent: true, capacity: CAP });
    assert.equal(await statusOf(e, 3), 'reserve');
  });
});
