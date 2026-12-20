// The "🌿 Tạo bang nhánh" button -> modal -> submit path (its own side= branch event and branch channel).
// Handlers destructure services at require time, so the stubs go in BEFORE admin loads.
const { describe, it, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionsBitField, PermissionFlagsBits } = require('discord.js');
const warService = require('../src/services/warService');
const guildConfigService = require('../src/services/guildConfigService');
const refresher = require('../src/bot/refresher');
const { vn, oid, sid } = require('./helpers');

const GUILD = '800000000000000091';
const MANAGE = new PermissionsBitField(PermissionFlagsBits.ManageGuild);

let config;
let created;
let findArgs;

guildConfigService.getConfigOrDefault = async () => config;
refresher.schedulePanelRefresh = () => {};
refresher.scheduleRefresh = () => {};
const adminHandler = require('../src/bot/interactions/admin');

beforeEach(() => {
  const base = guildConfigService.defaultConfig(GUILD);
  config = {
    ...base,
    announceChannelId: 'c-chan',
    branchWarChannelId: 'c-branch',
    gateBranchRoleId: 'r-branch',
    warRoleIds: ['r-war'],
    memberRoleId: 'r-member',
    schedule: { ...base.schedule, enabled: false },
  };
  created = [];
  findArgs = [];
  warService.findEventByStart = async (...args) => {
    findArgs.push(args);
    return null;
  };
  warService.createEvent = async (data) => {
    created.push(data);
    return { _id: oid(1), status: 'open', kind: 'war', side: data.side || 'main', ...data };
  };
  warService.claimPost = async () => true;
  warService.setMessage = async () => {};
});

function interaction(extra = {}) {
  const log = [];
  const fetched = [];
  const i = {
    guildId: GUILD,
    user: { id: sid(900) },
    member: { roles: [], permissions: MANAGE },
    memberPermissions: MANAGE,
    client: {
      channels: {
        fetch: async (id) => {
          fetched.push(id);
          return { id, guild: { id: GUILD }, send: async () => ({ id: 'm' }) };
        },
      },
    },
    fields: { getTextInputValue: (id) => (id === 'deadline' ? '12/12 18:00' : '') },
    deferReply: async () => log.push(['deferReply']),
    deferUpdate: async () => log.push(['deferUpdate']),
    editReply: async (o) => log.push(['editReply', o]),
    reply: async (o) => log.push(['reply', o]),
    showModal: async (m) => log.push(['showModal', m.toJSON ? m.toJSON() : m]),
    ...extra,
  };
  return { i, log, fetched };
}

const withNow = (fn) => async () => {
  mock.timers.enable({ apis: ['Date'], now: vn(2026, 12, 9, 10, 0) }); // Wednesday
  try {
    await fn();
  } finally {
    mock.timers.reset();
  }
};

describe('adm:branchModal', () => {
  it('opens the branch form without deferring first', withNow(async () => {
    const { i, log } = interaction();
    await adminHandler.handle(i, ['adm', 'branchModal']);
    assert.deepEqual(log.map((l) => l[0]), ['showModal']);
    assert.equal(log[0][1].custom_id, 'adm:branch');
    assert.equal(log[0][1].title, 'Tạo bang nhánh');
  }));

  it('a missing branch role or branch channel answers straight away', withNow(async () => {
    config.gateBranchRoleId = null;
    let { i, log } = interaction();
    await adminHandler.handle(i, ['adm', 'branchModal']);
    assert.deepEqual(log.map((l) => l[0]), ['reply']);
    assert.match(log[0][1].content, /Chưa chọn role bang nhánh/);

    config = { ...config, gateBranchRoleId: 'r-branch', branchWarChannelId: null };
    ({ i, log } = interaction());
    await adminHandler.handle(i, ['adm', 'branchModal']);
    assert.deepEqual(log.map((l) => l[0]), ['reply']);
    assert.match(log[0][1].content, /Chưa chọn kênh báo danh bang nhánh/);
  }));
});

describe('adm:branch (the branch form submit)', () => {
  it('creates the branch war of the same cycle and posts it in the branch channel', withNow(async () => {
    const { i, log, fetched } = interaction();
    await adminHandler.handle(i, ['adm', 'branch']);
    assert.equal(created.length, 1);
    assert.equal(created[0].title, 'Bang nhánh T7 20:00 (12/12)');
    assert.equal(created[0].side, 'branch');
    assert.equal(created[0].startAt.getTime(), vn(2026, 12, 12, 20, 0).getTime());
    assert.equal(created[0].deadlineAt.getTime(), vn(2026, 12, 12, 18, 0).getTime());
    assert.deepEqual(findArgs[0][3], { kind: 'war', side: 'branch' }, 'looks for an existing branch war, not the main one');
    assert.deepEqual(fetched, ['c-branch']);
    const r = log.filter((l) => l[0] === 'editReply').pop()[1];
    assert.match(r, /✅ Đã tạo \*\*Bang nhánh T7 20:00 \(12\/12\)\*\*/);
  }));

  it('refuses when the branch setup is incomplete', withNow(async () => {
    config.branchWarChannelId = null;
    const { i, log } = interaction();
    await adminHandler.handle(i, ['adm', 'branch']);
    assert.equal(created.length, 0);
    const r = log.filter((l) => l[0] === 'editReply').pop()[1];
    assert.match(r, /Bang nhánh chưa bật/);
  }));

  it('the main war in branch mode still posts to the announce channel and keeps its old payload', withNow(async () => {
    const { i, fetched } = interaction();
    await adminHandler.handle(i, ['adm', 'createModal']);
    assert.equal(created.length, 1);
    assert.equal(created[0].title, 'Bang chiến T7 20:00 (12/12)');
    assert.equal(created[0].side, undefined);
    assert.deepEqual(findArgs[0][3], { kind: 'war', side: 'main' });
    assert.deepEqual(fetched, ['c-chan']);
  }));

  it('an existing branch war reports the Bang nhánh label', withNow(async () => {
    warService.findEventByStart = async () => ({ _id: oid(5), guildId: GUILD, kind: 'war', side: 'branch', title: 'Bang nhánh T7 20:00 (12/12)', status: 'done', startAt: vn(2026, 12, 12, 20, 0) });
    const { i, log } = interaction();
    await adminHandler.handle(i, ['adm', 'branch']);
    assert.equal(created.length, 0);
    const r = log.filter((l) => l[0] === 'editReply').pop()[1];
    assert.match(r.content, /Bang nhánh tuần này .* đã kết thúc rồi, không tạo thêm bang nhánh mới/);
  }));
});
