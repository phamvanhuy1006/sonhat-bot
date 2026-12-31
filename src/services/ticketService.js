// Reward / sponsor / support tickets: DB side + pure metadata. Channels and Discord messages live in bot/interactions/tickets.js.
const db = require('../db');

const DEFAULT_STAFF_NAME = 'Nhân viên ẩn danh';
const FORUM_NAME = 'TICKET HỖ TRỢ';
const FORUM_TAGS = ['Nhận Thưởng', 'Tặng Quà'];
const ARCHIVE_FORUM_NAME = 'LƯU TRỮ TICKET';

const KINDS = {
  reward: {
    key: 'reward', label: 'Nhận thưởng', emoji: '🎁', slug: 'nhan-thuong', request: 'phần thưởng cần nhận', doneNotice: 'đã nhận xong thưởng', staffLabel: DEFAULT_STAFF_NAME, tag: 'Nhận Thưởng',
    confirmLabel: '✅ Đã nhận được', confirmedStatus: '🟢 Người tạo đã xác nhận nhận được', confirmedAtLabel: '✅ Xác nhận nhận được lúc',
    confirmedHint: '✅ Người tạo đã xác nhận nhận được — nhân viên có thể đóng ticket.', pendingHint: '-# Sau khi nhận xong, người tạo bấm **Đã nhận được** để nhân viên biết và đóng ticket.',
  },
  sponsor: {
    key: 'sponsor', label: 'Tài trợ', emoji: '🤝', slug: 'tai-tro', request: 'số tiền muốn tài trợ', doneNotice: 'đã hỗ trợ', staffLabel: 'Nhân viên tiếp nhận tài trợ', tag: 'Tặng Quà',
    confirmLabel: '✅ Đã tài trợ xong', confirmedStatus: '🟢 Người tạo đã xác nhận đã tài trợ', confirmedAtLabel: '✅ Xác nhận đã tài trợ lúc',
    confirmedHint: '✅ Người tạo đã xác nhận đã tài trợ — nhân viên có thể đóng ticket.', pendingHint: '-# Sau khi tài trợ xong, người tạo bấm **Đã tài trợ xong** để nhân viên biết và đóng ticket.',
  },
  support: {
    key: 'support', label: 'Hỗ trợ', emoji: '💬', slug: 'ho-tro', request: 'yêu cầu hỗ trợ', doneNotice: 'đã được hỗ trợ xong', staffLabel: 'Nhân viên hỗ trợ', tag: null,
    confirmLabel: '✅ Đã được hỗ trợ xong', confirmedStatus: '🟢 Người tạo đã xác nhận đã được hỗ trợ', confirmedAtLabel: '✅ Xác nhận đã được hỗ trợ lúc',
    confirmedHint: '✅ Người tạo đã xác nhận đã được hỗ trợ — nhân viên có thể đóng ticket.', pendingHint: '-# Sau khi được hỗ trợ xong, người tạo bấm **Đã được hỗ trợ xong** để nhân viên biết và đóng ticket.',
  },
};

// Name the bot puts above an anonymous staff reply: the guild's ticketStaffName when set, else the kind's default.
function staffLabelOf(config, kind) {
  const custom = config && typeof config.ticketStaffName === 'string' ? config.ticketStaffName.trim() : '';
  return custom || (KINDS[kind] || KINDS.support).staffLabel;
}

const isKind = (kind) => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KINDS, kind);
const formatNo = (no) => `#${String(no).padStart(4, '0')}`;
const channelName = (kind, no) => `${KINDS[kind].slug}-${String(no).padStart(4, '0')}`;
const archiveName = (kind, no) => `archive-${KINDS[kind].slug}-${String(no).padStart(4, '0')}`;
const tagOf = (kind) => (KINDS[kind] || KINDS.support).tag || null;
const forumTagName = (kind) => tagOf(kind);

// Forum post title: the ticket number (4 digits) + the creator's display name, e.g. "0008 - Huy Pham" (Discord caps titles at 100).
function postName(no, creatorName) {
  const name = String(creatorName || '').replace(/\s+/g, ' ').trim() || 'Thành viên';
  const head = `${String(no).padStart(4, '0')} - `;
  return `${head}${name}`.slice(0, 100).trim();
}
// Title of a closed ticket's conversation archive post: "archive-nhan-thuong-0008 - <creator>" (Discord caps at 100).
function archivePostName(kind, no, creatorName) {
  const name = String(creatorName || '').replace(/\s+/g, ' ').trim() || 'Thành viên';
  return `${archiveName(kind, no)} - ${name}`.slice(0, 100).trim();
}
const formatVnd = (vnd) => `${String(Math.trunc(Number(vnd) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} VND`;

// Accepts "100000", "100.000", "100,000 VND", "100000đ". Returns a positive whole number of VND or null.
function parseVnd(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const cleaned = text.replace(/\s*(?:vnd|vnđ|đ|d)\s*$/i, '').replace(/[\s.,]/g, '');
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

// Roles that can read/answer/close tickets: the dedicated staff roles plus the guild's admin roles (deduped, in that order).
function staffRoleIds(config) {
  const list = [...((config && config.ticketStaffRoleIds) || []), ...((config && config.adminRoleIds) || [])];
  return [...new Set(list.filter((id) => typeof id === 'string' && id))];
}

function rowToTicket(row) {
  if (!row) return null;
  return {
    id: row.id,
    guildId: row.guild_id,
    no: row.no,
    kind: row.kind,
    status: row.status,
    channelId: row.channel_id,
    messageId: row.message_id,
    forumPostId: row.forum_post_id,
    creatorId: row.creator_id,
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
    amountVnd: row.amount_vnd == null ? null : Number(row.amount_vnd),
    closedAt: row.closed_at,
    closedBy: row.closed_by,
  };
}

const SELECT = 'select id, guild_id, no, kind, status, channel_id, message_id, forum_post_id, creator_id, created_at, confirmed_at, amount_vnd, closed_at, closed_by from tickets';

async function get(guildId, id) {
  return rowToTicket(await db.one(`${SELECT} where guild_id = $1 and id = $2`, [guildId, id]));
}

async function getOpenByCreator(guildId, creatorId) {
  return rowToTicket(await db.one(`${SELECT} where guild_id = $1 and creator_id = $2 and status = 'open'`, [guildId, creatorId]));
}

// Atomic per-guild counter (guilds.ticket_seq): a rolled-back insert does not burn a number.
async function createTicket({ guildId, kind, creatorId }) {
  const id = db.newId();
  await db.tx(async () => {
    await db.q('insert into guilds (id) values ($1) on conflict (id) do nothing', [guildId]);
    const row = await db.one('update guilds set ticket_seq = ticket_seq + 1 where id = $1 returning ticket_seq', [guildId]);
    await db.q(`insert into tickets (id, guild_id, no, kind, status, creator_id) values ($1, $2, $3, $4, 'open', $5)`, [id, guildId, row.ticket_seq, kind, creatorId]);
  });
  return get(guildId, id);
}

async function setChannel(guildId, id, channelId, messageId = null) {
  await db.q('update tickets set channel_id = $3, message_id = $4 where guild_id = $1 and id = $2', [guildId, id, channelId, messageId]);
  return get(guildId, id);
}

async function setForumPost(guildId, id, forumPostId) {
  await db.q('update tickets set forum_post_id = $3 where guild_id = $1 and id = $2', [guildId, id, forumPostId]);
  return get(guildId, id);
}

// The creator's "Đã nhận được": idempotent (keeps the first timestamp).
async function confirmTicket(guildId, id, creatorId) {
  const row = await db.one(
    `update tickets set confirmed_at = coalesce(confirmed_at, now())
      where guild_id = $1 and id = $2 and creator_id = $3 and status = 'open'
      returning id`,
    [guildId, id, creatorId]
  );
  return row ? get(guildId, row.id) : null;
}

// open -> closed only once; null when it was already closed (or gone).
async function closeTicket(guildId, id, closedBy, amountVnd = null) {
  const row = await db.one(
    `update tickets set status = 'closed', closed_at = now(), closed_by = $3, amount_vnd = coalesce($4::int, amount_vnd)
      where guild_id = $1 and id = $2 and status = 'open'
      returning id`,
    [guildId, id, closedBy || null, amountVnd == null ? null : amountVnd]
  );
  return row ? get(guildId, row.id) : null;
}

// Cleans up a ticket whose Discord channel could not be created (so the member can try again).
async function deleteTicket(guildId, id) {
  await db.q('delete from tickets where guild_id = $1 and id = $2', [guildId, id]);
}

module.exports = {
  KINDS,
  DEFAULT_STAFF_NAME,
  FORUM_NAME,
  FORUM_TAGS,
  ARCHIVE_FORUM_NAME,
  staffLabelOf,
  isKind,
  formatNo,
  channelName,
  archiveName,
  tagOf,
  forumTagName,
  postName,
  archivePostName,
  formatVnd,
  parseVnd,
  staffRoleIds,
  rowToTicket,
  get,
  getOpenByCreator,
  createTicket,
  setChannel,
  setForumPost,
  confirmTicket,
  closeTicket,
  deleteTicket,
};
