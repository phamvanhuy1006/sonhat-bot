// The dashboard 🎭 Role thành viên picker handlers: adm:roles, adm:rolelist:<war|branch|scrim>, adm:rolesync.
// Handlers destructure services at require time, so the stubs go in BEFORE admin loads.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionsBitField, PermissionFlagsBits } = require('discord.js');
const guildConfigService = require('../src/services/guildConfigService');
const warService = require('../src/services/warService');
const refresher = require('../src/bot/refresher');
const memberSync = require('../src/services/memberSync');
const memberCache = require('../src/bot/memberCache');
const { sid } = require('./helpers');

const GUILD = '800000000000000095';
const MANAGE = new PermissionsBitField(PermissionFlagsBits.ManageGuild);
const EMPTY_BIT = new PermissionsBitField(PermissionFlagsBits.SendMessages);

let config;
let saved;
let syncCalls;
let syncResult;
let panelRefreshed;
let eventRefreshed;
let activeEvents;

guildConfigService.getConfigOrDefault = async () => config;
guildConfigService.updateConfig = async (_guildId, patch) => {
  saved.push(patch);
  config = { ...config, ...patch };
  return config;
};
warService.listActiveEvents = async () => activeEvents;
refresher.scheduleRefresh = (...a) => eventRefreshed.push(a);
refresher.schedulePanelRefresh = (...a) => panelRefreshed.push(a);
memberSync.syncGuild = async (guild, cfg) => {
  syncCalls.push({ guild, cfg });
  return syncResult;
};
const adminHandler = require('../src/bot/interactions/admin');

const cachedMember = (n, roleIds) => ({
  id: sid(n),
  displayName: `Người ${n}`,
  guild: { id: GUILD },
  joinedAt: null,
  user: { id: sid(n), username: `user${n}`, globalName: `Người ${n}`, bot: false },
  roles: { cache: new Map(roleIds.map((id) => [id, { id, name: id }])) },
});

const guildWith = (people) => {
  const cache = new Map(people.map((m) => [m.id, m]));
  return { id: GUILD, memberCount: people.length, members: { cache, fetch: async () => cache } };
};

beforeEach(async () => {
  config = {
    ...guildConfigService.defaultConfig(GUILD),
    warRoleIds: ['r-war-a', 'r-war-b'],
    branchRoleIds: ['r-branch-a'],
    scrimRoleIds: ['r-scrim-a', 'r-scrim-b', 'r-scrim-c'],
    memberRoleId: 'r-old',
    gateBranchRoleId: 'r-old-branch',
  };
  saved = [];
  syncCalls = [];
  syncResult = { added: 2, updated: 1, removed: 3, tracked: 5 };
  panelRefreshed = [];
  eventRefreshed = [];
  activeEvents = [];
  memberCache.clearMemberCache();
});

function interaction({ values = [], extra = {}, people = [] } = {}) {
  const log = [];
  const guild = guildWith(people);
  const i = {
    guildId: GUILD,
    guild,
    values,
    user: { id: sid(900) },
    member: { roles: [], permissions: MANAGE },
    memberPermissions: MANAGE,
    client: { id: 'client' },
    deferReply: async (o) => log.push(['deferReply', o]),
    deferUpdate: async () => log.push(['deferUpdate']),
    editReply: async (o) => log.push(['editReply', o]),
    reply: async (o) => log.push(['reply', o]),
    ...extra,
  };
  return { i, log, guild };
}

describe('adm:roles', () => {
  it('opens the ephemeral picker with the tracked member count and all three saved lists', async () => {
    const people = [
      cachedMember(1, ['r-war-a']),
      cachedMember(2, ['r-war-a', 'r-war-b']),
      cachedMember(3, ['r-scrim-a', 'r-scrim-b', 'r-scrim-c']),
      cachedMember(4, ['r-unrelated']),
    ];
    const { i, log, guild } = interaction({ people });
    await memberCache.ensureMembers(guild); // mark the cache complete so the view can count

    await adminHandler.handle(i, ['adm', 'roles']);

    assert.deepEqual(log.map((l) => l[0]), ['deferReply', 'editReply']);
    const view = log[1][1];
    assert.match(view.content, /\*\*3\*\* người/);
    assert.match(view.content, /<@&r-war-a> <@&r-war-b>/);
    assert.match(view.content, /<@&r-branch-a>/);
    assert.match(view.content, /<@&r-scrim-a> <@&r-scrim-b> <@&r-scrim-c>/);
    assert.deepEqual(view.components.map((r) => r.toJSON().components[0].custom_id), [
      'adm:rolelist:war', 'adm:rolelist:branch', 'adm:rolelist:scrim', 'adm:rolesync',
    ]);
  });

  it('a non-admin cannot open or change the picker', async () => {
    const { i, log } = interaction({ extra: { member: { roles: [], permissions: EMPTY_BIT }, memberPermissions: EMPTY_BIT } });
    await adminHandler.handle(i, ['adm', 'roles']);
    assert.equal(saved.length, 0);
    assert.equal(syncCalls.length, 0);
    assert.match(log.pop()[1], /không có quyền/);
  });
});

describe('adm:rolelist', () => {
  it('saving Bang chiến dedupes the selection, drops legacy memberRoleId, syncs discord_members and refreshes messages', async () => {
    activeEvents = [{ _id: '0123456789abcdef01234567', messageId: 'msg-1' }];
    const { i, log, guild } = interaction({ values: ['r-war-a', 'r-war-b', 'r-war-a'] });

    await adminHandler.handle(i, ['adm', 'rolelist', 'war']);

    assert.deepEqual(saved, [{ warRoleIds: ['r-war-a', 'r-war-b'], memberRoleId: null }]);
    assert.equal(config.memberRoleId, null);
    assert.equal(syncCalls.length, 1);
    assert.equal(syncCalls[0].guild, guild);
    assert.deepEqual(syncCalls[0].cfg.warRoleIds, ['r-war-a', 'r-war-b']);
    assert.equal(eventRefreshed.length, 1);
    assert.equal(panelRefreshed.length, 1);
    assert.deepEqual(log.map((l) => l[0]), ['deferUpdate', 'editReply']);
    const view = log[1][1];
    assert.match(view.content, /Đã lưu danh sách \*\*Bang chiến\*\* \(2 role\)/);
    assert.match(view.content, /thêm 2, cập nhật 1, xoá 3 — đang theo dõi 5 người/);
  });

  it('saving Bang nhánh clears gateBranchRoleId; saving Scrim only changes scrimRoleIds', async () => {
    syncResult = { added: 0, updated: 0, removed: 0, tracked: 0, skipped: true };
    let { i, log } = interaction({ values: [] });
    await adminHandler.handle(i, ['adm', 'rolelist', 'branch']);
    assert.deepEqual(saved.at(-1), { branchRoleIds: [], gateBranchRoleId: null });
    assert.match(log[1][1].content, /Đã lưu danh sách \*\*Bang nhánh\*\* \(0 role\)/);
    assert.doesNotMatch(log[1][1].content, /Đã đồng bộ discord_members/);

    ({ i, log } = interaction({ values: ['r-scrim-a', 'r-scrim-b', 'r-scrim-c', 'r-scrim-a'] }));
    await adminHandler.handle(i, ['adm', 'rolelist', 'scrim']);
    assert.deepEqual(saved.at(-1), { scrimRoleIds: ['r-scrim-a', 'r-scrim-b', 'r-scrim-c'] });
    assert.match(log[1][1].content, /Đã lưu danh sách \*\*Scrim\*\* \(3 role\)/);
  });

  it('a failed sync is reported in the picker note while the new list is still saved', async () => {
    syncResult = null;
    let { i, log } = interaction({ values: ['r-scrim-a'] });
    await adminHandler.handle(i, ['adm', 'rolelist', 'scrim']);
    assert.deepEqual(saved, [{ scrimRoleIds: ['r-scrim-a'] }]);
    assert.match(log[1][1].content, /Chưa đồng bộ được bảng thành viên/);
  });
});

describe('adm:rolesync', () => {
  it('re-runs the sync and shows the result', async () => {
    const { i, log, guild } = interaction();
    await adminHandler.handle(i, ['adm', 'rolesync']);

    assert.equal(syncCalls.length, 1);
    assert.equal(syncCalls[0].guild, guild);
    assert.equal(panelRefreshed.length, 1);
    assert.match(log[1][1].content, /thêm 2, cập nhật 1, xoá 3 — đang theo dõi 5 người/);
  });

  it('explains when no role list is configured yet', async () => {
    syncResult = { added: 0, updated: 0, removed: 0, tracked: 0, skipped: true };
    const { i, log } = interaction();
    await adminHandler.handle(i, ['adm', 'rolesync']);
    assert.match(log[1][1].content, /Chưa có danh sách role nào để đồng bộ/);
  });
});
