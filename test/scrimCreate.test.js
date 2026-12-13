// The "🟣 Tạo scrim" button -> modal -> submit path. The modal used to come back as adm:createModal (the war handler) and the
// button used to defer the reply before showing a modal (Discord then refuses the modal): both are covered here.
// Handlers destructure the services at require time, so the stubs go in BEFORE they load.
const { describe, it, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionsBitField, PermissionFlagsBits } = require('discord.js');
const warService = require('../src/services/warService');
const guildConfigService = require('../src/services/guildConfigService');
const refresher = require('../src/bot/refresher');
const { buildCreateModal } = require('../src/bot/ui/settingsModal');
const { vn, oid, sid } = require('./helpers');

const GUILD = '800000000000000001';
const MANAGE = new PermissionsBitField(PermissionFlagsBits.ManageGuild);
const SCRIM = { enabled: true, warDay: 4, warTime: '20:30', warDurationMinutes: 60, openDay: 1, openTime: '00:00', lockDay: 4, lockTime: '12:00', remindBeforeHours: 1 };
const THU_1200 = vn(2026, 12, 10, 12, 0);
const THU_2030 = vn(2026, 12, 10, 20, 30);

let config;
let created;

guildConfigService.getConfigOrDefault = async () => config;
refresher.schedulePanelRefresh = () => {};
refresher.scheduleRefresh = () => {};
const adminHandler = require('../src/bot/interactions/admin');

beforeEach(() => {
  const base = guildConfigService.defaultConfig(GUILD);
  config = { ...base, announceChannelId: 'chan', schedule: { ...base.schedule, enabled: false, scrim: { ...SCRIM } } };
  created = [];
  warService.findEventByStart = async () => null;
  warService.createEvent = async (data) => {
    created.push(data);
    return { _id: oid(1), status: 'open', ...data };
  };
  warService.claimPost = async () => true;
  warService.setMessage = async () => {};
});

function interaction(extra = {}) {
  const log = [];
  const i = {
    guildId: GUILD,
    user: { id: sid(900) },
    member: { roles: [], permissions: MANAGE },
    memberPermissions: MANAGE,
    client: { channels: { fetch: async (id) => ({ id, guild: { id: GUILD }, send: async () => ({ id: 'm' }) }) } },
    fields: { getTextInputValue: (id) => (id === 'deadline' ? '10/12 12:00' : '') },
    deferReply: async () => log.push(['deferReply']),
    deferUpdate: async () => log.push(['deferUpdate']),
    editReply: async (o) => log.push(['editReply', o]),
    reply: async (o) => log.push(['reply', o]),
    showModal: async (m) => log.push(['showModal', m.toJSON ? m.toJSON() : m]),
    ...extra,
  };
  return { i, log };
}

const withNow = (fn) => async () => {
  mock.timers.enable({ apis: ['Date'], now: vn(2026, 12, 9, 10, 0) }); // Wednesday
  try {
    await fn();
  } finally {
    mock.timers.reset();
  }
};

describe('adm:scrimModal', () => {
  it('opens the scrim form without deferring first (Discord refuses a modal after a defer)', withNow(async () => {
    const { i, log } = interaction();
    await adminHandler.handle(i, ['adm', 'scrimModal']);
    assert.deepEqual(log.map((l) => l[0]), ['showModal']);
    assert.equal(log[0][1].custom_id, 'adm:scrim');
    assert.equal(log[0][1].title, 'Tạo scrim');
  }));
  it('a disabled scrim answers straight away, still without deferring', withNow(async () => {
    config.schedule = { ...config.schedule, scrim: { ...SCRIM, enabled: false } };
    const { i, log } = interaction();
    await adminHandler.handle(i, ['adm', 'scrimModal']);
    assert.deepEqual(log.map((l) => l[0]), ['reply']);
    assert.match(log[0][1].content, /Scrim đang tắt/);
  }));
});

describe('adm:scrim (the scrim form submit)', () => {
  it('creates the scrim of its own cycle, not a war', withNow(async () => {
    const { i, log } = interaction();
    await adminHandler.handle(i, ['adm', 'scrim']);
    assert.equal(created.length, 1);
    assert.equal(created[0].title, 'Scrim T5 20:30 (10/12)');
    assert.equal(created[0].startAt.getTime(), THU_2030.getTime());
    assert.equal(created[0].deadlineAt.getTime(), THU_1200.getTime());
    const r = log.filter((l) => l[0] === 'editReply').pop()[1];
    assert.match(r, /✅ Đã tạo \*\*Scrim T5 20:30 \(10\/12\)\*\*/);
  }));
  it('posts into the guild scrim channel when one is set, the announce channel otherwise', withNow(async () => {
    const fetched = [];
    const client = { channels: { fetch: async (id) => (fetched.push(id), { id, guild: { id: GUILD }, send: async () => ({ id: 'm' }) }) } };
    await adminHandler.handle(interaction({ client }).i, ['adm', 'scrim']);
    assert.deepEqual(fetched, ['chan'], 'no scrim channel: the announce channel');
    config.scrimChannelId = 'c-scrim';
    await adminHandler.handle(interaction({ client }).i, ['adm', 'scrim']);
    assert.equal(fetched.at(-1), 'c-scrim');
  }));
});

describe('buildCreateModal custom id', () => {
  it('the war form stays adm:createModal, the scrim form is adm:scrim', () => {
    assert.equal(buildCreateModal({}).toJSON().custom_id, 'adm:createModal');
    assert.equal(buildCreateModal({ scrim: true }).toJSON().custom_id, 'adm:scrim');
  });
});
