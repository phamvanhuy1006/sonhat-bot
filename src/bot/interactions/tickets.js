// Reward / sponsor / support tickets (customId prefix ticket:*, see services/ticketService.js and ui/tickets.js):
//   ticket:new:<kind>       member opens a private ticket channel (gated by the 🎁 Ticket feature)
//   ticket:confirm:<id>     the ticket creator confirms they received it
//   ticket:say:<id>         staff opens the anonymous reply modal (ticket:sayModal:<id> submits it)
//   ticket:close:<id>       staff closes reward/support tickets; sponsor tickets open ticket:closeModal:<id> (asks the amount received)
const { ChannelType, OverwriteType, PermissionFlagsBits, MessageFlags } = require('discord.js');
const db = require('../../db');
const tickets = require('../../services/ticketService');
const { KINDS, isKind, formatNo, channelName, archiveName, staffRoleIds, formatVnd, parseVnd } = tickets;
const { getConfigOrDefault } = require('../../services/guildConfigService');
const { buildTicketChannelPanel, buildSayModal, buildCloseModal } = require('../ui/tickets');
const { v2Create } = require('../ui/common');
const { isAdmin, memberRoleIds } = require('../permissions');
const { NO_PERMISSION, eph } = require('./common');
const { defang } = require('../../services/mailService');
const { logEvent, ixCtx } = require('../../eventLog');

const NO_MENTIONS = { parse: [] };
const ID_RE = /^[0-9a-f]{24}$/;
const fail = (interaction, content) => interaction.editReply({ content, allowedMentions: NO_MENTIONS });

function botIdOf(interaction) {
  return (interaction.client && interaction.client.user && interaction.client.user.id) || (interaction.guild && interaction.guild.members && interaction.guild.members.me && interaction.guild.members.me.id);
}

function isTicketStaff(interaction, config) {
  if (isAdmin(interaction.member, config, interaction.memberPermissions)) return true;
  const roles = new Set(memberRoleIds(interaction.member));
  return ((config && config.ticketStaffRoleIds) || []).some((id) => roles.has(id));
}

// The new channel's overwrites: nobody sees it except the creator, the staff roles and the bot itself.
function channelOverwrites(guild, { creatorId, staffIds, botId }) {
  const everyoneId = (guild.roles && guild.roles.everyone && guild.roles.everyone.id) || guild.id;
  const read = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ReadMessageHistory];
  const list = [
    { id: everyoneId, type: OverwriteType.Role, allow: [], deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] },
    { id: creatorId, type: OverwriteType.Member, allow: read, deny: [] },
  ];
  for (const id of staffIds) list.push({ id, type: OverwriteType.Role, allow: read, deny: [] });
  if (botId) list.push({ id: botId, type: OverwriteType.Member, allow: [...read, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages], deny: [] });
  return list;
}

function ticketTopic(ticket, kind) {
  return `Ticket ${formatNo(ticket.no)} · ${KINDS[kind].label} · người tạo ${ticket.creatorId}`;
}

async function onNew(interaction, kind) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!isKind(kind)) return fail(interaction, '❌ Loại ticket không hợp lệ.');
  const guildId = interaction.guildId;
  const creatorId = interaction.user.id;
  const config = (await getConfigOrDefault(guildId)) || {};
  const staffIds = staffRoleIds(config);
  if (!staffIds.length) {
    return fail(interaction, '⚠️ Ticket chưa được cấu hình: chưa có role nhân viên phát thưởng. Hãy báo quản lý vào /setup → 🧩 Tính năng → 🎁 Cấu hình ticket.');
  }
  const existing = await tickets.getOpenByCreator(guildId, creatorId);
  if (existing) {
    return fail(interaction, `⏳ Bạn đang có ticket ${formatNo(existing.no)} đang mở${existing.channelId ? ` tại <#${existing.channelId}>` : ''}. Hãy xong ticket đó trước khi tạo ticket mới.`);
  }
  let ticket;
  try {
    ticket = await tickets.createTicket({ guildId, kind, creatorId });
  } catch (err) {
    if (db.isUniqueViolation(err)) {
      const again = await tickets.getOpenByCreator(guildId, creatorId);
      if (again) return fail(interaction, `⏳ Bạn đang có ticket ${formatNo(again.no)} đang mở${again.channelId ? ` tại <#${again.channelId}>` : ''}. Hãy xong ticket đó trước khi tạo ticket mới.`);
    }
    throw err;
  }
  let channel = null;
  try {
    channel = await interaction.guild.channels.create({
      name: channelName(kind, ticket.no),
      type: ChannelType.GuildText,
      topic: ticketTopic(ticket, kind),
      parent: config.ticketCategoryId || undefined,
      permissionOverwrites: channelOverwrites(interaction.guild, { creatorId, staffIds, botId: botIdOf(interaction) }),
    });
    const panel = await channel.send(v2Create(buildTicketChannelPanel(ticket)));
    ticket = await tickets.setChannel(guildId, ticket.id, channel.id, panel && panel.id);
  } catch (err) {
    if (channel && typeof channel.delete === 'function') {
      try {
        await channel.delete();
      } catch (delErr) {
        console.error('[ticket] cleanup channel:', delErr.message);
      }
    }
    await tickets.deleteTicket(guildId, ticket.id).catch((delErr) => console.error('[ticket] cleanup row:', delErr.message));
    logEvent('ticket', 'create_failed', { ...ixCtx(interaction), kind, err });
    return fail(interaction, '❌ Không tạo được kênh ticket. Hãy báo quản lý kiểm tra quyền của bot (Quản lý kênh, Tạo kênh).');
  }
  logEvent('ticket', 'created', { ...ixCtx(interaction), kind, no: ticket.no, channel: channel.id });
  return fail(interaction, `✅ Đã tạo ticket ${formatNo(ticket.no)} (${KINDS[kind].label}) tại <#${channel.id}>.\nHãy gửi **ID game + tên nhân vật (ING) + ${KINDS[kind].request}** trong kênh đó.`);
}

async function onConfirm(interaction, id) {
  const ticket = ID_RE.test(id) ? await tickets.get(interaction.guildId, id) : null;
  if (!ticket) return interaction.reply(eph('❌ Ticket không tồn tại.'));
  if (interaction.user.id !== ticket.creatorId) return interaction.reply(eph('⛔ Chỉ người tạo ticket mới bấm xác nhận.'));
  if (ticket.status !== 'open') return interaction.reply(eph(`🔒 Ticket ${formatNo(ticket.no)} đã đóng.`));
  await interaction.deferUpdate();
  const updated = await tickets.confirmTicket(interaction.guildId, id, interaction.user.id);
  if (!updated) {
    const current = await tickets.get(interaction.guildId, id);
    if (current) return interaction.editReply(buildTicketChannelPanel(current));
    return interaction.followUp(eph('❌ Ticket không còn tồn tại.'));
  }
  if (!ticket.confirmedAt) logEvent('ticket', 'confirmed', { ...ixCtx(interaction), no: updated.no, kind: updated.kind });
  return interaction.editReply(buildTicketChannelPanel(updated));
}

async function onSay(interaction, id) {
  const config = (await getConfigOrDefault(interaction.guildId)) || {};
  if (!isTicketStaff(interaction, config)) return interaction.reply(eph(NO_PERMISSION));
  const ticket = ID_RE.test(id) ? await tickets.get(interaction.guildId, id) : null;
  if (!ticket) return interaction.reply(eph('❌ Ticket không tồn tại.'));
  if (ticket.status !== 'open') return interaction.reply(eph(`🔒 Ticket ${formatNo(ticket.no)} đã đóng.`));
  return interaction.showModal(buildSayModal(ticket));
}

async function onSaySubmit(interaction, id) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const config = (await getConfigOrDefault(interaction.guildId)) || {};
  if (!isTicketStaff(interaction, config)) return fail(interaction, NO_PERMISSION);
  const ticket = ID_RE.test(id) ? await tickets.get(interaction.guildId, id) : null;
  if (!ticket) return fail(interaction, '❌ Ticket không tồn tại.');
  if (ticket.status !== 'open') return fail(interaction, `🔒 Ticket ${formatNo(ticket.no)} đã đóng.`);
  const raw = interaction.fields && typeof interaction.fields.getTextInputValue === 'function' ? interaction.fields.getTextInputValue('text') : '';
  const text = String(raw || '').trim();
  if (!text) return fail(interaction, '⚠️ Chưa nhập nội dung.');
  if (!ticket.channelId) return fail(interaction, '❌ Không tìm thấy kênh ticket.');
  const k = KINDS[ticket.kind] || KINDS.support;
  let channel;
  try {
    channel = await interaction.client.channels.fetch(ticket.channelId);
    // Sent by the bot under a generic staff title: the creator never sees which manager wrote it.
    await channel.send({ content: `${k.emoji} **${k.staffLabel}:**\n${defang(text)}`, allowedMentions: NO_MENTIONS });
  } catch (err) {
    console.error('[ticket] anonymous message:', err.message);
    logEvent('ticket', 'say_failed', { ...ixCtx(interaction), no: ticket.no, channel: ticket.channelId, err });
    return fail(interaction, '❌ Không gửi được tin nhắn vào kênh ticket. Kiểm tra quyền của bot.');
  }
  logEvent('ticket', 'staff_message', { ...ixCtx(interaction), no: ticket.no, kind: ticket.kind });
  return fail(interaction, `✅ Đã gửi ẩn danh vào ticket ${formatNo(ticket.no)}.`);
}

async function closeCore(interaction, config, found, amountVnd) {
  const closed = await tickets.closeTicket(interaction.guildId, found.id, interaction.user.id, amountVnd);
  if (!closed) return { alreadyClosed: true, current: await tickets.get(interaction.guildId, found.id) };

  const warnings = [];
  const guild = interaction.guild;
  const everyoneId = (guild && guild.roles && guild.roles.everyone && guild.roles.everyone.id) || (guild && guild.id);
  let channel = null;
  if (closed.channelId) {
    try {
      channel = await interaction.client.channels.fetch(closed.channelId);
    } catch (err) {
      warnings.push('Không tìm thấy kênh ticket để lưu trữ.');
      logEvent('ticket', 'channel_missing', { ...ixCtx(interaction), no: closed.no, channel: closed.channelId, err });
    }
  }
  if (channel) {
    // Hide from the creator first: that is the member-visible part of closing.
    try {
      await channel.permissionOverwrites.edit(closed.creatorId, { ViewChannel: false, SendMessages: false }, { type: OverwriteType.Member });
    } catch (err) {
      warnings.push('Không ẩn được kênh khỏi người tạo (bot thiếu Quản lý kênh) — người tạo vẫn có thể thấy kênh.');
      logEvent('ticket', 'hide_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, err });
    }
    if (everyoneId) {
      try {
        await channel.permissionOverwrites.edit(everyoneId, { ViewChannel: false, SendMessages: false }, { type: OverwriteType.Role });
      } catch (err) {
        console.error('[ticket] hide from everyone:', err.message);
      }
    }
    for (const roleId of staffRoleIds(config)) {
      if (roleId === everyoneId) continue;
      try {
        await channel.permissionOverwrites.edit(
          roleId,
          { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true },
          { type: OverwriteType.Role }
        );
      } catch (err) {
        console.error('[ticket] staff overwrite:', err.message);
      }
    }
    try {
      if (typeof channel.setName === 'function') await channel.setName(archiveName(closed.kind, closed.no));
    } catch (err) {
      warnings.push('Không đổi tên được kênh lưu trữ.');
      logEvent('ticket', 'rename_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, err });
    }
    if (config.ticketArchiveCategoryId) {
      try {
        if (typeof channel.setParent === 'function') await channel.setParent(config.ticketArchiveCategoryId, { lockPermissions: false });
      } catch (err) {
        warnings.push('Không chuyển được kênh vào nhóm lưu trữ.');
        logEvent('ticket', 'archive_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, category: config.ticketArchiveCategoryId, err });
      }
    }
  }

  let notified = 'skipped';
  const noticeChannelId = config.ticketNoticeChannelId || config.announceChannelId;
  if (noticeChannelId) {
    try {
      const announce = await interaction.client.channels.fetch(noticeChannelId);
      const k = KINDS[closed.kind] || KINDS.support;
      const notice = closed.kind === 'sponsor' && closed.amountVnd
        ? `<@${closed.creatorId}> ${k.doneNotice} ${formatVnd(closed.amountVnd)}`
        : `<@${closed.creatorId}> ${k.doneNotice}`;
      await announce.send({ content: notice, allowedMentions: { users: [closed.creatorId], parse: [] } });
      notified = 'sent';
    } catch (err) {
      notified = 'failed';
      warnings.push('Không đăng được thông báo đóng ticket ở kênh thông báo.');
      logEvent('ticket', 'notice_failed', { ...ixCtx(interaction), no: closed.no, channel: noticeChannelId, err });
    }
  }
  logEvent('ticket', 'closed', { ...ixCtx(interaction), no: closed.no, kind: closed.kind, channel: closed.channelId, notified, noticeChannel: noticeChannelId || undefined, amountVnd: closed.amountVnd || undefined });
  return { closed, channel, warnings, notified };
}

async function onClose(interaction, id) {
  const config = (await getConfigOrDefault(interaction.guildId)) || {};
  if (!isTicketStaff(interaction, config)) return interaction.reply(eph(NO_PERMISSION));
  const found = ID_RE.test(id) ? await tickets.get(interaction.guildId, id) : null;
  if (!found) return interaction.reply(eph('❌ Ticket không tồn tại.'));
  if (found.status !== 'open') return interaction.reply(eph(`🔒 Ticket ${formatNo(found.no)} đã đóng.`));
  if (found.kind === 'sponsor') return interaction.showModal(buildCloseModal(found));
  await interaction.deferUpdate();
  const res = await closeCore(interaction, config, found, null);
  if (res.alreadyClosed) {
    if (res.current) await interaction.editReply(buildTicketChannelPanel(res.current));
    return interaction.followUp(eph(`🔒 Ticket ${formatNo(found.no)} đã được đóng.`));
  }
  try {
    await interaction.editReply(buildTicketChannelPanel(res.closed));
  } catch (err) {
    console.error('[ticket] panel after close:', err.message);
  }
  if (res.warnings.length) {
    try {
      await interaction.followUp(eph(`⚠️ Đã đóng ticket ${formatNo(res.closed.no)} nhưng:\n- ${res.warnings.join('\n- ')}`, { allowedMentions: NO_MENTIONS }));
    } catch (err) {
      console.error('[ticket] close warning:', err.message);
    }
  }
}

async function onCloseSubmit(interaction, id) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const config = (await getConfigOrDefault(interaction.guildId)) || {};
  if (!isTicketStaff(interaction, config)) return fail(interaction, NO_PERMISSION);
  const found = ID_RE.test(id) ? await tickets.get(interaction.guildId, id) : null;
  if (!found) return fail(interaction, '❌ Ticket không tồn tại.');
  if (found.status !== 'open') return fail(interaction, `🔒 Ticket ${formatNo(found.no)} đã đóng.`);
  if (found.kind !== 'sponsor') return fail(interaction, '❌ Ticket này không phải ticket tài trợ.');
  const raw = interaction.fields && typeof interaction.fields.getTextInputValue === 'function' ? interaction.fields.getTextInputValue('amount') : '';
  const amount = parseVnd(raw);
  if (!amount) return fail(interaction, '⚠️ Số tiền không hợp lệ. Nhập số VND, ví dụ 100000.');
  const res = await closeCore(interaction, config, found, amount);
  if (res.alreadyClosed) return fail(interaction, `🔒 Ticket ${formatNo(found.no)} đã được đóng.`);
  const warnings = [...res.warnings];
  if (res.channel && res.closed.messageId) {
    try {
      await res.channel.messages.edit(res.closed.messageId, buildTicketChannelPanel(res.closed));
    } catch (err) {
      warnings.push('Không cập nhật được bảng ticket trong kênh.');
      console.error('[ticket] panel after close:', err.message);
    }
  }
  if (warnings.length) return fail(interaction, `⚠️ Đã đóng ticket ${formatNo(res.closed.no)} nhưng:\n- ${warnings.join('\n- ')}`);
  return fail(interaction, `✅ Đã đóng ticket ${formatNo(res.closed.no)}${res.notified === 'sent' ? ' và đã gửi thông báo' : ''}.`);
}

async function handle(interaction, parts) {
  const action = parts[1];
  const id = parts[2];
  switch (action) {
    case 'new':
      return onNew(interaction, id);
    case 'confirm':
      return onConfirm(interaction, id);
    case 'say':
      return onSay(interaction, id);
    case 'sayModal':
      return onSaySubmit(interaction, id);
    case 'close':
      return onClose(interaction, id);
    case 'closeModal':
      return onCloseSubmit(interaction, id);
    default:
      return undefined;
  }
}

module.exports = { handle, isTicketStaff, channelOverwrites };
