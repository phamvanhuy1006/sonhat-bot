// Reward / sponsor / support tickets: DB side + pure metadata. Channels and Discord messages live in bot/interactions/tickets.js.
const db = require('../db');

const KINDS = {
  reward: { key: 'reward', label: 'Nhận thưởng', emoji: '🎁', slug: 'nhan-thuong', request: 'phần thưởng cần nhận', doneNotice: 'đã nhận xong thưởng', staffLabel: 'Nhân viên nhận thưởng' },
  sponsor: { key: 'sponsor', label: 'Tài trợ', emoji: '🤝', slug: 'tai-tro', request: 'nội dung tài trợ', doneNotice: 'đã nhận xong tài trợ', staffLabel: 'Nhân viên tài trợ' },
  support: { key: 'support', label: 'Hỗ trợ', emoji: '💬', slug: 'ho-tro', request: 'yêu cầu hỗ trợ', doneNotice: 'đã được hỗ trợ xong', staffLabel: 'Nhân viên hỗ trợ' },
};

const isKind = (kind) => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KINDS, kind);
const formatNo = (no) => `#${String(no).padStart(4, '0')}`;
const channelName = (kind, no) => `${KINDS[kind].slug}-${String(no).padStart(4, '0')}`;
const archiveName = (kind, no) => `archive-${KINDS[kind].slug}-${String(no).padStart(4, '0')}`;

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
    creatorId: row.creator_id,
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
    closedAt: row.closed_at,
    closedBy: row.closed_by,
  };
}

const SELECT = 'select id, guild_id, no, kind, status, channel_id, message_id, creator_id, created_at, confirmed_at, closed_at, closed_by from tickets';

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
async function closeTicket(guildId, id, closedBy) {
  const row = await db.one(
    `update tickets set status = 'closed', closed_at = now(), closed_by = $3
      where guild_id = $1 and id = $2 and status = 'open'
      returning id`,
    [guildId, id, closedBy || null]
  );
  return row ? get(guildId, row.id) : null;
}

// Cleans up a ticket whose Discord channel could not be created (so the member can try again).
async function deleteTicket(guildId, id) {
  await db.q('delete from tickets where guild_id = $1 and id = $2', [guildId, id]);
}

module.exports = {
  KINDS,
  isKind,
  formatNo,
  channelName,
  archiveName,
  staffRoleIds,
  rowToTicket,
  get,
  getOpenByCreator,
  createTicket,
  setChannel,
  confirmTicket,
  closeTicket,
  deleteTicket,
};
