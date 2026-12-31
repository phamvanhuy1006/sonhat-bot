// Ticket screens (pure: no Discord client, no DB):
// public panel:   ticket:new:reward | ticket:new:sponsor | ticket:new:support
// inside a ticket: ticket:confirm:<id> (creator) | ticket:say:<id> + modal ticket:sayModal:<id> (staff) | ticket:close:<id> (staff)
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, ModalBuilder, LabelBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { textDisplay, separator, v2Payload } = require('./common');
const { discordTs } = require('../../utils/time');
const { KINDS, DEFAULT_STAFF_NAME, staffLabelOf, formatNo, archiveName, formatVnd } = require('../../services/ticketService');

const BOARD_COLOR = 0x5865f2;
const OPEN_COLOR = 0x2ecc71;
const CONFIRMED_COLOR = 0x3498db;
const CLOSED_COLOR = 0x7f8c8d;

const button = (id, label, style = ButtonStyle.Secondary, disabled = false) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
const ts = (value) => discordTs(value instanceof Date ? value : new Date(value), 'f');

// The public panel pinning the three entry buttons.
function buildTicketBoard() {
  const container = new ContainerBuilder()
    .setAccentColor(BOARD_COLOR)
    .addTextDisplayComponents(
      textDisplay(
        [
          '### 🎁 Kênh hỗ trợ & nhận thưởng',
          'ℹ️ **HƯỚNG DẪN**',
          '> Bạn muốn nhận thưởng, vui lòng nhấn **Nhận thưởng**',
          '> Bạn muốn tài trợ cho bang, vui lòng nhấn **Tài trợ**',
          '> Nếu cần hỗ trợ vui lòng nhấn **Hỗ trợ**',
        ].join('\n')
      )
    )
    .addSeparatorComponents(separator())
    .addTextDisplayComponents(
      textDisplay(
        [
          '📌 **LƯU Ý QUAN TRỌNG**',
          '> Chỉ tạo ticket khi thật sự cần thiết.',
          '> Tạo ticket để đùa hoặc vì tò mò sẽ bị xử lý.',
        ].join('\n')
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        button('ticket:new:reward', 'Nhận thưởng', ButtonStyle.Success),
        button('ticket:new:sponsor', 'Tài trợ', ButtonStyle.Danger),
        button('ticket:new:support', 'Hỗ trợ', ButtonStyle.Primary)
      )
    );
  return v2Payload([container]);
}

// The control panel inside a ticket channel. Open: creator confirms, staff answers anonymously, staff closes.
// Closed: archived card with no buttons (only managers can still read the channel).
function buildTicketChannelPanel(ticket) {
  const k = KINDS[ticket.kind] || KINDS.support;
  const closed = ticket.status === 'closed';
  const confirmed = Boolean(ticket.confirmedAt);
  const status = closed ? '🔒 Đã đóng' : confirmed ? k.confirmedStatus : '🟡 Đang mở';
  const lines = [
    `### ${k.emoji} Ticket ${formatNo(ticket.no)} · ${k.label}`,
    `👤 Người tạo: <@${ticket.creatorId}>`,
    `🕒 Mở lúc: ${ts(ticket.createdAt)}`,
    `📌 Trạng thái: ${status}`,
  ];
  if (confirmed) lines.push(`${k.confirmedAtLabel}: ${ts(ticket.confirmedAt)}`);
  if (closed && ticket.amountVnd) lines.push(`💰 Đã tài trợ: ${formatVnd(ticket.amountVnd)}`);
  if (closed) {
    if (ticket.closedAt) lines.push(`🔒 Đóng lúc: ${ts(ticket.closedAt)}${ticket.closedBy ? ` bởi <@${ticket.closedBy}>` : ''}`);
    lines.push('');
    lines.push('-# Ticket đã đóng. Thread được lưu trữ để quản lý đối chiếu khi cần.');
    if (ticket.channelId) lines.push(`#${k.emoji} Ticket ${formatNo(ticket.no)} đã đóng.`);
  } else {
    lines.push('');
    lines.push(`👉 Hãy gửi **ID game + tên nhân vật (ING) + ${k.request}** trong thread này. Nhân viên sẽ phản hồi tại đây.`);
    lines.push(confirmed ? k.confirmedHint : k.pendingHint);
  }
  const container = new ContainerBuilder()
    .setAccentColor(closed ? CLOSED_COLOR : confirmed ? CONFIRMED_COLOR : OPEN_COLOR)
    .addTextDisplayComponents(textDisplay(lines.join('\n')));
  if (!closed) {
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        button(`ticket:confirm:${ticket.id}`, k.confirmLabel, ButtonStyle.Success, confirmed),
        button(`ticket:say:${ticket.id}`, '💬 Nhắn ẩn danh', ButtonStyle.Secondary),
        button(`ticket:close:${ticket.id}`, `🔒 Đóng ticket ${formatNo(ticket.no)}`, ButtonStyle.Danger)
      )
    );
  }
  return v2Payload([container]);
}

// The staff-only record post in the TICKET HỖ TRỢ forum: same facts as the thread panel, no buttons, a link back to
// the private conversation thread (or its LƯU TRỮ TICKET copy once the thread was archived) .
function buildTicketForumRecord(ticket, { archivePostId } = {}) {
  const k = KINDS[ticket.kind] || KINDS.support;
  const closed = ticket.status === 'closed';
  const confirmed = Boolean(ticket.confirmedAt);
  const status = closed ? '🔒 Đã đóng' : confirmed ? k.confirmedStatus : '🟡 Đang mở';
  const lines = [
    `### ${k.emoji} Ticket ${formatNo(ticket.no)} · ${k.label}`,
    `👤 Chủ ticket: <@${ticket.creatorId}>`,
    `🕒 Mở lúc: ${ts(ticket.createdAt)}`,
    `📌 Trạng thái: ${status}`,
  ];
  if (confirmed) lines.push(`${k.confirmedAtLabel}: ${ts(ticket.confirmedAt)}`);
  if (closed && ticket.amountVnd) lines.push(`💰 Đã tài trợ: ${formatVnd(ticket.amountVnd)}`);
  if (closed) {
    if (ticket.closedAt) lines.push(`🔒 Đóng lúc: ${ts(ticket.closedAt)}${ticket.closedBy ? ` bởi <@${ticket.closedBy}>` : ''}`);
    if (archivePostId) lines.push(`🗂 Hội thoại lưu trữ: <#${archivePostId}>`);
    else if (ticket.channelId) lines.push(`🔗 Thread trao đổi: <#${ticket.channelId}>`);
    lines.push('');
    lines.push('-# Ticket đã đóng. Bài post được giữ lại trong kênh TICKET HỖ TRỢ để quản lý đối chiếu khi cần.');
  } else {
    if (ticket.channelId) lines.push(`🔗 Thread trao đổi: <#${ticket.channelId}>`);
    lines.push('');
    lines.push('-# Chỉ nhân viên / quản lý xem được bài post này. Trả lời và đóng ticket trong thread trao đổi ở trên.');
  }
  const container = new ContainerBuilder()
    .setAccentColor(closed ? CLOSED_COLOR : confirmed ? CONFIRMED_COLOR : OPEN_COLOR)
    .addTextDisplayComponents(textDisplay(lines.join('\n')));
  return v2Payload([container]);
}

const ARCHIVE_LIMIT = 1900; // below Discord's 2000-character message cap

function archiveAuthor(member, author) {
  const name = (member && member.displayName) || (author && (author.displayName || author.globalName || author.username)) || '';
  return String(name || '').replace(/\s+/g, ' ').trim() || 'Thành viên';
}

// The staff-only LƯU TRỮ TICKET forum post for a closed ticket: its facts plus the whole conversation, packed into
// messages under Discord's 2000-character limit. The bot's anonymous staff replies are kept exactly as sent; attachments
// are re-uploaded (`files`) so the transcript stays readable after Discord's CDN links expire.
function buildTicketArchive(ticket, messages, { botId } = {}) {
  const k = KINDS[ticket.kind] || KINDS.support;
  const header = [
    `## ${k.emoji} ${archiveName(ticket.kind, ticket.no)} · ${k.label}`,
    `👤 Chủ ticket: <@${ticket.creatorId}>`,
    `🕒 Mở lúc: ${ts(ticket.createdAt)}`,
    '📌 Trạng thái: 🔒 Đã đóng',
  ];
  if (ticket.confirmedAt) header.push(`${k.confirmedAtLabel}: ${ts(ticket.confirmedAt)}`);
  if (ticket.amountVnd) header.push(`💰 Đã tài trợ: ${formatVnd(ticket.amountVnd)}`);
  if (ticket.closedAt) header.push(`🔒 Đóng lúc: ${ts(ticket.closedAt)}${ticket.closedBy ? ` bởi <@${ticket.closedBy}>` : ''}`);
  header.push('', '**💬 Hội thoại**');

  const chunks = [];
  let cur = { lines: [], files: [], len: 0 };
  const flush = () => {
    if (!cur.lines.length) return;
    chunks.push({ content: cur.lines.join('\n'), files: cur.files });
    cur = { lines: [], files: [], len: 0 };
  };
  const pushLine = (text, files = []) => {
    const pieces = [];
    let rest = String(text ?? '');
    while (rest.length > ARCHIVE_LIMIT) {
      let cut = rest.lastIndexOf('\n', ARCHIVE_LIMIT);
      if (cut < ARCHIVE_LIMIT / 2) cut = ARCHIVE_LIMIT;
      pieces.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^\n/, '');
    }
    pieces.push(rest);
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      const need = piece.length + 1;
      const last = i === pieces.length - 1;
      const extraFiles = last ? files : [];
      if (cur.lines.length && (cur.len + need > ARCHIVE_LIMIT || cur.files.length + extraFiles.length > 10)) flush();
      cur.lines.push(piece);
      cur.len += need;
      if (last) cur.files.push(...files);
    }
  };

  for (const line of header) pushLine(line);
  let entries = 0;
  for (const m of messages || []) {
    if (!m || (ticket.messageId && m.id === ticket.messageId)) continue;
    if (typeof m.type === 'number' && m.type !== 0 && m.type !== 19) continue;
    const content = String(m.content || '').trim();
    const atts = m.attachments ? [...m.attachments.values()] : [];
    if (!content && !atts.length) continue;
    const at = m.createdTimestamp || (m.createdAt ? new Date(m.createdAt).getTime() : null);
    const stamp = at ? `${discordTs(new Date(at), 't')} ${discordTs(new Date(at), 'd')}` : '';
    const prefix = stamp ? `[${stamp}] ` : '';
    const isBot = botId && m.author && m.author.id === botId;
    const body = isBot ? content : `**${archiveAuthor(m.member, m.author)}**:${content ? ` ${content}` : ''}`;
    const lines = [`${prefix}${body}`];
    const files = [];
    for (const a of atts) {
      const url = a && (a.url || a.proxyURL);
      if (!url) continue;
      const name = (a && a.name) || 'tệp';
      lines.push(`📎 [${name}](${url})`);
      if (/^https?:\/\//.test(url)) files.push({ attachment: url, name });
    }
    lines.forEach((text, idx) => pushLine(text, idx === lines.length - 1 ? files : []));
    entries += 1;
  }
  if (!entries) pushLine('-# Không có tin nhắn nào trong thread.');
  flush();
  return { chunks };
}

// Staff modal for an anonymous reply: the bot posts the text under a generic staff name (no manager name / avatar).
function buildSayModal(ticket, config = null) {
  const staffLabel = staffLabelOf(config, ticket.kind);
  return new ModalBuilder()
    .setCustomId(`ticket:sayModal:${ticket.id}`)
    .setTitle(`Nhắn ẩn danh · Ticket ${formatNo(ticket.no)}`)
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Nội dung gửi người tạo ticket')
        .setDescription(`Bot gửi dưới tên "${staffLabel}" — người tạo không thấy tên quản lý.`)
        .setTextInputComponent(new TextInputBuilder().setCustomId('text').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1500))
    );
}

// /setup → 🎁 ticket screen: the name shown above anonymous staff replies. Empty = per-kind default.
function buildStaffNameModal(config) {
  const input = new TextInputBuilder()
    .setCustomId('name')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(40)
    .setPlaceholder(DEFAULT_STAFF_NAME);
  if (config && config.ticketStaffName) input.setValue(String(config.ticketStaffName).slice(0, 40));
  return new ModalBuilder()
    .setCustomId('setup:tknameModal')
    .setTitle('Tên nhân viên ẩn danh')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Tên hiển thị khi nhân viên trả lời ẩn danh')
        .setDescription(`Để trống = dùng tên mặc định theo loại ticket (Nhận thưởng: "${KINDS.reward.staffLabel}").`)
        .setTextInputComponent(input)
    );
}

// Staff closes a sponsor ticket: asks for the amount received so the public notice reads "@creator đã hỗ trợ 100.000 VND".
function buildCloseModal(ticket) {
  const k = KINDS[ticket.kind] || KINDS.support;
  return new ModalBuilder()
    .setCustomId(`ticket:closeModal:${ticket.id}`)
    .setTitle(`Đóng ticket ${formatNo(ticket.no)} · ${k.label}`)
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Số tiền đã nhận (VND)')
        .setDescription('Nhập số tiền người tạo đã tài trợ cho bang, ví dụ 100000.')
        .setTextInputComponent(
          new TextInputBuilder().setCustomId('amount').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(15).setPlaceholder('100000')
        )
    );
}

module.exports = { buildTicketBoard, buildTicketChannelPanel, buildTicketForumRecord, buildTicketArchive, buildSayModal, buildCloseModal, buildStaffNameModal };
