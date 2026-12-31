// Reward / sponsor / support tickets: metadata + DB service, setup screens, private thread creation, creator confirm,
// anonymous staff messages, closing/archiving/announcing, cleanup on failures and the feature gate.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, OverwriteType, PermissionFlagsBits, PermissionsBitField, TextInputStyle } = require('discord.js');
const db = require('../src/db');
const { resetDb } = require('./pgdb');
const guildConfigService = require('../src/services/guildConfigService');
const { clearConfigCache, defaultConfig, updateConfig } = guildConfigService;
const { NEW_GUILD_DEFAULTS } = require('../src/services/features');
const tickets = require('../src/services/ticketService');
const { buildTicketBoard, buildTicketChannelPanel, buildTicketForumRecord, buildTicketArchive, buildSayModal, buildCloseModal, buildStaffNameModal } = require('../src/bot/ui/tickets');
const { buildSetupView } = require('../src/bot/ui/panel');
const handler = require('../src/bot/interactions/tickets');
const { isTicketStaff } = handler;
const { routeInteraction } = require('../src/bot/interactions/router');
const { OFF_TEXT } = require('../src/bot/featureGate');
const { assertV2Message, assertMessage, assertModal } = require('./discordLimits');
const { NO_PERMISSION } = require('../src/bot/interactions/common');

const G = '800000000000000001';
const G2 = '800000000000000002';
const CREATOR = '100000000000000001';
const CREATOR2 = '100000000000000002';
const STAFF = '100000000000000003';
const ADMIN = '100000000000000004';
const RANDOM = '100000000000000005';
const BOT = '100000000000000099';
const NO = new PermissionsBitField(0n);
const MANAGE = new PermissionsBitField(PermissionFlagsBits.ManageGuild);
const CFG = () => ({ ...defaultConfig(G), features: { ...NEW_GUILD_DEFAULTS, tickets: true } });

// ---------- fake Discord ----------

function makeChannel(id, opts = {}, flags = {}) {
  let msgNo = 0;
  const collection = (list) => {
    const map = new Map(list.map((m) => [m.id, m]));
    map.last = () => list[list.length - 1];
    return map;
  };
  const ch = {
    id,
    name: opts.name || id,
    type: opts.type ?? ChannelType.GuildText,
    topic: opts.topic || null,
    parentId: opts.parent || null,
    overwrites: opts.permissionOverwrites || [],
    availableTags: Array.isArray(opts.availableTags) ? opts.availableTags.map((t) => ({ ...t })) : [],
    sent: [],
    edited: [],
    deleted: false,
    renamed: [],
    parents: [],
    permEdits: [],
    edits: [],
    events: [],
    msgList: [],
    isThread: () => false,
    send: async (payload) => {
      const failing = typeof flags.failSend === 'function' ? flags.failSend() : flags.failSend;
      if (failing) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
      ch.sent.push(payload);
      return { id: `m-${++msgNo}` };
    },
    messages: {
      // msgList is ordered newest first, like Discord.
      fetch: async ({ limit = 100, before } = {}) => {
        let list = ch.msgList;
        if (before) {
          const idx = list.findIndex((m) => m.id === before);
          if (idx < 0) return collection([]);
          list = list.slice(idx + 1);
        }
        return collection(list.slice(0, limit));
      },
      edit: async (mid, payload) => {
        ch.events.push('panel-edit');
        ch.edited.push([mid, payload]);
      },
      delete: async () => {},
    },
    permissionOverwrites: {
      edit: async (targetId, options, o = {}) => {
        if (flags.failHideFor && targetId === flags.failHideFor) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
        ch.permEdits.push({ id: targetId, options, opts: o });
      },
    },
    setName: async (name) => {
      ch.renamed.push(name);
      ch.name = name;
    },
    setParent: async (parent, o) => {
      ch.parents.push([parent, o]);
      ch.parentId = parent;
    },
    delete: async () => {
      if (flags.failDelete) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
      ch.deleted = true;
      ch.events.push('delete');
    },
  };
  if (flags.thread) {
    ch.type = opts.type ?? ChannelType.PrivateThread;
    ch.isThread = () => true;
    ch.archived = false;
    ch.locked = false;
    ch.memberAdds = [];
    ch.memberRemoves = [];
    ch.members = {
      add: async (uid) => {
        if (ch.archived) throw new Error('thread archived');
        if (flags.failAddMember === true || flags.failAddMember === uid) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
        ch.events.push('member-add');
        ch.memberAdds.push(uid);
      },
      remove: async (uid) => {
        if (ch.archived) throw new Error('thread archived');
        if (flags.failRemoveMember === true || flags.failRemoveMember === uid) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
        ch.events.push('member-remove');
        ch.memberRemoves.push(uid);
      },
    };
  }
  ch.edit = async (o) => {
    if (o.archived && flags.failArchive) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
    if (o.availableTags && flags.failTagEdit) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
    ch.edits.push(o);
    if (flags.thread) {
      ch.events.push('thread-edit');
      if (o.locked) ch.locked = true;
      if (o.archived) ch.archived = true;
    }
    if (Array.isArray(o.availableTags)) {
      ch.availableTags = o.availableTags.map((t, i) => ({ id: t.id || `tag-${id}-${i + 1}`, name: t.name }));
    }
  };
  return ch;
}

function world({ failCreate = false, failSend = false, failHideFor = null, failAddMember = null, failRemoveMember = null, failArchive = false, failForumCreate = false, failTagEdit = false } = {}) {
  const state = { failCreate, failSend, failForumCreate };
  const channels = new Map();
  const created = [];
  const forumPosts = [];
  let channelNo = 0;
  let postNo = 0;
  const threadsOn = (parent) => ({
    create: async (opts) => {
      const isForum = parent && parent.type === ChannelType.GuildForum;
      if (state.failCreate || (isForum && state.failForumCreate)) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
      if (isForum) {
        const th = makeChannel(`post-${++postNo}`, { ...opts, type: ChannelType.PublicThread }, { thread: true, failSend: () => state.failSend, failAddMember, failRemoveMember, failArchive });
        th.appliedTags = opts.appliedTags || [];
        th.starterMessage = opts.message;
        channels.set(th.id, th);
        forumPosts.push({ channel: th, opts, parent });
        return th;
      }
      const th = makeChannel(`thread-${++channelNo}`, opts, { thread: true, failSend: () => state.failSend, failAddMember, failRemoveMember, failArchive });
      channels.set(th.id, th);
      created.push({ channel: th, opts });
      return th;
    },
  });
  const guild = {
    id: G,
    roles: { everyone: { id: G } },
    channels: { cache: new Map() },
    members: { fetch: async (id) => ({ id, displayName: `Name ${id}` }) },
  };
  const addChannel = (id, opts = {}, flags = {}) => {
    const ch = makeChannel(id, opts, { failHideFor, failAddMember, failRemoveMember, failArchive, failTagEdit, ...flags });
    if (!flags.thread) ch.threads = threadsOn(ch);
    channels.set(id, ch);
    guild.channels.cache.set(id, ch);
    return ch;
  };
  const client = {
    user: { id: BOT },
    channels: {
      fetch: async (id) => {
        if (!channels.has(id)) throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
        return channels.get(id);
      },
    },
  };
  return { guild, client, channels, created, forumPosts, addChannel, state };
}

function interaction(w, { id = CREATOR, roles = [], perms = NO, customId = '', values = [], fields = undefined } = {}) {
  const log = { deferred: [], replies: [], edits: [], follows: [], modals: [] };
  const member = { roles, permissions: perms };
  const i = {
    customId,
    guildId: G,
    guild: w ? w.guild : null,
    client: w ? w.client : null,
    user: { id, username: `user-${id}`, globalName: `Name ${id}` },
    member,
    memberPermissions: perms,
    values,
    fields,
    deferred: false,
    replied: false,
  };
  i.deferReply = async (o) => {
    log.deferred.push(o);
    i.deferred = true;
  };
  i.deferUpdate = async () => {
    log.deferred.push('update');
    i.deferred = true;
  };
  i.editReply = async (o) => {
    log.edits.push(o);
    i.replied = true;
  };
  i.reply = async (o) => {
    log.replies.push(o);
    i.replied = true;
  };
  i.followUp = async (o) => {
    log.follows.push(o);
    i.replied = true;
  };
  i.showModal = async (m) => {
    log.modals.push(m);
    i.replied = true;
  };
  return { i, log };
}

async function seed(patch = {}) {
  const base = {
    announceChannelId: 'c-announce',
    adminRoleIds: ['r-admin'],
    ticketStaffRoleIds: ['r-staff'],
    ticketArchiveCategoryId: 'cat-arch',
    features: { ...NEW_GUILD_DEFAULTS, tickets: true },
  };
  return updateConfig(G, { ...base, ...patch });
}

async function openTicket({ kind = 'reward', creator = CREATOR, channelId = 'chan-ticket', messageId = 'msg-panel', forumPostId = null } = {}) {
  const t = await tickets.createTicket({ guildId: G, kind, creatorId: creator });
  const linked = await tickets.setChannel(G, t.id, channelId, messageId);
  return forumPostId ? tickets.setForumPost(G, t.id, forumPostId) : linked;
}

function addForum(w, id = 'c-forum', tags = [{ id: 'tag-reward', name: 'Nhận Thưởng' }, { id: 'tag-gift', name: 'Tặng Quà' }]) {
  return w.addChannel(id, { type: ChannelType.GuildForum, availableTags: tags });
}

beforeEach(async () => {
  await resetDb();
  clearConfigCache();
});

// ---------- service ----------

describe('ticket service', () => {
  it('metadata, channel names and staff roles (deduped, admin roles always included)', () => {
    assert.deepEqual(Object.keys(tickets.KINDS), ['reward', 'sponsor', 'support']);
    assert.equal(tickets.isKind('reward'), true);
    assert.equal(tickets.isKind('other'), false);
    assert.equal(tickets.formatNo(7), '#0007');
    assert.equal(tickets.channelName('reward', 7), 'nhan-thuong-0007');
    assert.equal(tickets.channelName('sponsor', 7), 'tai-tro-0007');
    assert.equal(tickets.channelName('support', 7), 'ho-tro-0007');
    assert.equal(tickets.archiveName('reward', 7), 'archive-nhan-thuong-0007');
    assert.equal(tickets.formatVnd(100000), '100.000 VND');
    assert.equal(tickets.formatVnd(1234567), '1.234.567 VND');
    assert.equal(tickets.parseVnd('100000'), 100000);
    assert.equal(tickets.parseVnd('100.000'), 100000);
    assert.equal(tickets.parseVnd(' 100,000 VND '), 100000);
    assert.equal(tickets.parseVnd('100000đ'), 100000);
    assert.equal(tickets.parseVnd('abc'), null);
    assert.equal(tickets.parseVnd('0'), null);
    assert.equal(tickets.parseVnd(''), null);
    assert.equal(tickets.KINDS.sponsor.label, 'Tài trợ');
    assert.equal(tickets.KINDS.sponsor.staffLabel, 'Nhân viên tiếp nhận tài trợ');
    assert.equal(tickets.KINDS.support.staffLabel, 'Nhân viên hỗ trợ');
    assert.equal(tickets.FORUM_NAME, 'TICKET HỖ TRỢ');
    assert.deepEqual(tickets.FORUM_TAGS, ['Nhận Thưởng', 'Tặng Quà']);
    assert.equal(tickets.ARCHIVE_FORUM_NAME, 'LƯU TRỮ TICKET');
    assert.equal(tickets.archivePostName('reward', 8, 'Huy Pham'), 'archive-nhan-thuong-0008 - Huy Pham');
    assert.equal(tickets.archivePostName('sponsor', 3, '  Huy   Pham '), 'archive-tai-tro-0003 - Huy Pham');
    assert.equal(tickets.archivePostName('support', 1, ''), 'archive-ho-tro-0001 - Thành viên');
    assert.equal(tickets.archivePostName('reward', 8, 'x'.repeat(200)).length, 100);
    assert.equal(tickets.tagOf('reward'), 'Nhận Thưởng');
    assert.equal(tickets.tagOf('sponsor'), 'Tặng Quà');
    assert.equal(tickets.tagOf('support'), null);
    assert.equal(tickets.forumTagName('sponsor'), 'Tặng Quà');
    assert.equal(tickets.postName(8, 'Huy Pham'), '0008 - Huy Pham');
    assert.equal(tickets.postName(1, '  Huy   Pham '), '0001 - Huy Pham');
    assert.equal(tickets.postName(12345, 'Huy Pham'), '12345 - Huy Pham');
    assert.equal(tickets.postName(8, ''), '0008 - Thành viên');
    assert.equal(tickets.postName(8, null), '0008 - Thành viên');
    assert.equal(tickets.postName(8, 'x'.repeat(200)).length, 100);
    assert.equal(tickets.staffLabelOf({}, 'reward'), 'Nhân viên ẩn danh');
    assert.equal(tickets.staffLabelOf(null, 'support'), 'Nhân viên hỗ trợ');
    assert.equal(tickets.staffLabelOf({ ticketStaffName: '  Tổng đài  ' }, 'sponsor'), 'Tổng đài');
    assert.equal(tickets.staffLabelOf({ ticketStaffName: '   ' }, 'reward'), 'Nhân viên ẩn danh');
    assert.deepEqual(tickets.staffRoleIds({ ticketStaffRoleIds: ['r-b', 'r-a', 'r-b'], adminRoleIds: ['r-a', 'r-c'] }), ['r-b', 'r-a', 'r-c']);
    assert.deepEqual(tickets.staffRoleIds({}), []);
    assert.deepEqual(tickets.staffRoleIds(null), []);
  });

  it('per-guild numbering, one open ticket per creator, close then reopen, per-guild isolation', async () => {
    const a = await tickets.createTicket({ guildId: G, kind: 'reward', creatorId: CREATOR });
    assert.deepEqual([a.no, a.kind, a.status, a.creatorId], [1, 'reward', 'open', CREATOR]);
    const b = await tickets.createTicket({ guildId: G, kind: 'support', creatorId: CREATOR2 });
    assert.equal(b.no, 2);
    await assert.rejects(tickets.createTicket({ guildId: G, kind: 'sponsor', creatorId: CREATOR }), (err) => db.isUniqueViolation(err));
    assert.equal((await tickets.getOpenByCreator(G, CREATOR)).id, a.id);
    const other = await tickets.createTicket({ guildId: G2, kind: 'reward', creatorId: CREATOR });
    assert.equal(other.no, 1, 'each guild has its own counter');
    assert.equal(await tickets.getOpenByCreator(G2, CREATOR2), null);
    await tickets.closeTicket(G, a.id, STAFF);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR), null);
    const again = await tickets.createTicket({ guildId: G, kind: 'reward', creatorId: CREATOR });
    assert.equal(again.no, 3);
    assert.equal(await tickets.get(G, again.id) !== null, true);
    assert.equal(await tickets.get(G2, a.id), null, 'ids are scoped to their guild');
  });

  it('setChannel, confirm is creator-only and idempotent, close is open->closed only, delete cleans up', async () => {
    const t = await tickets.createTicket({ guildId: G, kind: 'sponsor', creatorId: CREATOR });
    const linked = await tickets.setChannel(G, t.id, 'chan-1', 'msg-1');
    assert.deepEqual([linked.channelId, linked.messageId, linked.forumPostId], ['chan-1', 'msg-1', null]);
    const withPost = await tickets.setForumPost(G, t.id, 'post-1');
    assert.equal(withPost.forumPostId, 'post-1');
    assert.equal(await tickets.confirmTicket(G, t.id, CREATOR2), null);
    assert.equal(await tickets.confirmTicket(G, t.id, RANDOM), null);
    const confirmed = await tickets.confirmTicket(G, t.id, CREATOR);
    assert.ok(confirmed.confirmedAt);
    const again = await tickets.confirmTicket(G, t.id, CREATOR);
    assert.equal(new Date(again.confirmedAt).getTime(), new Date(confirmed.confirmedAt).getTime());
    const closed = await tickets.closeTicket(G, t.id, ADMIN, 250000);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.amountVnd, 250000);
    assert.equal(closed.closedBy, ADMIN);
    assert.ok(closed.closedAt);
    assert.equal(await tickets.closeTicket(G, t.id, ADMIN), null, 'closing twice is a no-op');
    assert.equal(await tickets.confirmTicket(G, t.id, CREATOR), null, 'a closed ticket cannot be confirmed');
    await tickets.deleteTicket(G, t.id);
    assert.equal(await tickets.get(G, t.id), null);
  });

  it('schema: the tickets table, its indexes and guilds.ticket_seq exist; re-running ensureSchema is safe', async () => {
    assert.equal(await db.ensureSchema(), false);
    const cols = (await db.q("select column_name from information_schema.columns where table_name = 'tickets'")).map((r) => r.column_name);
    for (const name of ['id', 'guild_id', 'no', 'kind', 'status', 'channel_id', 'message_id', 'forum_post_id', 'creator_id', 'created_at', 'confirmed_at', 'amount_vnd', 'closed_at', 'closed_by']) assert.ok(cols.includes(name), name);
    const gcols = (await db.q("select column_name from information_schema.columns where table_name = 'guilds'")).map((r) => r.column_name);
    assert.ok(gcols.includes('ticket_seq'));
    const idx = (await db.q("select indexname from pg_indexes where tablename = 'tickets'")).map((r) => r.indexname);
    assert.ok(idx.includes('tickets_one_open') && idx.includes('tickets_guild_status'));
  });
});

// ---------- UI ----------

describe('ticket UI', () => {
  it('the public board: exact instructions, warning and the three coloured buttons', () => {
    const v2 = assertV2Message(buildTicketBoard());
    assert.match(v2.text, /HƯỚNG DẪN/);
    assert.match(v2.text, /Bạn muốn nhận thưởng, vui lòng nhấn \*\*Nhận thưởng\*\*/);
    assert.match(v2.text, /Bạn muốn tài trợ cho bang, vui lòng nhấn \*\*Tài trợ\*\*/);
    assert.match(v2.text, /Nếu cần hỗ trợ vui lòng nhấn \*\*Hỗ trợ\*\*/);
    assert.match(v2.text, /LƯU Ý QUAN TRỌNG/);
    assert.match(v2.text, /Chỉ tạo ticket khi thật sự cần thiết/);
    assert.deepEqual(v2.buttons.map((b) => [b.custom_id, b.label, b.style]), [
      ['ticket:new:reward', 'Nhận thưởng', 3], // Success
      ['ticket:new:sponsor', 'Tài trợ', 4], // Danger
      ['ticket:new:support', 'Hỗ trợ', 1], // Primary
    ]);
  });

  it('the channel panel: open / confirmed / closed states and their buttons', () => {
    const t = { id: '0123456789abcdef01234567', no: 1, kind: 'reward', status: 'open', creatorId: CREATOR, createdAt: new Date('2026-12-30T10:00:00Z') };
    const open = assertV2Message(buildTicketChannelPanel(t));
    assert.match(open.text, /Ticket #0001 · Nhận thưởng/);
    assert.ok(open.text.includes(`<@${CREATOR}>`));
    assert.match(open.text, /ID game \+ tên nhân vật \(ING\) \+ phần thưởng cần nhận/);
    assert.deepEqual(open.buttons.map((b) => [b.custom_id, b.label, b.style]), [
      [`ticket:confirm:${t.id}`, '✅ Đã nhận được', 3],
      [`ticket:say:${t.id}`, '💬 Nhắn ẩn danh', 2],
      [`ticket:close:${t.id}`, '🔒 Đóng ticket #0001', 4],
    ]);
    const confirmed = assertV2Message(buildTicketChannelPanel({ ...t, confirmedAt: new Date('2026-12-30T10:05:00Z') }));
    assert.match(confirmed.text, /Người tạo đã xác nhận nhận được/);
    assert.equal(confirmed.buttons.find((b) => b.custom_id.startsWith('ticket:confirm')).disabled, true);
    const closed = assertV2Message(buildTicketChannelPanel({ ...t, status: 'closed', confirmedAt: new Date('2026-12-30T10:05:00Z'), closedAt: new Date('2026-12-30T10:10:00Z'), closedBy: STAFF }));
    assert.equal(closed.buttons.length, 0, 'no active buttons on an archived ticket');
    assert.match(closed.text, /Ticket đã đóng/);
    assert.match(closed.text, /Đóng lúc/);

    const sponsor = { id: '0123456789abcdef01234567', no: 2, kind: 'sponsor', status: 'open', creatorId: CREATOR, createdAt: new Date('2026-12-30T10:00:00Z') };
    const spOpen = assertV2Message(buildTicketChannelPanel(sponsor));
    assert.match(spOpen.text, /ID game \+ tên nhân vật \(ING\) \+ số tiền muốn tài trợ/);
    assert.equal(spOpen.buttons.find((b) => b.custom_id.startsWith('ticket:confirm')).label, '✅ Đã tài trợ xong');
    const spConfirmed = assertV2Message(buildTicketChannelPanel({ ...sponsor, confirmedAt: new Date('2026-12-30T10:05:00Z') }));
    assert.match(spConfirmed.text, /Người tạo đã xác nhận đã tài trợ/);
    assert.match(spConfirmed.text, /Xác nhận đã tài trợ lúc/);
    const spClosed = assertV2Message(buildTicketChannelPanel({ ...sponsor, status: 'closed', amountVnd: 100000, closedAt: new Date('2026-12-30T10:10:00Z'), closedBy: STAFF }));
    assert.match(spClosed.text, /Đã tài trợ: 100\.000 VND/);
  });

  it('the staff-only forum record post: open/confirmed/closed states, thread link, no buttons', () => {
    const t = { id: '0123456789abcdef01234567', no: 8, kind: 'reward', status: 'open', creatorId: CREATOR, createdAt: new Date('2026-12-30T10:00:00Z'), channelId: 'thread-1' };
    const open = assertV2Message(buildTicketForumRecord(t));
    assert.equal(open.buttons.length, 0, 'the record post has no controls');
    assert.match(open.text, /Ticket #0008 · Nhận thưởng/);
    assert.ok(open.text.includes(`<@${CREATOR}>`));
    assert.match(open.text, /Thread trao đổi: <#thread-1>/);
    assert.match(open.text, /Chỉ nhân viên \/ quản lý xem được bài post này/);
    const confirmed = assertV2Message(buildTicketForumRecord({ ...t, confirmedAt: new Date('2026-12-30T10:05:00Z') }));
    assert.match(confirmed.text, /Người tạo đã xác nhận nhận được/);
    const closed = assertV2Message(
      buildTicketForumRecord({ ...t, status: 'closed', kind: 'sponsor', amountVnd: 100000, closedAt: new Date('2026-12-30T10:10:00Z'), closedBy: STAFF, channelId: 'thread-1' })
    );
    assert.match(closed.text, /Đã tài trợ: 100\.000 VND/);
    assert.match(closed.text, /Thread trao đổi: <#thread-1>/);
    assert.match(closed.text, /Bài post được giữ lại trong kênh TICKET HỖ TRỢ/);
    assert.equal(closed.buttons.length, 0);
    const archived = assertV2Message(buildTicketForumRecord({ ...t, status: 'closed', closedAt: new Date('2026-12-30T10:10:00Z'), closedBy: STAFF, channelId: 'thread-1' }, { archivePostId: 'post-9' }));
    assert.match(archived.text, /Hội thoại lưu trữ: <#post-9>/);
    assert.ok(!archived.text.includes('<#thread-1>'), 'the deleted thread is no longer linked');
  });

  it('the archive post: header facts, whole conversation, anonymous staff replies verbatim, attachments re-uploaded, packed under 2000 chars', () => {
    const t = {
      id: '0123456789abcdef01234567',
      no: 8,
      kind: 'sponsor',
      status: 'closed',
      creatorId: CREATOR,
      createdAt: new Date('2026-12-30T10:00:00Z'),
      confirmedAt: new Date('2026-12-30T10:05:00Z'),
      amountVnd: 250000,
      closedAt: new Date('2026-12-30T10:10:00Z'),
      closedBy: STAFF,
      messageId: 'msg-panel',
      channelId: 'thread-1',
    };
    const msgs = [
      { id: 'm1', type: 0, createdTimestamp: 1767000050000, content: 'ID game: A1', author: { id: CREATOR, username: 'u' }, member: { displayName: 'Huy Pham' }, attachments: new Map([['att1', { url: 'https://cdn.example/a.png', name: 'a.png' }]]) },
      { id: 'msg-panel', type: 0, createdTimestamp: 1767000000000, content: 'panel message', author: { id: BOT } },
      { id: 'm2', type: 0, createdTimestamp: 1767000100000, content: '🎁 **Nhân viên tiếp nhận tài trợ:**\nĐã nhận 250.000 VND', author: { id: BOT } },
      { id: 'm3', type: 6, createdTimestamp: 1767000110000, content: 'pinned', author: { id: BOT } },
      { id: 'm4', type: 0, createdTimestamp: 1767000200000, content: 'Cảm ơn', author: { id: CREATOR }, member: { displayName: 'Huy Pham' } },
    ];
    const { chunks } = buildTicketArchive(t, msgs, { botId: BOT });
    assert.equal(chunks.length, 1);
    const md = chunks[0].content;
    assert.match(md, /## 🤝 archive-tai-tro-0008 · Tài trợ/);
    assert.ok(md.includes(`Chủ ticket: <@${CREATOR}>`));
    assert.match(md, /Đã tài trợ: 250\.000 VND/);
    assert.match(md, new RegExp(`Đóng lúc: .* bởi <@${STAFF}>`));
    assert.match(md, /\*\*💬 Hội thoại\*\*/);
    assert.match(md, /\*\*Huy Pham\*\*: ID game: A1/);
    assert.match(md, /📎 \[a\.png\]\(https:\/\/cdn\.example\/a\.png\)/);
    assert.match(md, /🎁 \*\*Nhân viên tiếp nhận tài trợ:\*\*\nĐã nhận 250\.000 VND/);
    assert.match(md, /\*\*Huy Pham\*\*: Cảm ơn/);
    assert.ok(!md.includes('panel message'), 'the control panel message is skipped');
    assert.ok(!md.includes('pinned'), 'system messages are skipped');
    assert.ok(md.indexOf('ID game: A1') < md.indexOf('Đã nhận 250.000 VND'), 'messages are oldest first');
    assert.deepEqual(chunks[0].files, [{ attachment: 'https://cdn.example/a.png', name: 'a.png' }]);

    const empty = buildTicketArchive(t, []).chunks;
    assert.equal(empty.length, 1);
    assert.match(empty[0].content, /Không có tin nhắn nào trong thread/);

    const many = Array.from({ length: 60 }, (_, i) => ({ id: `x${i}`, type: 0, createdTimestamp: 1767000000000 + i, content: `${i} ${'a'.repeat(100)}`, author: { id: CREATOR }, member: { displayName: 'Huy Pham' } }));
    const multi = buildTicketArchive(t, many).chunks;
    assert.ok(multi.length > 1);
    for (const c of multi) {
      assert.ok(c.content.length <= 2000);
      assert.ok(c.content.length > 0);
    }
    const long = buildTicketArchive(t, [{ id: 'long', type: 0, createdTimestamp: 1767000000000, content: 'z'.repeat(4500), author: { id: CREATOR }, member: { displayName: 'Huy' } }]).chunks;
    assert.ok(long.length >= 3);
    for (const c of long) assert.ok(c.content.length <= 2000);
  });

  it('the anonymous reply modal is valid and names no manager', () => {
    const t = { id: '0123456789abcdef01234567', no: 1, kind: 'support', status: 'open', creatorId: CREATOR, createdAt: new Date() };
    const m = assertModal(buildSayModal(t));
    assert.equal(m.custom_id, `ticket:sayModal:${t.id}`);
    assert.match(m.title, /Nhắn ẩn danh · Ticket #0001/);
    assert.equal(m.components[0].component.custom_id, 'text');
    assert.equal(m.components[0].component.style, TextInputStyle.Paragraph);
    assert.equal(m.components[0].component.max_length, 1500);
    assert.match(m.components[0].description, /Nhân viên hỗ trợ/);
    assert.match(m.components[0].description, /không thấy tên quản lý/);

    const sp = assertModal(buildSayModal({ ...t, kind: 'sponsor' }));
    assert.match(sp.components[0].description, /Nhân viên tiếp nhận tài trợ/);

    const rw = assertModal(buildSayModal({ ...t, kind: 'reward' }));
    assert.match(rw.components[0].description, /Nhân viên ẩn danh/);
    assert.ok(!rw.components[0].description.includes('Nhân viên nhận thưởng'));

    const custom = assertModal(buildSayModal({ ...t, kind: 'reward' }, { ticketStaffName: 'Tổng đài' }));
    assert.match(custom.components[0].description, /Bot gửi dưới tên "Tổng đài"/);
  });

  it('the staff-name modal is prefilled with the custom name only and passes the limits', () => {
    const empty = assertModal(buildStaffNameModal(CFG()));
    assert.equal(empty.custom_id, 'setup:tknameModal');
    assert.equal(empty.components[0].component.custom_id, 'name');
    assert.equal(empty.components[0].component.style, TextInputStyle.Short);
    assert.equal(empty.components[0].component.required, false);
    assert.equal(empty.components[0].component.max_length, 40);
    assert.equal(empty.components[0].component.value, undefined);
    assert.match(empty.components[0].description, /Nhân viên ẩn danh/);

    const custom = assertModal(buildStaffNameModal({ ...CFG(), ticketStaffName: 'Gamblers' }));
    assert.equal(custom.components[0].component.value, 'Gamblers');
  });

  it('the sponsor close modal asks for the amount the staff received', () => {
    const t = { id: '0123456789abcdef01234567', no: 2, kind: 'sponsor', status: 'open', creatorId: CREATOR, createdAt: new Date() };
    const m = assertModal(buildCloseModal(t));
    assert.equal(m.custom_id, `ticket:closeModal:${t.id}`);
    assert.equal(m.title, 'Đóng ticket #0002 · Tài trợ');
    assert.equal(m.components[0].label, 'Số tiền đã nhận (VND)');
    assert.equal(m.components[0].component.custom_id, 'amount');
    assert.equal(m.components[0].component.style, TextInputStyle.Short);
    assert.equal(m.components[0].component.required, true);
    assert.equal(m.components[0].component.max_length, 15);
  });
});

// ---------- /setup screens + handler ----------

describe('ticket setup in /setup', () => {
  it('the 🧩 feature screen offers 🎁 Cấu hình ticket only while the feature is on; the ticket screen has 4 rows (thread + forum post + archive forum)', () => {
    const off = assertMessage(buildSetupView({ ...CFG(), features: { ...NEW_GUILD_DEFAULTS, tickets: false } }, null, { view: 'feat' }));
    assert.ok(!off.customIds.has('setup:tkview'));
    const on = assertMessage(buildSetupView(CFG(), null, { view: 'feat' }));
    assert.deepEqual(on.rows[1].components.map((c) => c.custom_id), ['setup:tkview', 'setup:main']);
    const v = buildSetupView(
      {
        ...CFG(),
        announceChannelId: 'c-ann',
        ticketChannelId: 'c-panel',
        ticketForumChannelId: 'c-forum',
        ticketArchiveForumChannelId: 'c-archive',
        ticketArchiveCategoryId: 'cat-arch',
        ticketStaffRoleIds: ['r-staff'],
        adminRoleIds: ['r-admin'],
      },
      'ghi chú',
      { view: 'ticket' }
    );
    const { rows } = assertMessage(v);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.slice(0, 2).map((r) => r.components[0].custom_id), ['setup:tkchan', 'setup:tkroles']);
    assert.equal(rows[1].components[0].max_values, 10);
    assert.deepEqual(rows[2].components.map((c) => c.custom_id), ['setup:tkpost', 'setup:tkforum', 'setup:tknotice', 'setup:tkname']);
    assert.deepEqual(rows[3].components.map((c) => c.custom_id), ['setup:tkarchive', 'setup:tkthanks', 'setup:tkback']);
    assert.match(v.content, /<#c-panel>/);
    assert.match(v.content, /<#c-forum>/);
    assert.match(v.content, /<#c-archive>/);
    assert.match(v.content, /<@&r-staff>/);
    assert.match(v.content, /<@&r-admin>/);
    assert.match(v.content, /ghi chú/);
    assert.match(v.content, /thread riêng tư/);
    assert.match(v.content, /khoá \+ lưu trữ/);
    assert.match(v.content, /bài post trong kênh forum TICKET HỖ TRỢ/);
    assert.match(v.content, /0008 - Huy Pham/);
    assert.match(v.content, /tag Nhận Thưởng \(nhận thưởng\), Tặng Quà \(tài trợ\)/);
    assert.ok(!v.content.includes('cat-arch'), 'category selects are gone: threads are archived in place');
    assert.ok(!assertMessage(v).customIds.has('setup:tkcat') && !assertMessage(v).customIds.has('setup:tkarch'));
    const fallback = buildSetupView({ ...CFG(), announceChannelId: 'c-ann' }, null, { view: 'ticket' });
    assert.match(fallback.content, /dùng kênh thông báo/);
    assert.match(fallback.content, /dùng kênh thông báo chung/);
    assert.match(fallback.content, /Kênh TICKET HỖ TRỢ: _chưa có_/);
    assert.match(fallback.content, /Kênh lưu trữ ticket: _chưa có_/);
    assert.ok(!fallback.content.includes('Nhóm kênh'));

    const notice = buildSetupView({ ...CFG(), ticketNoticeChannelId: 'c-notice' }, null, { view: 'ticketNotice' });
    const noticeMsg = assertMessage(notice);
    assert.equal(noticeMsg.rows.length, 2);
    assert.equal(noticeMsg.rows[0].components[0].custom_id, 'setup:tknoticechan');
    assert.deepEqual(noticeMsg.rows[1].components.map((c) => c.custom_id), ['setup:tknoticeback']);
    assert.match(notice.content, /<#c-notice>/);
    const noticeFallback = buildSetupView({ ...CFG(), announceChannelId: 'c-ann' }, null, { view: 'ticketNotice' });
    assert.match(noticeFallback.content, /dùng kênh thông báo chung/);

    assert.match(fallback.content, /Kênh cảm ơn tặng quà: _chưa chọn_/);
    const thanks = buildSetupView({ ...CFG(), ticketThanksChannelId: 'c-thanks' }, null, { view: 'ticketThanks' });
    const thanksMsg = assertMessage(thanks);
    assert.equal(thanksMsg.rows.length, 2);
    assert.equal(thanksMsg.rows[0].components[0].custom_id, 'setup:tkthankschan');
    assert.deepEqual(thanksMsg.rows[1].components.map((c) => c.custom_id), ['setup:tkthanksback']);
    assert.match(thanks.content, /Kênh cảm ơn tặng quà: <#c-thanks>/);
    assert.match(thanks.content, /tag người tặng quà/);
    const thanksFallback = buildSetupView(CFG(), null, { view: 'ticketThanks' });
    assert.match(thanksFallback.content, /Kênh cảm ơn tặng quà: _chưa chọn_/);
    assert.match(thanksFallback.content, /không đăng lời cảm ơn/);
  });

  it('saving the ticket fields and posting the board through the /setup handler', async () => {
    await seed();
    const w = world();
    const panel = w.addChannel('c-panel');
    const log = [];
    const carry = { view: null };
    const i = {
      customId: 'setup:tkchan',
      guild: { id: G, channels: { cache: w.guild.channels.cache } },
      guildId: G,
      client: w.client,
      user: { id: 'a1' },
      member: { roles: [], permissions: MANAGE },
      memberPermissions: MANAGE,
      values: ['c-panel'],
      deferUpdate: async () => log.push(['deferUpdate']),
      editReply: async (o) => {
        carry.view = o;
        log.push(['editReply', o]);
      },
      followUp: async (o) => log.push(['followUp', o]),
    };
    const realSetup = require('../src/bot/interactions/setup').handle;
    await realSetup(i, ['setup', 'tkchan']);
    let saved = await guildConfigService.getConfig(G, { fresh: true });
    assert.equal(saved.ticketChannelId, 'c-panel');
    assert.ok(assertMessage(carry.view).customIds.has('setup:tkpost'));
    i.values = ['cat-new'];
    await realSetup(i, ['setup', 'tkcat']);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketCategoryId, undefined, 'the category select is retired: nothing is saved');
    i.values = ['r-s1', 'r-s2', 'r-s1'];
    await realSetup(i, ['setup', 'tkroles']);
    assert.deepEqual((await guildConfigService.getConfig(G, { fresh: true })).ticketStaffRoleIds, ['r-s1', 'r-s2']);
    await realSetup(i, ['setup', 'tknotice']);
    assert.ok(assertMessage(carry.view).customIds.has('setup:tknoticechan'));
    i.values = ['c-notice'];
    await realSetup(i, ['setup', 'tknoticechan']);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketNoticeChannelId, 'c-notice');
    assert.match(carry.view.content, /<#c-notice>/);
    await realSetup(i, ['setup', 'tknoticeback']);
    assert.ok(assertMessage(carry.view).customIds.has('setup:tkpost'));
    await realSetup(i, ['setup', 'tkthanks']);
    assert.ok(assertMessage(carry.view).customIds.has('setup:tkthankschan'));
    i.values = ['c-thanks'];
    await realSetup(i, ['setup', 'tkthankschan']);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketThanksChannelId, 'c-thanks');
    assert.match(carry.view.content, /<#c-thanks>/);
    await realSetup(i, ['setup', 'tkthanksback']);
    assert.ok(assertMessage(carry.view).customIds.has('setup:tkpost'));
    i.values = [];
    await realSetup(i, ['setup', 'tkpost']);
    assert.equal(panel.sent.length, 1);
    assertV2Message(panel.sent[0], { forCreate: true });
    assert.match(carry.view.content, /Đã đăng bảng ticket ở <#c-panel>/);
    assert.match(carry.view.content, /Đã cấp quyền Quản lý thread/);
    assert.deepEqual(panel.permEdits.map((e) => e.id), ['r-s1', 'r-s2', 'r-admin']);
    for (const e of panel.permEdits) {
      assert.equal(e.opts.type, OverwriteType.Role);
      assert.equal(e.options.ManageThreads, true);
      assert.equal(e.options.SendMessagesInThreads, true);
      assert.equal(e.options.ViewChannel, true);
    }
    saved = await guildConfigService.getConfig(G, { fresh: true });
    assert.equal(saved.ticketPanelChannelId, 'c-panel');
    assert.equal(saved.ticketPanelMessageId, 'm-1');
    i.values = [];
    await realSetup(i, ['setup', 'tkpost']);
    assert.equal(panel.sent.length, 1, 'a second post edits the stored message');
    assert.equal(panel.edited.length, 1);
    assert.match(carry.view.content, /Đã làm mới bảng ticket ở <#c-panel>/);
    await realSetup(i, ['setup', 'tkback']);
    assert.ok(assertMessage(carry.view).customIds.has('setup:features'));
  });

  it('✏️ Tên nhân viên ẩn danh: only managers open the modal; submitting saves the name, empty resets to the default', async () => {
    await seed();
    await assert.rejects(updateConfig(G, { ticketStaffName: 'x'.repeat(41) }), /ticketStaffName/);
    const realSetup = require('../src/bot/interactions/setup').handle;
    const make = (perms, fields) => {
      const log = { modals: [], replies: [], edits: [], follows: [], deferred: 0 };
      return {
        log,
        i: {
          customId: 'setup:tkname',
          guild: { id: G },
          guildId: G,
          client: null,
          user: { id: 'a1' },
          member: { roles: [], permissions: perms },
          memberPermissions: perms,
          values: [],
          fields,
          deferUpdate: async () => (log.deferred += 1),
          editReply: async (o) => log.edits.push(o),
          followUp: async (o) => log.follows.push(o),
          reply: async (o) => log.replies.push(o),
          showModal: async (m) => log.modals.push(m),
        },
      };
    };
    const denied = make(NO);
    await realSetup(denied.i, ['setup', 'tkname']);
    assert.equal(denied.log.replies[0].content, NO_PERMISSION);
    assert.equal(denied.log.modals.length, 0);
    assert.equal(denied.log.deferred, 0);

    const open = make(MANAGE);
    await realSetup(open.i, ['setup', 'tkname']);
    const modal = assertModal(open.log.modals[0]);
    assert.equal(modal.custom_id, 'setup:tknameModal');
    assert.equal(modal.components[0].component.value, undefined);

    const submit = make(MANAGE, { getTextInputValue: () => '  Tổng   đài  ' });
    await realSetup(submit.i, ['setup', 'tknameModal']);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketStaffName, 'Tổng đài');
    assert.match(submit.log.edits.at(-1).content, /Tổng đài/);
    assert.ok(assertMessage(submit.log.edits.at(-1)).customIds.has('setup:tkpost'));

    const reopen = make(MANAGE);
    await realSetup(reopen.i, ['setup', 'tkname']);
    assert.equal(assertModal(reopen.log.modals[0]).components[0].component.value, 'Tổng đài');

    const clear = make(MANAGE, { getTextInputValue: () => '   ' });
    await realSetup(clear.i, ['setup', 'tknameModal']);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketStaffName, null);
    assert.match(clear.log.edits.at(-1).content, /mặc định/);
  });

  it('the 🎁 screen checks the bot thread/forum permissions, Manage Channels and Manage Roles for staff access', async () => {
    const { setupView } = require('../src/bot/interactions/setup');
    const view = (bits, guild = { id: G, members: { me: { permissions: { has: (flag) => bits.includes(flag) } } } }) =>
      setupView({ guild }, CFG(), null, 'ticket');
    const none = await view([]);
    assertMessage(none);
    assert.match(none.content, /⚠️ Bot thiếu quyền \*\*Tạo thread riêng tư\*\*, \*\*Tạo bài post \(forum\)\*\*, \*\*Gửi tin nhắn trong thread\*\*, \*\*Quản lý thread\*\*/);
    assert.match(none.content, /⚠️ Bot thiếu quyền \*\*Quản lý kênh\*\*/);
    assert.match(none.content, /⚠️ Bot thiếu quyền \*\*Quản lý role\*\*/);
    assert.match(none.content, /cấp tay Xem kênh, Gửi tin nhắn trong thread, Quản lý thread/);
    const partial = await view([PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.ManageRoles]);
    assertMessage(partial);
    assert.match(partial.content, /Bot thiếu quyền \*\*Quản lý thread\*\*/);
    assert.match(partial.content, /Bot thiếu quyền \*\*Quản lý kênh\*\*/);
    assert.match(partial.content, /✅ Bot có quyền Quản lý role/);
    const full = await view([
      PermissionFlagsBits.CreatePrivateThreads,
      PermissionFlagsBits.CreatePublicThreads,
      PermissionFlagsBits.SendMessagesInThreads,
      PermissionFlagsBits.ManageThreads,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.ManageRoles,
    ]);
    assertMessage(full);
    assert.match(full.content, /✅ Bot có quyền Tạo thread riêng tư, Tạo bài post \(forum\), Gửi tin nhắn trong thread, Quản lý thread/);
    assert.match(full.content, /✅ Bot có quyền Quản lý kênh/);
    assert.match(full.content, /✅ Bot có quyền Quản lý role/);
    const noBot = await view([], null);
    assertMessage(noBot);
    assert.match(noBot.content, /Bot chưa có trong server/);
  });

  it('📰 Kênh TICKET HỖ TRỢ creates the forum channel with 2 tags and staff-only overwrites, then adopts it', async () => {
    await seed();
    const w = world();
    w.addChannel('c-announce');
    const createdOpts = [];
    const guild = {
      id: G,
      roles: { everyone: { id: G } },
      channels: {
        cache: w.guild.channels.cache,
        create: async (opts) => {
          createdOpts.push(opts);
          return w.addChannel('c-new', {
            name: opts.name,
            type: opts.type,
            availableTags: opts.availableTags.map((t, i) => ({ id: `new-tag-${i + 1}`, name: t.name })),
          });
        },
      },
    };
    const carry = { view: null };
    const i = {
      customId: 'setup:tkforum',
      guild,
      guildId: G,
      client: w.client,
      user: { id: 'a1' },
      member: { roles: [], permissions: MANAGE },
      memberPermissions: MANAGE,
      values: [],
      deferUpdate: async () => {},
      editReply: async (o) => {
        carry.view = o;
      },
      followUp: async () => {},
    };
    const realSetup = require('../src/bot/interactions/setup').handle;
    await realSetup(i, ['setup', 'tkforum']);
    assert.equal(createdOpts.length, 1);
    const opts = createdOpts[0];
    assert.equal(opts.name, 'TICKET HỖ TRỢ');
    assert.equal(opts.type, ChannelType.GuildForum);
    assert.deepEqual(opts.availableTags, [{ name: 'Nhận Thưởng' }, { name: 'Tặng Quà' }]);
    const everyone = opts.permissionOverwrites.find((o) => o.id === G);
    assert.equal(everyone.type, OverwriteType.Role);
    assert.deepEqual(everyone.deny, [PermissionFlagsBits.ViewChannel]);
    for (const rid of ['r-staff', 'r-admin']) {
      const o = opts.permissionOverwrites.find((x) => x.id === rid);
      assert.equal(o.type, OverwriteType.Role);
      assert.ok(o.allow.includes(PermissionFlagsBits.ViewChannel) && o.allow.includes(PermissionFlagsBits.ManageThreads));
    }
    const bot = opts.permissionOverwrites.find((o) => o.id === BOT);
    assert.equal(bot.type, OverwriteType.Member);
    assert.ok(bot.allow.includes(PermissionFlagsBits.ManageChannels) && bot.allow.includes(PermissionFlagsBits.ViewChannel));
    let saved = await guildConfigService.getConfig(G, { fresh: true });
    assert.equal(saved.ticketForumChannelId, 'c-new');
    assert.match(carry.view.content, /Đã tạo kênh forum \*\*TICKET HỖ TRỢ\*\*/);
    assert.match(carry.view.content, /<#c-new>/);
    assert.match(carry.view.content, /Đã cấp quyền xem kênh TICKET HỖ TRỢ/);
    assert.ok(assertMessage(carry.view).customIds.has('setup:tkpost'));

    const forum = w.channels.get('c-new');
    assert.deepEqual(forum.permEdits.map((e) => e.id), ['r-staff', 'r-admin']);
    i.values = [];
    await realSetup(i, ['setup', 'tkforum']);
    assert.equal(createdOpts.length, 1, 'a second press adopts the saved forum instead of creating another');
    assert.match(carry.view.content, /Dùng kênh forum \*\*TICKET HỖ TRỢ\*\*/);
    saved = await guildConfigService.getConfig(G, { fresh: true });
    assert.equal(saved.ticketForumChannelId, 'c-new');
  });

  it('📰 adopts an existing TICKET HỖ TRỢ forum (hyphenated name) and fills in the missing tag', async () => {
    await seed();
    const w = world();
    const existing = w.addChannel('c-old', {
      name: 'ticket-hỗ-trợ',
      type: ChannelType.GuildForum,
      availableTags: [{ id: 'tag-old', name: 'nhận thưởng' }],
    });
    const guild = {
      id: G,
      roles: { everyone: { id: G } },
      channels: {
        cache: w.guild.channels.cache,
        create: async () => {
          throw new Error('should not create a channel');
        },
      },
    };
    const carry = { view: null };
    const i = {
      customId: 'setup:tkforum',
      guild,
      guildId: G,
      client: w.client,
      user: { id: 'a1' },
      member: { roles: [], permissions: MANAGE },
      memberPermissions: MANAGE,
      values: [],
      deferUpdate: async () => {},
      editReply: async (o) => {
        carry.view = o;
      },
      followUp: async () => {},
    };
    await require('../src/bot/interactions/setup').handle(i, ['setup', 'tkforum']);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketForumChannelId, 'c-old');
    assert.equal(existing.edits.length, 1);
    assert.deepEqual(existing.edits[0].availableTags, [{ id: 'tag-old', name: 'nhận thưởng' }, { name: 'Tặng Quà' }]);
    assert.ok(existing.availableTags.some((t) => t.id === 'tag-old' && t.name === 'nhận thưởng'));
    assert.match(carry.view.content, /Dùng kênh forum \*\*TICKET HỖ TRỢ\*\*/);
  });

  it('📰 explains the missing Manage Channels permission when the forum channel cannot be created', async () => {
    await seed();
    const w = world();
    const guild = {
      id: G,
      roles: { everyone: { id: G } },
      channels: {
        cache: w.guild.channels.cache,
        create: async () => {
          throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
        },
      },
    };
    const carry = { view: null };
    const i = {
      customId: 'setup:tkforum',
      guild,
      guildId: G,
      client: w.client,
      user: { id: 'a1' },
      member: { roles: [], permissions: MANAGE },
      memberPermissions: MANAGE,
      values: [],
      deferUpdate: async () => {},
      editReply: async (o) => {
        carry.view = o;
      },
      followUp: async () => {},
    };
    await require('../src/bot/interactions/setup').handle(i, ['setup', 'tkforum']);
    assert.match(carry.view.content, /Không tạo được kênh forum TICKET HỖ TRỢ/);
    assert.match(carry.view.content, /Quản lý kênh/);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketForumChannelId, null);
  });

  it('🗂 Kênh lưu trữ ticket creates the staff-only LƯU TRỮ TICKET forum (no tags), saves it, then adopts a matching existing one', async () => {
    await seed();
    const w = world();
    w.addChannel('c-announce');
    const createdOpts = [];
    const guild = {
      id: G,
      roles: { everyone: { id: G } },
      channels: {
        cache: w.guild.channels.cache,
        create: async (opts) => {
          createdOpts.push(opts);
          return w.addChannel('c-new', { name: opts.name, type: opts.type, availableTags: opts.availableTags });
        },
      },
    };
    const carry = { view: null };
    const i = {
      customId: 'setup:tkarchive',
      guild,
      guildId: G,
      client: w.client,
      user: { id: 'a1' },
      member: { roles: [], permissions: MANAGE },
      memberPermissions: MANAGE,
      values: [],
      deferUpdate: async () => {},
      editReply: async (o) => {
        carry.view = o;
      },
      followUp: async () => {},
    };
    const realSetup = require('../src/bot/interactions/setup').handle;
    await realSetup(i, ['setup', 'tkarchive']);
    assert.equal(createdOpts.length, 1);
    const opts = createdOpts[0];
    assert.equal(opts.name, 'LƯU TRỮ TICKET');
    assert.equal(opts.type, ChannelType.GuildForum);
    assert.equal(opts.availableTags, undefined, 'the archive forum needs no tags');
    const everyone = opts.permissionOverwrites.find((o) => o.id === G);
    assert.deepEqual(everyone.deny, [PermissionFlagsBits.ViewChannel]);
    for (const rid of ['r-staff', 'r-admin']) {
      const o = opts.permissionOverwrites.find((x) => x.id === rid);
      assert.ok(o.allow.includes(PermissionFlagsBits.ViewChannel) && o.allow.includes(PermissionFlagsBits.ManageThreads));
    }
    assert.ok(opts.permissionOverwrites.find((o) => o.id === BOT).allow.includes(PermissionFlagsBits.ManageChannels));
    let saved = await guildConfigService.getConfig(G, { fresh: true });
    assert.equal(saved.ticketArchiveForumChannelId, 'c-new');
    assert.equal(saved.ticketForumChannelId, null, 'the record forum setting is untouched');
    assert.match(carry.view.content, /Đã tạo kênh forum \*\*LƯU TRỮ TICKET\*\*/);
    assert.match(carry.view.content, /<#c-new>/);
    assert.match(carry.view.content, /Đã cấp quyền xem kênh LƯU TRỮ TICKET/);
    assert.ok(assertMessage(carry.view).customIds.has('setup:tkarchive'));

    await realSetup(i, ['setup', 'tkarchive']);
    assert.equal(createdOpts.length, 1, 'a second press adopts the saved archive forum');
    assert.match(carry.view.content, /Dùng kênh forum \*\*LƯU TRỮ TICKET\*\*/);
    saved = await guildConfigService.getConfig(G, { fresh: true });
    assert.equal(saved.ticketArchiveForumChannelId, 'c-new');
    assert.equal(w.channels.get('c-new').edits.length, 0, 'no tag edit on the archive forum');
  });

  it('🗂 adopts an existing hyphenated LƯU TRỮ TICKET forum and explains the missing Manage Channels permission', async () => {
    await seed();
    const w = world();
    w.addChannel('c-old', { name: 'lưu-trữ-ticket', type: ChannelType.GuildForum });
    const make = (worldObj, create) => {
      const carry = { view: null };
      const guild = { id: G, roles: { everyone: { id: G } }, channels: { cache: worldObj.guild.channels.cache, create } };
      const i = {
        customId: 'setup:tkarchive',
        guild,
        guildId: G,
        client: worldObj.client,
        user: { id: 'a1' },
        member: { roles: [], permissions: MANAGE },
        memberPermissions: MANAGE,
        values: [],
        deferUpdate: async () => {},
        editReply: async (o) => {
          carry.view = o;
        },
        followUp: async () => {},
      };
      return { i, carry };
    };
    const realSetup = require('../src/bot/interactions/setup').handle;
    const adopt = make(w, async () => {
      throw new Error('should not create a channel');
    });
    await realSetup(adopt.i, ['setup', 'tkarchive']);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketArchiveForumChannelId, 'c-old');
    assert.match(adopt.carry.view.content, /Dùng kênh forum \*\*LƯU TRỮ TICKET\*\*/);

    await seed({ ticketArchiveForumChannelId: null });
    const fail = make(world(), async () => {
      throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
    });
    await realSetup(fail.i, ['setup', 'tkarchive']);
    assert.match(fail.carry.view.content, /Không tạo được kênh forum LƯU TRỮ TICKET/);
    assert.match(fail.carry.view.content, /Quản lý kênh/);
    assert.equal((await guildConfigService.getConfig(G, { fresh: true })).ticketArchiveForumChannelId, null);
  });

  it('📌 Đăng / làm mới bảng ticket also grants staff access to the configured TICKET HỖ TRỢ forum', async () => {
    await seed({ ticketChannelId: 'c-panel', ticketForumChannelId: 'c-forum' });
    const w = world();
    const panel = w.addChannel('c-panel');
    const forum = addForum(w);
    const carry = { view: null };
    const i = {
      customId: 'setup:tkpost',
      guild: { id: G, channels: { cache: w.guild.channels.cache } },
      guildId: G,
      client: w.client,
      user: { id: 'a1' },
      member: { roles: [], permissions: MANAGE },
      memberPermissions: MANAGE,
      values: [],
      deferUpdate: async () => {},
      editReply: async (o) => {
        carry.view = o;
      },
      followUp: async () => {},
    };
    await require('../src/bot/interactions/setup').handle(i, ['setup', 'tkpost']);
    assert.equal(panel.sent.length, 1);
    assert.match(carry.view.content, /Đã cấp quyền Quản lý thread/);
    assert.match(carry.view.content, /Đã cấp quyền xem kênh TICKET HỖ TRỢ/);
    assert.deepEqual(forum.permEdits.map((e) => e.id), ['r-staff', 'r-admin']);
    assert.equal(forum.permEdits[0].options.ViewChannel, true);
    assert.equal(forum.permEdits[0].options.ManageThreads, true);
  });
});

// ---------- opening a ticket ----------

describe('opening a ticket (ticket:new)', () => {
  it('creates a private thread in the panel channel plus a staff-only forum post titled "0001 - <creator>", stores ids, sends panels and answers ephemerally', async () => {
    await seed({ ticketForumChannelId: 'c-forum' });
    const w = world();
    const host = w.addChannel('c-announce');
    const forum = addForum(w);
    const { i, log } = interaction(w, { id: CREATOR, customId: 'ticket:new:reward' });
    await handler.handle(i, ['ticket', 'new', 'reward']);
    assert.equal(log.deferred.length, 1);
    assert.equal(log.deferred[0].flags, 64);
    assert.equal(w.created.length, 1);
    const { channel: thread, opts } = w.created[0];
    assert.equal(opts.name, 'nhan-thuong-0001');
    assert.equal(opts.type, ChannelType.PrivateThread);
    assert.equal(opts.invitable, false);
    assert.equal(opts.autoArchiveDuration, 10080);
    assert.deepEqual(thread.memberAdds, [CREATOR]);
    assert.equal(thread.archived, false);
    assert.equal(thread.sent.length, 1, 'the control panel is the first message of the thread');
    const panel = assertV2Message(thread.sent[0], { forCreate: true });
    const t = await tickets.getOpenByCreator(G, CREATOR);
    assert.equal(t.channelId, thread.id);
    assert.equal(t.messageId, 'm-1');
    assert.equal(t.forumPostId, 'post-1');
    assert.ok(panel.customIds.has(`ticket:confirm:${t.id}`) && panel.customIds.has(`ticket:say:${t.id}`) && panel.customIds.has(`ticket:close:${t.id}`));
    assert.deepEqual(host.permEdits.map((e) => e.id), ['r-staff', 'r-admin'], 'staff + admin roles are granted thread access on the host channel');
    for (const e of host.permEdits) {
      assert.equal(e.opts.type, OverwriteType.Role);
      assert.equal(e.options.ManageThreads, true);
      assert.equal(e.options.SendMessagesInThreads, true);
      assert.equal(e.options.ViewChannel, true);
      assert.equal(e.options.ReadMessageHistory, true);
    }
    assert.equal(w.forumPosts.length, 1);
    const { channel: post, opts: postOpts } = w.forumPosts[0];
    assert.equal(postOpts.name, '0001 - Name 100000000000000001');
    assert.equal(postOpts.autoArchiveDuration, 10080);
    assert.deepEqual(postOpts.appliedTags, ['tag-reward']);
    assert.equal(post.type, ChannelType.PublicThread);
    const record = assertV2Message(postOpts.message, { forCreate: true });
    assert.match(record.text, /Ticket #0001 · Nhận thưởng/);
    assert.match(record.text, new RegExp(`Thread trao đổi: <#${thread.id}>`));
    assert.equal(record.buttons.length, 0, 'the record post carries no controls');
    assert.deepEqual(forum.permEdits.map((e) => e.id), ['r-staff', 'r-admin'], 'staff + admin roles can read the forum channel');
    assert.match(log.edits.at(-1).content, /Đã tạo ticket #0001 \(Nhận thưởng\) tại <#thread-1>/);
    assert.match(log.edits.at(-1).content, /trong thread đó/);
    assert.deepEqual(log.edits.at(-1).allowedMentions, { parse: [] });
  });

  it('the forum post uses the Nhận Thưởng / Tặng Quà tag per kind, adds missing tags to the forum, and leaves support untagged', async () => {
    await seed({ ticketForumChannelId: 'c-forum' });
    const w = world();
    w.addChannel('c-announce');
    const forum = addForum(w, 'c-forum', []);
    const sponsor = interaction(w, { id: CREATOR, customId: 'ticket:new:sponsor' });
    await handler.handle(sponsor.i, ['ticket', 'new', 'sponsor']);
    assert.equal(forum.edits.length, 1, 'missing tags are added through one channel edit');
    assert.deepEqual(forum.edits[0].availableTags, [{ name: 'Nhận Thưởng' }, { name: 'Tặng Quà' }]);
    const rewardTag = forum.availableTags.find((t) => t.name === 'Nhận Thưởng');
    const giftTag = forum.availableTags.find((t) => t.name === 'Tặng Quà');
    assert.ok(rewardTag && rewardTag.id && giftTag && giftTag.id);
    assert.equal(w.forumPosts[0].opts.name, '0001 - Name 100000000000000001');
    assert.deepEqual(w.forumPosts[0].opts.appliedTags, [giftTag.id]);

    const support = interaction(w, { id: CREATOR2, customId: 'ticket:new:support' });
    await handler.handle(support.i, ['ticket', 'new', 'support']);
    assert.equal(forum.edits.length, 1, 'the tags already exist: no second edit');
    assert.equal(w.forumPosts[1].opts.name, '0002 - Name 100000000000000002');
    assert.equal(w.forumPosts[1].opts.appliedTags, undefined);
  });

  it('if adding the forum tags fails, the ticket still opens untagged and staff are warned', async () => {
    await seed({ ticketForumChannelId: 'c-forum' });
    const w = world({ failTagEdit: true });
    w.addChannel('c-announce');
    addForum(w, 'c-forum', []);
    const { i, log } = interaction(w, { id: CREATOR, customId: 'ticket:new:reward' });
    await handler.handle(i, ['ticket', 'new', 'reward']);
    assert.equal(w.forumPosts.length, 1);
    assert.equal(w.forumPosts[0].opts.appliedTags, undefined);
    assert.match(log.edits.at(-1).content, /Không thêm được tag "Nhận Thưởng", "Tặng Quà"/);
    assert.match(log.edits.at(-1).content, /Quản lý kênh/);
    assert.ok(await tickets.getOpenByCreator(G, CREATOR));
  });

  it('refuses a second open ticket from the same creator; another creator gets the next number', async () => {
    await seed({ ticketForumChannelId: 'c-forum' });
    const w = world();
    w.addChannel('c-announce');
    addForum(w);
    const first = interaction(w, { id: CREATOR, customId: 'ticket:new:reward' });
    await handler.handle(first.i, ['ticket', 'new', 'reward']);
    const second = interaction(w, { id: CREATOR, customId: 'ticket:new:support' });
    await handler.handle(second.i, ['ticket', 'new', 'support']);
    assert.equal(w.created.length, 1);
    assert.equal(w.forumPosts.length, 1);
    assert.match(second.log.edits.at(-1).content, /đang có ticket #0001 đang mở.*<#thread-1>/);
    const other = interaction(w, { id: CREATOR2, customId: 'ticket:new:support' });
    await handler.handle(other.i, ['ticket', 'new', 'support']);
    assert.equal(w.created.length, 2);
    assert.equal(w.forumPosts.length, 2);
    assert.equal(w.created[1].opts.name, 'ho-tro-0002');
    assert.equal(w.forumPosts[1].opts.name, '0002 - Name 100000000000000002');
    assert.deepEqual(w.created[1].channel.memberAdds, [CREATOR2]);
    assert.equal((await tickets.getOpenByCreator(G, CREATOR2)).no, 2);
  });

  it('a deleted thread no longer traps the creator: the next ticket attempt auto-closes the old ticket and opens a new one', async () => {
    await seed({ ticketForumChannelId: 'c-forum' });
    const w = world();
    w.addChannel('c-announce');
    addForum(w);
    const first = interaction(w, { id: CREATOR, customId: 'ticket:new:reward' });
    await handler.handle(first.i, ['ticket', 'new', 'reward']);
    const old = await tickets.getOpenByCreator(G, CREATOR);
    assert.equal(old.no, 1);

    w.channels.delete('thread-1'); // the creator deleted the private thread before closing
    const second = interaction(w, { id: CREATOR, customId: 'ticket:new:reward' });
    await handler.handle(second.i, ['ticket', 'new', 'reward']);
    const closed = await tickets.get(G, old.id);
    assert.equal(closed.status, 'closed');
    assert.ok(closed.closedAt);
    assert.equal(closed.closedBy, null);
    assert.match(w.created[1].opts.name, /nhan-thuong-0002/);
    assert.equal(w.created.length, 2);
    assert.equal(w.forumPosts.length, 2);
    const recordEdit = w.forumPosts[0].channel.edited.at(-1);
    assert.ok(recordEdit, 'the old forum record card is updated to closed');
    assert.match(JSON.stringify(recordEdit[1]), /Đã đóng/);
    assert.equal((await tickets.getOpenByCreator(G, CREATOR)).no, 2);
    assert.match(second.log.edits.at(-1).content, /Đã tạo ticket #0002/);
  });

  it('a legacy open ticket whose channel is gone is auto-closed too; a transient fetch error keeps the block', async () => {
    await seed({ ticketForumChannelId: 'c-forum' });
    const w = world();
    w.addChannel('c-announce');
    addForum(w);
    const old = await openTicket({ channelId: 'gone-channel' });
    const { i, log } = interaction(w, { id: CREATOR, customId: 'ticket:new:support' });
    await handler.handle(i, ['ticket', 'new', 'support']);
    assert.equal((await tickets.get(G, old.id)).status, 'closed');
    assert.equal((await tickets.getOpenByCreator(G, CREATOR)).no, 2);
    assert.match(log.edits.at(-1).content, /Đã tạo ticket #0002/);

    w.client.channels.fetch = async (id) => {
      if (id === 'thread-1') throw Object.assign(new Error('Service Unavailable'), { status: 503 });
      return w.channels.get(id);
    };
    const blocked = interaction(w, { id: CREATOR, customId: 'ticket:new:support' });
    await handler.handle(blocked.i, ['ticket', 'new', 'support']);
    assert.equal((await tickets.getOpenByCreator(G, CREATOR)).no, 2, 'a 503 does not close the open ticket');
    assert.equal(w.created.length, 1);
    assert.match(blocked.log.edits.at(-1).content, /đang có ticket #0002 đang mở.*<#thread-1>/);
  });

  it('uses ticketChannelId as the host channel when set; without any host channel or forum channel it asks for configuration', async () => {
    await seed({ ticketChannelId: 'c-panel', ticketForumChannelId: 'c-forum' });
    const w = world();
    const panel = w.addChannel('c-panel');
    const forum = addForum(w);
    const { i, log } = interaction(w, { id: CREATOR });
    await handler.handle(i, ['ticket', 'new', 'support']);
    assert.equal(panel.permEdits.length, 2);
    assert.equal(forum.permEdits.length, 2);
    assert.equal((await tickets.getOpenByCreator(G, CREATOR)).channelId, 'thread-1');
    assert.match(log.edits.at(-1).content, /tại <#thread-1>/);

    await seed({ ticketChannelId: null, announceChannelId: null });
    const w2 = world();
    const noHost = interaction(w2, { id: CREATOR2 });
    await handler.handle(noHost.i, ['ticket', 'new', 'reward']);
    assert.equal(w2.created.length, 0);
    assert.equal(w2.forumPosts.length, 0);
    assert.match(noHost.log.edits.at(-1).content, /chưa chọn kênh đặt bảng ticket/);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR2), null);

    await seed({ ticketChannelId: 'c-panel', ticketForumChannelId: null });
    const w3 = world();
    w3.addChannel('c-panel');
    const noForum = interaction(w3, { id: CREATOR2 });
    await handler.handle(noForum.i, ['ticket', 'new', 'reward']);
    assert.equal(w3.created.length, 0);
    assert.equal(w3.forumPosts.length, 0);
    assert.match(noForum.log.edits.at(-1).content, /chưa có kênh forum TICKET HỖ TRỢ/);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR2), null);
  });

  it('rejects a bad kind and a guild with no staff/admin role configured', async () => {
    await seed();
    const w = world();
    const bad = interaction(w, { id: CREATOR });
    await handler.handle(bad.i, ['ticket', 'new', 'nope']);
    assert.match(bad.log.edits.at(-1).content, /Loại ticket không hợp lệ/);
    await updateConfig(G, { adminRoleIds: [], ticketStaffRoleIds: [] });
    const noStaff = interaction(w, { id: CREATOR });
    await handler.handle(noStaff.i, ['ticket', 'new', 'reward']);
    assert.equal(w.created.length, 0);
    assert.match(noStaff.log.edits.at(-1).content, /chưa được cấu hình/);
  });

  it('when thread creation, adding the creator, the first message or the forum post fails, the row is removed and a created thread / post is deleted', async () => {
    await seed({ ticketForumChannelId: 'c-forum' });
    const w1 = world({ failCreate: true });
    w1.addChannel('c-announce');
    addForum(w1);
    const a = interaction(w1, { id: CREATOR });
    await handler.handle(a.i, ['ticket', 'new', 'reward']);
    assert.match(a.log.edits.at(-1).content, /Không tạo được thread ticket/);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR), null);

    const w2 = world({ failSend: true });
    w2.addChannel('c-announce');
    addForum(w2);
    const b = interaction(w2, { id: CREATOR2 });
    await handler.handle(b.i, ['ticket', 'new', 'reward']);
    assert.match(b.log.edits.at(-1).content, /Không tạo được thread ticket/);
    assert.equal(w2.created[0].channel.deleted, true);
    assert.equal(w2.forumPosts.length, 0);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR2), null);
    assert.equal((await db.q('select count(*)::int as n from tickets where guild_id = $1', [G]))[0].n, 0);

    const w3 = world({ failAddMember: CREATOR2 });
    w3.addChannel('c-announce');
    addForum(w3);
    const c = interaction(w3, { id: CREATOR2 });
    await handler.handle(c.i, ['ticket', 'new', 'reward']);
    assert.match(c.log.edits.at(-1).content, /Không tạo được thread ticket/);
    assert.equal(w3.created[0].channel.deleted, true, 'a thread the creator could not join is cleaned up');
    assert.equal(await tickets.getOpenByCreator(G, CREATOR2), null);

    const w4 = world();
    const d = interaction(w4, { id: CREATOR2 });
    await handler.handle(d.i, ['ticket', 'new', 'reward']);
    assert.match(d.log.edits.at(-1).content, /Không tạo được thread ticket/);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR2), null);
  });

  it('rolls back the private thread and row when the forum channel is missing, not a forum, or the post cannot be posted', async () => {
    await seed({ ticketForumChannelId: 'c-forum' });
    const w1 = world();
    w1.addChannel('c-announce');
    const a = interaction(w1, { id: CREATOR });
    await handler.handle(a.i, ['ticket', 'new', 'reward']);
    assert.match(a.log.edits.at(-1).content, /Không tạo được thread ticket/);
    assert.match(a.log.edits.at(-1).content, /TICKET HỖ TRỢ/);
    assert.equal(w1.created[0].channel.deleted, true, 'the private thread is deleted when no forum post can be made');
    assert.equal(await tickets.getOpenByCreator(G, CREATOR), null);

    const w2 = world();
    w2.addChannel('c-announce');
    w2.addChannel('c-forum', { type: ChannelType.GuildText });
    const b = interaction(w2, { id: CREATOR2 });
    await handler.handle(b.i, ['ticket', 'new', 'reward']);
    assert.match(b.log.edits.at(-1).content, /Không tạo được thread ticket/);
    assert.equal(w2.created[0].channel.deleted, true);
    assert.equal(w2.forumPosts.length, 0);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR2), null);

    const w3 = world({ failForumCreate: true });
    w3.addChannel('c-announce');
    addForum(w3);
    const c = interaction(w3, { id: CREATOR });
    await handler.handle(c.i, ['ticket', 'new', 'reward']);
    assert.match(c.log.edits.at(-1).content, /Không tạo được thread ticket/);
    assert.equal(w3.created[0].channel.deleted, true);
    assert.equal(w3.forumPosts.length, 0);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR), null);
  });

  it('ensureStaffThreadAccess skips roles that already have Manage Threads and warns when it cannot grant', async () => {
    const w = world();
    const host = w.addChannel('c-host');
    host.permissionsFor = (rid) => ({ has: (flag) => rid === 'r-has' && flag === PermissionFlagsBits.ManageThreads });
    const res = await handler.ensureStaffThreadAccess(w.client, w.guild, { ticketStaffRoleIds: ['r-has', 'r-miss'], adminRoleIds: [] }, host);
    assert.deepEqual(res.granted, ['r-miss']);
    assert.deepEqual(res.warnings, []);
    assert.deepEqual(host.permEdits.map((e) => e.id), ['r-miss']);

    const failing = world({ failHideFor: 'r-miss' });
    const host2 = failing.addChannel('c-host');
    const res2 = await handler.ensureStaffThreadAccess(failing.client, failing.guild, { ticketStaffRoleIds: ['r-miss'], adminRoleIds: [] }, host2);
    assert.deepEqual(res2.granted, []);
    assert.match(res2.warnings[0], /Không cấp được quyền Quản lý thread/);
    assert.match(res2.warnings[0], /<@&r-miss>/);
    assert.match(res2.warnings[0], /Quản lý role/);

    const res3 = await handler.ensureStaffThreadAccess(w.client, w.guild, { announceChannelId: 'nope', ticketStaffRoleIds: ['r-miss'] });
    assert.match(res3.warnings[0], /Không tìm thấy kênh đặt bảng ticket/);
    const res4 = await handler.ensureStaffThreadAccess(w.client, w.guild, { ticketStaffRoleIds: ['r-miss'] });
    assert.deepEqual(res4, { granted: [], warnings: [] });
  });
});

// ---------- creator confirmation ----------

describe('creator confirm (ticket:confirm)', () => {
  it('only the creator can confirm; confirming updates the panel and stores the time', async () => {
    await seed();
    const w = world();
    const t = await openTicket();
    const other = interaction(w, { id: RANDOM });
    await handler.handle(other.i, ['ticket', 'confirm', t.id]);
    assert.equal(other.log.replies.length, 1);
    assert.equal(other.log.replies[0].content, '⛔ Chỉ người tạo ticket mới bấm xác nhận.');
    assert.equal(other.log.replies[0].flags, 64);
    assert.equal((await tickets.get(G, t.id)).confirmedAt, null);

    const { i, log } = interaction(w, { id: CREATOR });
    await handler.handle(i, ['ticket', 'confirm', t.id]);
    assert.deepEqual(log.deferred, ['update']);
    const panel = assertV2Message(log.edits.at(-1));
    assert.match(panel.text, /Người tạo đã xác nhận nhận được/);
    assert.equal(panel.buttons.find((b) => b.custom_id.startsWith('ticket:confirm')).disabled, true);
    const updated = await tickets.get(G, t.id);
    assert.ok(updated.confirmedAt);
    assert.equal(updated.status, 'open');
  });

  it('confirming also updates the TICKET HỖ TRỢ record post', async () => {
    await seed();
    const w = world();
    const t = await openTicket({ forumPostId: 'post-1' });
    const post = w.addChannel('post-1', {}, { thread: true });
    const { i, log } = interaction(w, { id: CREATOR });
    await handler.handle(i, ['ticket', 'confirm', t.id]);
    assert.equal(post.edited.length, 1);
    assert.equal(post.edited[0][0], 'post-1');
    const record = assertV2Message(post.edited[0][1]);
    assert.match(record.text, /Người tạo đã xác nhận nhận được/);
    assert.equal(record.buttons.length, 0);
    assert.match(assertV2Message(log.edits.at(-1)).text, /Người tạo đã xác nhận nhận được/);
  });

  it('rejects unknown ids and closed tickets', async () => {
    await seed();
    const w = world();
    const missing = interaction(w, { id: CREATOR });
    await handler.handle(missing.i, ['ticket', 'confirm', 'not-an-id']);
    assert.match(missing.log.replies[0].content, /Ticket không tồn tại/);
    const t = await openTicket();
    await tickets.closeTicket(G, t.id, STAFF);
    const closed = interaction(w, { id: CREATOR });
    await handler.handle(closed.i, ['ticket', 'confirm', t.id]);
    assert.match(closed.log.replies[0].content, /đã đóng/);
  });
});

// ---------- anonymous staff replies ----------

describe('anonymous staff message (ticket:say / sayModal)', () => {
  it('only ticket staff (dedicated roles, admin roles, or Manage Server) can open the modal; closed tickets are refused', async () => {
    await seed();
    const w = world();
    const t = await openTicket();
    const random = interaction(w, { id: RANDOM });
    await handler.handle(random.i, ['ticket', 'say', t.id]);
    assert.equal(random.log.replies[0].content, NO_PERMISSION);
    assert.equal(random.log.modals.length, 0);

    for (const who of [
      interaction(w, { id: STAFF, roles: ['r-staff'] }),
      interaction(w, { id: ADMIN, roles: ['r-admin'] }),
      interaction(w, { id: RANDOM, perms: MANAGE }),
    ]) {
      await handler.handle(who.i, ['ticket', 'say', t.id]);
      assert.equal(who.log.modals.length, 1);
      const m = assertModal(who.log.modals[0]);
      assert.equal(m.custom_id, `ticket:sayModal:${t.id}`);
    }
    await tickets.closeTicket(G, t.id, STAFF);
    const closed = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(closed.i, ['ticket', 'say', t.id]);
    assert.match(closed.log.replies[0].content, /đã đóng/);
    assert.equal(closed.log.modals.length, 0);
  });

  it('sends the text as the bot with a generic staff title, defanged, and names no manager', async () => {
    await seed();
    const w = world();
    const channel = w.addChannel('chan-ticket');
    await openTicket();
    const fields = { getTextInputValue: (id) => (id === 'text' ? '  @everyone <@123456789012345678> xin chào  ' : '') };
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(i, ['ticket', 'sayModal', (await tickets.getOpenByCreator(G, CREATOR)).id]);
    assert.equal(log.deferred.length, 1);
    assert.equal(log.deferred[0].flags, 64);
    assert.equal(channel.sent.length, 1);
    const msg = channel.sent[0];
    assert.deepEqual(msg.allowedMentions, { parse: [] });
    assert.match(msg.content, /Nhân viên ẩn danh/);
    assert.ok(!msg.content.includes('Nhân viên nhận thưởng'));
    assert.ok(!msg.content.includes('@everyone'), 'everyone mention is defanged');
    assert.ok(!msg.content.includes('<@123456789012345678>'), 'raw user mention is defanged');
    assert.ok(!msg.content.includes(STAFF), 'no manager id in the message');
    assert.ok(!msg.content.includes(`Name ${STAFF}`) && !msg.content.includes(`user-${STAFF}`), 'no manager name in the message');
    assert.match(log.edits.at(-1).content, /Đã gửi ẩn danh vào ticket #0001/);
  });

  it('uses the configured anonymous staff name in the modal and the sent message for every kind', async () => {
    await seed({ ticketStaffName: 'Tổng đài' });
    const w = world();
    const channel = w.addChannel('chan-ticket');
    const t = await openTicket({ kind: 'support' });
    const opener = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(opener.i, ['ticket', 'say', t.id]);
    assert.match(assertModal(opener.log.modals[0]).components[0].description, /Bot gửi dưới tên "Tổng đài"/);
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'], fields: { getTextInputValue: () => 'xin chào' } });
    await handler.handle(i, ['ticket', 'sayModal', t.id]);
    assert.match(channel.sent[0].content, /\*\*Tổng đài:\*\*/);
    assert.match(log.edits.at(-1).content, /Đã gửi ẩn danh/);
  });

  it('refuses a non-staff submit, a closed ticket and empty text; a missing channel is reported', async () => {
    await seed();
    const w = world();
    const channel = w.addChannel('chan-ticket');
    const t = await openTicket();
    const fields = { getTextInputValue: () => 'hello' };
    const random = interaction(w, { id: RANDOM, fields });
    await handler.handle(random.i, ['ticket', 'sayModal', t.id]);
    assert.equal(random.log.edits.at(-1).content, NO_PERMISSION);
    assert.equal(channel.sent.length, 0);
    const empty = interaction(w, { id: STAFF, roles: ['r-staff'], fields: { getTextInputValue: () => '   ' } });
    await handler.handle(empty.i, ['ticket', 'sayModal', t.id]);
    assert.match(empty.log.edits.at(-1).content, /Chưa nhập nội dung/);
    await tickets.closeTicket(G, t.id, STAFF);
    const closed = interaction(w, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(closed.i, ['ticket', 'sayModal', t.id]);
    assert.match(closed.log.edits.at(-1).content, /đã đóng/);
    assert.equal(channel.sent.length, 0);
  });
});

// ---------- closing ----------

describe('closing a ticket (ticket:close)', () => {
  it('closes in DB, removes the creator from the thread, edits the panel, then locks + archives the thread and announces', async () => {
    await seed();
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const t = await openTicket();
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    const baseEdit = i.editReply;
    i.editReply = async (o) => {
      thread.events.push('panel-edit');
      return baseEdit(o);
    };
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.deepEqual(log.deferred, ['update']);
    const closed = await tickets.get(G, t.id);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.closedBy, STAFF);
    assert.ok(closed.closedAt);

    assert.deepEqual(thread.memberRemoves, [CREATOR], 'the creator is removed from the private thread');
    assert.deepEqual(thread.renamed, ['archive-nhan-thuong-0001']);
    assert.deepEqual(thread.edits, [{ locked: true, archived: true }]);
    assert.equal(thread.archived, true);
    assert.equal(thread.locked, true);
    assert.deepEqual(thread.events, ['member-remove', 'panel-edit', 'thread-edit'], 'hidden from the creator, panel updated, then archived');
    assert.equal(thread.permEdits.length, 0, 'threads need no channel overwrites');
    assert.equal(thread.parents.length, 0, 'archived in place, no category move');

    assert.equal(announce.sent.length, 1);
    assert.equal(announce.sent[0].content, `<@&r-admin> 🎁 Ticket #0001 · Nhận thưởng đã đóng\n👤 Chủ ticket: <@${CREATOR}>\n🔒 Đóng bởi: <@${STAFF}>`);
    assert.deepEqual(announce.sent[0].allowedMentions, { roles: ['r-admin'], parse: [] }, 'only the admin roles are pinged, never the creator');

    const panel = assertV2Message(log.edits.at(-1));
    assert.equal(panel.buttons.length, 0);
    assert.match(panel.text, /Ticket đã đóng/);
    assert.match(panel.text, /Thread được lưu trữ/);
    assert.equal(log.follows.length, 0);
  });

  it('closing also updates the TICKET HỖ TRỢ record post and keeps it in the forum (not archived)', async () => {
    await seed();
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    w.addChannel('c-announce');
    const post = w.addChannel('post-1', {}, { thread: true });
    const t = await openTicket({ forumPostId: 'post-1' });
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal((await tickets.get(G, t.id)).status, 'closed');
    assert.equal(thread.archived, true);
    assert.equal(post.edited.length, 1);
    assert.equal(post.edited[0][0], 'post-1');
    const record = assertV2Message(post.edited[0][1]);
    assert.match(record.text, /Ticket đã đóng/);
    assert.match(record.text, /Thread trao đổi: <#chan-ticket>/);
    assert.equal(record.buttons.length, 0);
    assert.equal(post.archived, false, 'the record post stays visible in the forum for lookups');
    assert.equal(post.locked, false);
    assert.equal(log.follows.length, 0);
    const announce = w.channels.get('c-announce');
    assert.equal(announce.sent.length, 1);
    assert.match(announce.sent[0].content, /📰 Bài post: <#post-1>/);
  });

  it('the admin notice still goes out without a ping when no admin role is configured', async () => {
    await seed({ adminRoleIds: [], ticketStaffRoleIds: ['r-staff'] });
    const w = world();
    w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const t = await openTicket();
    const { i } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal(announce.sent.length, 1);
    assert.equal(announce.sent[0].content, `🎁 Ticket #0001 · Nhận thưởng đã đóng\n👤 Chủ ticket: <@${CREATOR}>\n🔒 Đóng bởi: <@${STAFF}>`);
    assert.deepEqual(announce.sent[0].allowedMentions, { roles: [], parse: [] });
  });

  it('if the record post cannot be updated on close, the ticket still closes and staff are warned', async () => {
    await seed();
    const w = world();
    w.addChannel('chan-ticket', {}, { thread: true });
    w.addChannel('c-announce');
    const t = await openTicket({ forumPostId: 'post-missing' });
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal((await tickets.get(G, t.id)).status, 'closed');
    assert.equal(log.follows.length, 1);
    assert.match(log.follows[0].content, /Không cập nhật được bài post trong kênh TICKET HỖ TRỢ/);
  });

  it('legacy channel tickets (opened before the thread switch) still close via overwrites and the archive category', async () => {
    await seed();
    const w = world();
    const ticketChannel = w.addChannel('chan-ticket');
    const announce = w.addChannel('c-announce');
    const t = await openTicket();
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    const closed = await tickets.get(G, t.id);
    assert.equal(closed.status, 'closed');

    const edit = (id) => ticketChannel.permEdits.find((e) => e.id === id);
    assert.deepEqual(edit(CREATOR).options, { ViewChannel: false, SendMessages: false });
    assert.equal(edit(CREATOR).opts.type, OverwriteType.Member);
    assert.deepEqual(edit(G).options, { ViewChannel: false, SendMessages: false });
    assert.equal(edit(G).opts.type, OverwriteType.Role);
    for (const roleId of ['r-staff', 'r-admin']) {
      assert.equal(edit(roleId).options.ViewChannel, true);
      assert.equal(edit(roleId).opts.type, OverwriteType.Role);
    }
    assert.deepEqual(ticketChannel.renamed, ['archive-nhan-thuong-0001']);
    assert.deepEqual(ticketChannel.parents, [['cat-arch', { lockPermissions: false }]]);

    assert.equal(announce.sent.length, 1);
    const panel = assertV2Message(log.edits.at(-1));
    assert.equal(panel.buttons.length, 0);
    assert.match(panel.text, /Ticket đã đóng/);
  });

  it('sends the close notice to the dedicated ticket notice channel when configured', async () => {
    await seed({ ticketNoticeChannelId: 'c-notice' });
    const w = world();
    w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const notice = w.addChannel('c-notice');
    const t = await openTicket();
    const { i } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal(notice.sent.length, 1);
    assert.equal(notice.sent[0].content, `<@&r-admin> 🎁 Ticket #0001 · Nhận thưởng đã đóng\n👤 Chủ ticket: <@${CREATOR}>\n🔒 Đóng bởi: <@${STAFF}>`);
    assert.deepEqual(notice.sent[0].allowedMentions, { roles: ['r-admin'], parse: [] });
    assert.equal(announce.sent.length, 0, 'the shared announce channel is no longer used');
  });

  it('a second close is refused without side effects; non-staff cannot close; new tickets can always be created afterwards', async () => {
    await seed();
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const t = await openTicket();
    const random = interaction(w, { id: RANDOM });
    await handler.handle(random.i, ['ticket', 'close', t.id]);
    assert.equal(random.log.replies[0].content, NO_PERMISSION);
    assert.equal((await tickets.get(G, t.id)).status, 'open');
    assert.equal(thread.memberRemoves.length, 0);
    assert.equal(thread.edits.length, 0);

    const first = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(first.i, ['ticket', 'close', t.id]);
    const second = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(second.i, ['ticket', 'close', t.id]);
    assert.match(second.log.replies[0].content, /đã đóng/);
    assert.equal(second.log.deferred.length, 0);
    assert.equal(announce.sent.length, 1);
    assert.deepEqual(thread.memberRemoves, [CREATOR], 'removed once only');
    assert.equal(thread.edits.length, 1, 'archived once only');
  });

  it('without an announce channel or archive category it still closes; a missing ticket thread is reported but does not block', async () => {
    await seed({ announceChannelId: null, ticketArchiveCategoryId: null });
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    const t = await openTicket();
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal((await tickets.get(G, t.id)).status, 'closed');
    assert.equal(thread.archived, true);
    assert.equal(thread.parents.length, 0);
    assert.equal(thread.renamed.length, 1);
    assert.equal(log.follows.length, 0);

    const gone = await openTicket({ creator: CREATOR2, channelId: 'missing-channel' });
    const { i: i2, log: log2 } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i2, ['ticket', 'close', gone.id]);
    assert.equal((await tickets.get(G, gone.id)).status, 'closed');
    assert.equal(log2.follows.length, 1);
    assert.match(log2.follows[0].content, /Không tìm thấy thread \/ kênh ticket/);
    assert.equal(log2.follows[0].flags, 64);
  });

  it('if removing the creator from the thread fails it still closes, archives and explains the missing permission', async () => {
    await seed();
    const w = world({ failRemoveMember: CREATOR });
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const t = await openTicket();
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal((await tickets.get(G, t.id)).status, 'closed');
    assert.deepEqual(thread.memberRemoves, []);
    assert.equal(thread.archived, true);
    assert.equal(log.follows.length, 1);
    assert.match(log.follows[0].content, /Không gỡ được người tạo khỏi thread/);
    assert.match(log.follows[0].content, /Quản lý thread/);
    assert.equal(announce.sent.length, 1);
    assert.equal(assertV2Message(log.edits.at(-1)).buttons.length, 0);
  });

  it('if archiving the thread fails, the ticket still closes, the panel is updated first and staff are warned', async () => {
    await seed();
    const w = world({ failArchive: true });
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    w.addChannel('c-announce');
    const t = await openTicket();
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal((await tickets.get(G, t.id)).status, 'closed');
    assert.equal(thread.archived, false);
    assert.equal(thread.locked, false);
    assert.equal(log.follows.length, 1);
    assert.match(log.follows[0].content, /Không khoá \/ lưu trữ được thread ticket/);
    assert.equal(assertV2Message(log.edits.at(-1)).buttons.length, 0, 'the panel was still updated before the archive attempt');
  });

  it('if hiding from the creator fails on a legacy channel it still closes and tells staff exactly what went wrong', async () => {
    await seed();
    const w = world({ failHideFor: CREATOR });
    const ticketChannel = w.addChannel('chan-ticket');
    const announce = w.addChannel('c-announce');
    const t = await openTicket();
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal((await tickets.get(G, t.id)).status, 'closed');
    assert.equal(ticketChannel.permEdits.some((e) => e.id === CREATOR), false, 'creator overwrite failed');
    assert.equal(log.follows.length, 1);
    assert.match(log.follows[0].content, /Không ẩn được kênh khỏi người tạo/);
    assert.match(log.follows[0].content, /Quản lý role/);
    assert.match(log.follows[0].content, /Quản lý kênh/);
    assert.equal(announce.sent.length, 1);
    assert.equal(assertV2Message(log.edits.at(-1)).buttons.length, 0);
  });

  it('closing a sponsor ticket asks for the amount, notifies the admin roles with the amount and records it', async () => {
    await seed();
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const t = await openTicket({ kind: 'sponsor' });

    const random = interaction(w, { id: RANDOM });
    await handler.handle(random.i, ['ticket', 'close', t.id]);
    assert.equal(random.log.replies[0].content, NO_PERMISSION);
    assert.equal(random.log.modals.length, 0);

    const button = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(button.i, ['ticket', 'close', t.id]);
    assert.equal(button.log.modals.length, 1);
    assert.equal(button.log.deferred.length, 0, 'the button only opens the modal');
    const m = assertModal(button.log.modals[0]);
    assert.equal(m.custom_id, `ticket:closeModal:${t.id}`);
    assert.equal((await tickets.get(G, t.id)).status, 'open');

    const fields = { getTextInputValue: (id) => (id === 'amount' ? '100.000' : '') };
    const submit = interaction(w, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(submit.i, ['ticket', 'closeModal', t.id]);
    assert.equal(submit.log.deferred.length, 1);
    assert.equal(submit.log.deferred[0].flags, 64);
    const closed = await tickets.get(G, t.id);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.amountVnd, 100000);
    assert.equal(announce.sent.length, 1);
    assert.equal(announce.sent[0].content, `<@&r-admin> 🤝 Ticket #0001 · Tài trợ đã đóng\n👤 Chủ ticket: <@${CREATOR}>\n🔒 Đóng bởi: <@${STAFF}>\n💰 Đã tài trợ: 100.000 VND`);
    assert.deepEqual(announce.sent[0].allowedMentions, { roles: ['r-admin'], parse: [] });
    assert.equal(thread.edited.length, 1);
    assert.equal(thread.edited[0][0], 'msg-panel');
    assert.match(assertV2Message(thread.edited[0][1]).text, /Đã tài trợ: 100\.000 VND/);
    assert.deepEqual(thread.memberRemoves, [CREATOR]);
    assert.deepEqual(thread.events, ['member-remove', 'panel-edit', 'thread-edit'], 'panel updated before archiving (archived threads are read-only)');
    assert.equal(thread.archived, true);
    assert.match(submit.log.edits.at(-1).content, /Đã đóng ticket #0001 và đã gửi thông báo/);
  });

  it('closing a sponsor ticket via the modal updates the record post with the amount received', async () => {
    await seed();
    const w = world();
    w.addChannel('chan-ticket', {}, { thread: true });
    w.addChannel('c-announce');
    const post = w.addChannel('post-1', {}, { thread: true });
    const t = await openTicket({ kind: 'sponsor', forumPostId: 'post-1' });
    const fields = { getTextInputValue: (id) => (id === 'amount' ? '250000' : '') };
    const submit = interaction(w, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(submit.i, ['ticket', 'closeModal', t.id]);
    assert.equal((await tickets.get(G, t.id)).amountVnd, 250000);
    assert.equal(post.edited.length, 1);
    const record = assertV2Message(post.edited[0][1]);
    assert.match(record.text, /Đã tài trợ: 250\.000 VND/);
    assert.match(record.text, /Ticket đã đóng/);
    assert.equal(record.buttons.length, 0);
  });

  it('closing a sponsor ticket posts a thank-you in the thanks channel pinging the donor; other kinds and no channel post nothing', async () => {
    await seed({ ticketThanksChannelId: 'c-thanks' });
    const w = world();
    w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const thanks = w.addChannel('c-thanks');
    const t = await openTicket({ kind: 'sponsor' });
    const fields = { getTextInputValue: (id) => (id === 'amount' ? '100.000' : '') };
    const submit = interaction(w, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(submit.i, ['ticket', 'closeModal', t.id]);
    assert.equal(thanks.sent.length, 1);
    assert.equal(thanks.sent[0].content, `💝 **Cảm ơn <@${CREATOR}> đã tặng quà cho bang!**\n🤝 Ticket #0001 · Tài trợ\n💰 Đã tài trợ: **100.000 VND**`);
    assert.deepEqual(thanks.sent[0].allowedMentions, { users: [CREATOR], parse: [] }, 'only the donor is pinged');
    assert.equal(announce.sent.length, 1);
    assert.deepEqual(announce.sent[0].allowedMentions, { roles: ['r-admin'], parse: [] });
    assert.match(submit.log.edits.at(-1).content, /đã đăng lời cảm ơn tặng quà/);

    await seed({ ticketThanksChannelId: 'c-thanks' });
    const w2 = world();
    w2.addChannel('chan-ticket', {}, { thread: true });
    w2.addChannel('c-announce');
    const thanks2 = w2.addChannel('c-thanks');
    const reward = await openTicket({ kind: 'reward' });
    const close = interaction(w2, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(close.i, ['ticket', 'close', reward.id]);
    assert.equal(thanks2.sent.length, 0, 'reward tickets never post a thank-you');

    await seed({ ticketThanksChannelId: null });
    const w3 = world();
    w3.addChannel('chan-ticket', {}, { thread: true });
    w3.addChannel('c-announce');
    const t3 = await openTicket({ kind: 'sponsor' });
    const submit3 = interaction(w3, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(submit3.i, ['ticket', 'closeModal', t3.id]);
    assert.equal(w3.channels.get('c-announce').sent.length, 1, 'without a configured channel the close still works');
    assert.ok(!/cảm ơn/.test(submit3.log.edits.at(-1).content));
  });

  it('a thanks channel that is missing or refuses the message warns the closer but still closes the ticket', async () => {
    await seed({ ticketThanksChannelId: 'c-gone' });
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const t = await openTicket({ kind: 'sponsor', forumPostId: 'post-1' });
    const record = w.addChannel('post-1', {}, { thread: true });
    const fields = { getTextInputValue: (id) => (id === 'amount' ? '200000' : '') };
    const submit = interaction(w, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(submit.i, ['ticket', 'closeModal', t.id]);
    assert.equal((await tickets.get(G, t.id)).status, 'closed');
    assert.equal(announce.sent.length, 1);
    assert.equal(record.edited.length, 1);
    assert.equal(thread.archived, true);
    assert.match(submit.log.edits.at(-1).content, /Không đăng được lời cảm ơn vào kênh cảm ơn tặng quà\./);

    await seed({ ticketThanksChannelId: 'c-denied' });
    const w2 = world();
    w2.addChannel('chan-ticket', {}, { thread: true });
    w2.addChannel('c-announce');
    const denied = w2.addChannel('c-denied', {}, { failSend: true });
    const t2 = await openTicket({ kind: 'sponsor' });
    const submit2 = interaction(w2, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(submit2.i, ['ticket', 'closeModal', t2.id]);
    assert.equal(denied.sent.length, 0);
    assert.equal((await tickets.get(G, t2.id)).status, 'closed');
    assert.match(submit2.log.edits.at(-1).content, /Không đăng được lời cảm ơn vào kênh cảm ơn tặng quà\./);
  });

  it('closing with LƯU TRỮ TICKET configured copies the conversation into one archive post, updates the record, and deletes the thread', async () => {
    await seed({ ticketArchiveForumChannelId: 'c-archive' });
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const record = w.addChannel('rec-1', {}, { thread: true });
    addForum(w, 'c-archive', []);
    thread.msgList = [
      { id: 'm3', type: 0, createdTimestamp: 1767000200000, content: 'Cảm ơn', author: { id: CREATOR }, member: { displayName: 'Huy Pham' } },
      { id: 'msg-panel', type: 0, createdTimestamp: 1767000000000, content: 'panel message', author: { id: BOT } },
      { id: 'm2', type: 0, createdTimestamp: 1767000100000, content: '🎁 **Nhân viên ẩn danh:**\nĐã chuyển', author: { id: BOT } },
      { id: 'm1', type: 0, createdTimestamp: 1767000050000, content: 'ID game: A1', author: { id: CREATOR }, member: { displayName: 'Huy Pham' }, attachments: new Map([['att1', { url: 'https://cdn.example/x.png', name: 'x.png' }]]) },
    ];
    const t = await openTicket({ forumPostId: 'rec-1' });
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    const followUp = i.followUp;
    i.followUp = async (o) => {
      thread.events.push('followup');
      return followUp(o);
    };
    await handler.handle(i, ['ticket', 'close', t.id]);
    const closed = await tickets.get(G, t.id);
    assert.equal(closed.status, 'closed');
    assert.equal(w.forumPosts.length, 1);
    const { channel: post, opts } = w.forumPosts[0];
    assert.equal(opts.name, 'archive-nhan-thuong-0001 - Name 100000000000000001');
    assert.equal(opts.autoArchiveDuration, 10080);
    assert.equal(opts.appliedTags, undefined);
    assert.match(opts.message.content, /archive-nhan-thuong-0001 · Nhận thưởng/);
    assert.match(opts.message.content, /\*\*Huy Pham\*\*: ID game: A1/);
    assert.match(opts.message.content, /📎 \[x\.png\]\(https:\/\/cdn\.example\/x\.png\)/);
    assert.match(opts.message.content, /Nhân viên ẩn danh:\*\*\nĐã chuyển/);
    assert.match(opts.message.content, /\*\*Huy Pham\*\*: Cảm ơn/);
    assert.ok(!opts.message.content.includes('panel message'));
    assert.deepEqual(opts.message.allowedMentions, { parse: [] });
    assert.deepEqual(opts.message.files, [{ attachment: 'https://cdn.example/x.png', name: 'x.png' }]);
    assert.equal(post.sent.length, 0, 'a short conversation fits in the starter message');
    assert.equal(thread.deleted, true, 'the thread is removed from the ticket channel');
    assert.deepEqual(thread.events, ['member-remove', 'followup', 'delete'], 'the staff follow-up goes out before the thread is deleted');
    assert.deepEqual(thread.edits, [], 'no in-place lock / archive needed');
    assert.deepEqual(thread.memberRemoves, [CREATOR], 'the creator is still removed first');
    assert.equal(record.edited.length, 2, 'the record post is updated on close and again with the archive link');
    const recordCard = assertV2Message(record.edited.at(-1)[1]);
    assert.match(recordCard.text, new RegExp(`Hội thoại lưu trữ: <#${post.id}>`));
    assert.ok(!recordCard.text.includes('<#chan-ticket>'), 'the deleted thread is no longer linked');
    assert.equal(log.follows.length, 1);
    assert.equal(log.follows[0].flags, 64);
    assert.match(log.follows[0].content, /Đã đóng ticket #0001 và lưu hội thoại vào kênh LƯU TRỮ TICKET/);
    assert.equal(announce.sent.length, 1);
  });

  it('a long conversation is archived across several messages of the same archive post', async () => {
    await seed({ ticketArchiveForumChannelId: 'c-archive' });
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    w.addChannel('c-announce');
    addForum(w, 'c-archive', []);
    thread.msgList = Array.from({ length: 6 }, (_, n) => ({ id: `m${n}`, type: 0, createdTimestamp: 1767000000000 + n * 1000, content: `tin ${n} ${'x'.repeat(900)}`, author: { id: CREATOR }, member: { displayName: 'Huy Pham' } }));
    const t = await openTicket();
    const { i } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    const { channel: post, opts } = w.forumPosts[0];
    assert.ok(opts.message.content.length <= 2000);
    assert.ok(post.sent.length >= 2, 'the rest of the conversation is sent as follow-up messages in the post');
    for (const s of post.sent) {
      assert.ok(s.content.length <= 2000);
      assert.deepEqual(s.allowedMentions, { parse: [] });
    }
    const all = [opts.message.content, ...post.sent.map((s) => s.content)].join('\n');
    for (let n = 0; n < 6; n++) assert.match(all, new RegExp(`\\*\\*Huy Pham\\*\\*: tin ${n} `));
    assert.equal(thread.deleted, true);
  });

  it('if the LƯU TRỮ TICKET forum is missing or the archive post cannot be created, the thread is archived in place with a warning', async () => {
    await seed({ ticketArchiveForumChannelId: 'c-archive' });
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    w.addChannel('c-announce');
    const t = await openTicket();
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal(thread.deleted, false);
    assert.equal(thread.archived, true);
    assert.equal(thread.locked, true);
    assert.equal(log.follows.length, 1);
    assert.match(log.follows[0].content, /Không tìm thấy kênh forum LƯU TRỮ TICKET/);

    const w2 = world();
    const thread2 = w2.addChannel('chan-ticket', {}, { thread: true });
    w2.addChannel('c-announce');
    addForum(w2, 'c-archive', []);
    w2.state.failForumCreate = true;
    await seed({ ticketArchiveForumChannelId: 'c-archive' });
    const t2 = await openTicket({ creator: CREATOR2 });
    const second = interaction(w2, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(second.i, ['ticket', 'close', t2.id]);
    assert.equal(thread2.deleted, false);
    assert.equal(thread2.archived, true);
    assert.equal(second.log.follows.length, 1);
    assert.match(second.log.follows[0].content, /Không lưu được hội thoại vào kênh LƯU TRỮ TICKET/);
  });

  it('if the archive post is created but deleting the thread fails, the archive stays and staff are warned', async () => {
    await seed({ ticketArchiveForumChannelId: 'c-archive' });
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true, failDelete: true });
    w.addChannel('c-announce');
    const record = w.addChannel('rec-1', {}, { thread: true });
    addForum(w, 'c-archive', []);
    const t = await openTicket({ forumPostId: 'rec-1' });
    const { i, log } = interaction(w, { id: STAFF, roles: ['r-staff'] });
    await handler.handle(i, ['ticket', 'close', t.id]);
    assert.equal(w.forumPosts.length, 1);
    const { channel: post } = w.forumPosts[0];
    assert.equal(thread.deleted, false);
    assert.equal(thread.archived, true, 'the thread falls back to being archived in place');
    assert.equal(log.follows.length, 2, 'success was sent before the delete attempt, then the warning once the delete failed');
    assert.match(log.follows[0].content, /Đã đóng ticket #0001 và lưu hội thoại vào kênh LƯU TRỮ TICKET/);
    assert.match(log.follows[1].content, /Đã lưu hội thoại vào kênh LƯU TRỮ TICKET nhưng không xoá được thread ticket/);
    const recordCard = assertV2Message(record.edited.at(-1)[1]);
    assert.match(recordCard.text, new RegExp(`Hội thoại lưu trữ: <#${post.id}>`));
  });

  it('closing a sponsor ticket via the modal also archives the conversation when LƯU TRỮ TICKET is configured', async () => {
    await seed({ ticketArchiveForumChannelId: 'c-archive' });
    const w = world();
    const thread = w.addChannel('chan-ticket', {}, { thread: true });
    w.addChannel('c-announce');
    addForum(w, 'c-archive', []);
    const t = await openTicket({ kind: 'sponsor' });
    const fields = { getTextInputValue: (id) => (id === 'amount' ? '250000' : '') };
    const submit = interaction(w, { id: STAFF, roles: ['r-staff'], fields });
    await handler.handle(submit.i, ['ticket', 'closeModal', t.id]);
    assert.equal((await tickets.get(G, t.id)).amountVnd, 250000);
    assert.equal(w.forumPosts.length, 1);
    assert.equal(w.forumPosts[0].opts.name, 'archive-tai-tro-0001 - Name 100000000000000001');
    assert.match(w.forumPosts[0].opts.message.content, /Đã tài trợ: 250\.000 VND/);
    assert.equal(thread.deleted, true);
    assert.match(submit.log.edits.at(-1).content, /Đã đóng ticket #0001, lưu hội thoại vào kênh LƯU TRỮ TICKET và đã gửi thông báo/);
  });

  it('sponsor close rejects a non-staff submit and an invalid amount without closing', async () => {
    await seed();
    const w = world();
    w.addChannel('chan-ticket', {}, { thread: true });
    const announce = w.addChannel('c-announce');
    const t = await openTicket({ kind: 'sponsor' });
    const fields = { getTextInputValue: () => '100000' };
    const random = interaction(w, { id: RANDOM, fields });
    await handler.handle(random.i, ['ticket', 'closeModal', t.id]);
    assert.equal(random.log.edits.at(-1).content, NO_PERMISSION);
    assert.equal((await tickets.get(G, t.id)).status, 'open');

    const bad = interaction(w, { id: STAFF, roles: ['r-staff'], fields: { getTextInputValue: () => 'không phải số' } });
    await handler.handle(bad.i, ['ticket', 'closeModal', t.id]);
    assert.match(bad.log.edits.at(-1).content, /Số tiền không hợp lệ/);
    assert.equal((await tickets.get(G, t.id)).status, 'open');
    assert.equal(announce.sent.length, 0);
  });
});

// ---------- staff check + feature gate ----------

describe('staff check and router gate', () => {
  it('isTicketStaff covers the dedicated roles, admin roles and Manage Server', () => {
    const config = { ticketStaffRoleIds: ['r-staff'], adminRoleIds: ['r-admin'] };
    assert.equal(isTicketStaff({ member: { roles: ['r-staff'] }, memberPermissions: NO }, config), true);
    assert.equal(isTicketStaff({ member: { roles: ['r-admin'] }, memberPermissions: NO }, config), true);
    assert.equal(isTicketStaff({ member: { roles: [] }, memberPermissions: MANAGE }, config), true);
    assert.equal(isTicketStaff({ member: { roles: ['r-other'] }, memberPermissions: NO }, config), false);
  });

  it('the router answers ticket:new with the feature-off text while tickets is off, and routes it once enabled', async () => {
    await seed({ features: { ...NEW_GUILD_DEFAULTS, tickets: false } });
    const offReplies = [];
    const offIx = {
      customId: 'ticket:new:reward',
      guildId: G,
      user: { id: CREATOR },
      inGuild: () => true,
      isChatInputCommand: () => false,
      isMessageComponent: () => true,
      isModalSubmit: () => false,
      isRepliable: () => true,
      replied: false,
      deferred: false,
      reply: async (p) => offReplies.push(p),
      followUp: async (p) => offReplies.push(p),
    };
    await routeInteraction(offIx);
    assert.equal(offReplies.length, 1);
    assert.equal(offReplies[0].content, OFF_TEXT);
    assert.equal(offReplies[0].flags, 64);
    assert.equal(await tickets.getOpenByCreator(G, CREATOR), null);

    await seed({ features: { ...NEW_GUILD_DEFAULTS, tickets: true }, ticketForumChannelId: 'c-forum' });
    const w = world();
    w.addChannel('c-announce');
    addForum(w);
    const { i, log } = interaction(w, { id: CREATOR, customId: 'ticket:new:reward' });
    i.inGuild = () => true;
    i.isChatInputCommand = () => false;
    i.isMessageComponent = () => true;
    i.isModalSubmit = () => false;
    i.isRepliable = () => true;
    await routeInteraction(i);
    assert.equal(w.created.length, 1);
    assert.equal(w.created[0].opts.type, ChannelType.PrivateThread);
    assert.equal(w.forumPosts.length, 1);
    assert.match(log.edits.at(-1).content, /Đã tạo ticket #0001/);
  });
});
