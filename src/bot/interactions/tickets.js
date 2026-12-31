// Reward / sponsor / support tickets (customId prefix ticket:*, see services/ticketService.js and ui/tickets.js):
//   ticket:new:<kind>       member opens a private ticket thread in the panel channel (gated by the 🎁 Ticket feature)
//   ticket:confirm:<id>     the ticket creator confirms they received it
//   ticket:say:<id>         staff opens the anonymous reply modal (ticket:sayModal:<id> submits it)
//   ticket:close:<id>       staff closes reward/support tickets; sponsor tickets open ticket:closeModal:<id> (asks the amount received)
const { ChannelType, OverwriteType, PermissionFlagsBits, MessageFlags } = require('discord.js');
const db = require('../../db');
const tickets = require('../../services/ticketService');
const { KINDS, FORUM_TAGS, isKind, formatNo, channelName, archiveName, archivePostName, tagOf, postName, staffRoleIds, staffLabelOf, formatVnd, parseVnd } = tickets;
const { getConfigOrDefault } = require('../../services/guildConfigService');
const { buildTicketChannelPanel, buildTicketForumRecord, buildTicketArchive, buildSayModal, buildCloseModal } = require('../ui/tickets');
const { v2Create } = require('../ui/common');
const { isAdmin, memberRoleIds } = require('../permissions');
const { NO_PERMISSION, eph } = require('./common');
const { defang } = require('../../services/mailService');
const { logEvent, ixCtx } = require('../../eventLog');

const NO_MENTIONS = { parse: [] };
const ID_RE = /^[0-9a-f]{24}$/;
const THREAD_WEEK = 10080;
// Permissions a staff role needs on the host channel to see every private ticket thread, reply and close (archive) it.
const THREAD_STAFF_ACCESS = {
  ViewChannel: true,
  SendMessages: true,
  SendMessagesInThreads: true,
  ManageThreads: true,
  ReadMessageHistory: true,
  AttachFiles: true,
  EmbedLinks: true,
};
const fail = (interaction, content) => interaction.editReply({ content, allowedMentions: NO_MENTIONS });

function isTicketStaff(interaction, config) {
  if (isAdmin(interaction.member, config, interaction.memberPermissions)) return true;
  const roles = new Set(memberRoleIds(interaction.member));
  return ((config && config.ticketStaffRoleIds) || []).some((id) => roles.has(id));
}

function isThreadChannel(channel) {
  return Boolean(channel && typeof channel.isThread === 'function' && channel.isThread());
}

const normTag = (name) => String(name || '').trim().toLocaleLowerCase('vi');

// The forum channel "TICKET HỖ TRỢ" has two tags (Nhận Thưởng / Tặng Quà). Finds them by name (case-insensitive) and
// adds whichever are missing through the channel edit (needs Manage Channels for the bot).
async function ensureForumTags(channel, names = FORUM_TAGS) {
  const want = [...new Set((names || []).filter(Boolean))];
  const ids = {};
  const warnings = [];
  if (!channel) return { ids, warnings };
  const tagsOf = (ch) => (ch && Array.isArray(ch.availableTags) ? ch.availableTags : []);
  const findOn = (ch, name) => tagsOf(ch).find((t) => t && normTag(t.name) === normTag(name));
  const missing = want.filter((name) => !findOn(channel, name));
  if (missing.length) {
    try {
      const keep = tagsOf(channel).map((t) => (t && t.id ? { id: t.id, name: t.name } : { name: t.name }));
      const edited = await channel.edit({ availableTags: [...keep, ...missing.map((name) => ({ name }))] });
      if (edited && Array.isArray(edited.availableTags) && edited.availableTags.length) {
        for (const name of want) {
          const found = findOn(edited, name) || findOn(channel, name);
          if (found && found.id) ids[name] = found.id;
        }
        return { ids, warnings };
      }
    } catch (err) {
      console.error('[ticket] forum tags:', err.message);
      warnings.push(`Không thêm được tag ${missing.map((name) => `"${name}"`).join(', ')} vào kênh <#${channel.id}> (bot thiếu quyền Quản lý kênh). Bài post được đăng không tag.`);
    }
  }
  for (const name of want) {
    const found = findOn(channel, name);
    if (found && found.id) ids[name] = found.id;
  }
  return { ids, warnings };
}

function creatorNameOf(interaction) {
  const member = interaction.member;
  const user = interaction.user || {};
  const display = (member && (member.displayName || member.nickname)) || user.globalName || user.username || '';
  return String(display || '').replace(/\s+/g, ' ').trim() || 'Thành viên';
}

// Keeps the staff-only TICKET HỖ TRỢ forum post in step with the ticket row (creator confirm, staff close).
async function updateForumRecord(client, ticket, opts = null) {
  if (!ticket || !ticket.forumPostId) return null;
  try {
    const post = await client.channels.fetch(ticket.forumPostId);
    await post.messages.edit(ticket.forumPostId, buildTicketForumRecord(ticket, opts || undefined));
    return null;
  } catch (err) {
    console.error('[ticket] forum record:', err.message);
    logEvent('ticket', 'forum_record_failed', { no: ticket.no, kind: ticket.kind, post: ticket.forumPostId, err });
    return 'Không cập nhật được bài post trong kênh TICKET HỖ TRỢ.';
  }
}

// A thread/channel deleted before the ticket was closed would keep the row open forever and block its creator from ever
// opening a new ticket: the next attempt checks the channel and closes the orphaned ticket first.
async function ticketChannelExists(client, ticket) {
  if (!ticket.channelId) return false;
  try {
    return Boolean(await client.channels.fetch(ticket.channelId, { force: true }));
  } catch (err) {
    if (err && (err.code === 10003 || err.status === 404)) return false;
    console.error('[ticket] check open ticket channel:', err.message);
    return true;
  }
}

// Threads inherit the host channel's role permissions: every staff role needs Manage Threads there to open the private
// threads and close (archive) them. Grants the overwrite when the role lacks it (needs Manage Roles for the bot).
async function ensureStaffThreadAccess(client, guild, config, channel = null) {
  const granted = [];
  const warnings = [];
  const everyoneId = (guild && guild.roles && guild.roles.everyone && guild.roles.everyone.id) || (guild && guild.id);
  const roleIds = staffRoleIds(config).filter((id) => id !== everyoneId);
  if (!roleIds.length) return { granted, warnings };
  let host = channel;
  if (!host) {
    const channelId = config.ticketChannelId || config.announceChannelId;
    if (!channelId) return { granted, warnings };
    try {
      host = await client.channels.fetch(channelId);
    } catch (err) {
      return { granted, warnings: ['Không tìm thấy kênh đặt bảng ticket để cấp quyền thread cho nhân viên.'] };
    }
  }
  const failed = [];
  for (const roleId of roleIds) {
    let has = false;
    try {
      const perms = typeof host.permissionsFor === 'function' ? host.permissionsFor(roleId) : null;
      has = Boolean(perms && typeof perms.has === 'function' && perms.has(PermissionFlagsBits.ManageThreads));
    } catch (err) {
      has = false;
    }
    if (has) continue;
    try {
      await host.permissionOverwrites.edit(roleId, THREAD_STAFF_ACCESS, { type: OverwriteType.Role });
      granted.push(roleId);
    } catch (err) {
      console.error('[ticket] staff thread access:', err.message);
      failed.push(roleId);
    }
  }
  if (failed.length) {
    warnings.push(
      `Không cấp được quyền Quản lý thread trên kênh <#${host.id}> cho role ${failed.map((id) => `<@&${id}>`).join(' ')} (bot cần quyền Quản lý role và role bot cao hơn). Hãy cấp tay cho role đó ở kênh đó: Xem kênh, Gửi tin nhắn trong thread, Quản lý thread.`
    );
  }
  return { granted, warnings };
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
  let existing = await tickets.getOpenByCreator(guildId, creatorId);
  if (existing && !(await ticketChannelExists(interaction.client, existing))) {
    const closed = await tickets.closeTicket(guildId, existing.id, null, null);
    if (closed) {
      await updateForumRecord(interaction.client, closed);
      logEvent('ticket', 'auto_closed', { ...ixCtx(interaction), no: closed.no, kind: closed.kind, channel: existing.channelId || undefined, forumPost: closed.forumPostId || undefined });
    }
    existing = null;
  }
  if (existing) {
    return fail(interaction, `⏳ Bạn đang có ticket ${formatNo(existing.no)} đang mở${existing.channelId ? ` tại <#${existing.channelId}>` : ''}. Hãy xong ticket đó trước khi tạo ticket mới.`);
  }
  const hostId = config.ticketChannelId || config.announceChannelId;
  if (!hostId) {
    return fail(interaction, '⚠️ Ticket chưa được cấu hình: chưa chọn kênh đặt bảng ticket. Hãy báo quản lý vào /setup → 🧩 Tính năng → 🎁 Cấu hình ticket.');
  }
  const forumId = config.ticketForumChannelId;
  if (!forumId) {
    return fail(interaction, '⚠️ Ticket chưa được cấu hình: chưa có kênh forum TICKET HỖ TRỢ. Hãy báo quản lý vào /setup → 🧩 Tính năng → 🎁 Cấu hình ticket → 📰 Kênh TICKET HỖ TRỢ.');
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
  let host = null;
  let forum = null;
  let thread = null;
  let forumPost = null;
  let forumTags = { ids: {}, warnings: [] };
  try {
    host = await interaction.client.channels.fetch(hostId);
    if (!host || !host.threads || typeof host.threads.create !== 'function') throw new Error('kênh đặt bảng ticket không hỗ trợ thread');
    thread = await host.threads.create({
      name: channelName(kind, ticket.no),
      type: ChannelType.PrivateThread,
      invitable: false,
      autoArchiveDuration: THREAD_WEEK,
    });
    await thread.members.add(creatorId);
    const panel = await thread.send(v2Create(buildTicketChannelPanel(ticket)));
    ticket = await tickets.setChannel(guildId, ticket.id, thread.id, panel && panel.id);

    forum = await interaction.client.channels.fetch(forumId);
    if (!forum || forum.type !== ChannelType.GuildForum || !forum.threads || typeof forum.threads.create !== 'function') {
      throw new Error('kênh TICKET HỖ TRỢ không phải kênh forum');
    }
    forumTags = await ensureForumTags(forum, FORUM_TAGS);
    const tagName = tagOf(kind);
    const tagId = tagName ? forumTags.ids[tagName] : null;
    const postOpts = {
      name: postName(ticket.no, creatorNameOf(interaction)),
      autoArchiveDuration: THREAD_WEEK,
      message: v2Create(buildTicketForumRecord(ticket)),
    };
    if (tagId) postOpts.appliedTags = [tagId];
    forumPost = await forum.threads.create(postOpts);
    ticket = await tickets.setForumPost(guildId, ticket.id, forumPost.id);
  } catch (err) {
    if (forumPost && typeof forumPost.delete === 'function') {
      try {
        await forumPost.delete();
      } catch (delErr) {
        console.error('[ticket] cleanup forum post:', delErr.message);
      }
    }
    if (thread && typeof thread.delete === 'function') {
      try {
        await thread.delete();
      } catch (delErr) {
        console.error('[ticket] cleanup thread:', delErr.message);
      }
    }
    await tickets.deleteTicket(guildId, ticket.id).catch((delErr) => console.error('[ticket] cleanup row:', delErr.message));
    logEvent('ticket', 'create_failed', { ...ixCtx(interaction), kind, host: hostId, forum: forumId, channel: thread && thread.id, post: forumPost && forumPost.id, err });
    return fail(interaction, '❌ Không tạo được thread ticket trong kênh đặt bảng hoặc bài post trong kênh TICKET HỖ TRỢ. Hãy báo quản lý kiểm tra quyền của bot ở hai kênh đó (Tạo thread riêng tư, Tạo bài post, Gửi tin nhắn trong thread, Quản lý kênh).');
  }
  const access = await ensureStaffThreadAccess(interaction.client, interaction.guild, config, host);
  const forumAccess = await ensureStaffThreadAccess(interaction.client, interaction.guild, config, forum);
  const warnings = [...access.warnings, ...forumAccess.warnings, ...forumTags.warnings];
  logEvent('ticket', 'created', { ...ixCtx(interaction), kind, no: ticket.no, channel: thread.id, forumPost: forumPost.id, granted: access.granted.length || undefined, forumGranted: forumAccess.granted.length || undefined });
  const warn = warnings.length ? `\n⚠️ ${warnings.join('\n⚠️ ')}` : '';
  return fail(interaction, `✅ Đã tạo ticket ${formatNo(ticket.no)} (${KINDS[kind].label}) tại <#${thread.id}>.\nHãy gửi **ID game + tên nhân vật (ING) + ${KINDS[kind].request}** trong thread đó.${warn}`);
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
  await updateForumRecord(interaction.client, updated);
  return interaction.editReply(buildTicketChannelPanel(updated));
}

async function onSay(interaction, id) {
  const config = (await getConfigOrDefault(interaction.guildId)) || {};
  if (!isTicketStaff(interaction, config)) return interaction.reply(eph(NO_PERMISSION));
  const ticket = ID_RE.test(id) ? await tickets.get(interaction.guildId, id) : null;
  if (!ticket) return interaction.reply(eph('❌ Ticket không tồn tại.'));
  if (ticket.status !== 'open') return interaction.reply(eph(`🔒 Ticket ${formatNo(ticket.no)} đã đóng.`));
  return interaction.showModal(buildSayModal(ticket, config));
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
  if (!ticket.channelId) return fail(interaction, '❌ Không tìm thấy thread ticket.');
  const k = KINDS[ticket.kind] || KINDS.support;
  let channel;
  try {
    channel = await interaction.client.channels.fetch(ticket.channelId);
    // Sent by the bot under a generic staff title: the creator never sees which manager wrote it.
    await channel.send({ content: `${k.emoji} **${staffLabelOf(config, ticket.kind)}:**\n${defang(text)}`, allowedMentions: NO_MENTIONS });
  } catch (err) {
    console.error('[ticket] anonymous message:', err.message);
    logEvent('ticket', 'say_failed', { ...ixCtx(interaction), no: ticket.no, channel: ticket.channelId, err });
    return fail(interaction, '❌ Không gửi được tin nhắn vào thread ticket. Kiểm tra quyền của bot.');
  }
  logEvent('ticket', 'staff_message', { ...ixCtx(interaction), no: ticket.no, kind: ticket.kind });
  return fail(interaction, `✅ Đã gửi ẩn danh vào ticket ${formatNo(ticket.no)}.`);
}

const ARCHIVE_MAX_PAGES = 20;

// Every message of a ticket thread, oldest first (Discord returns batches newest first).
async function fetchThreadMessages(channel) {
  const batches = [];
  let before;
  for (let page = 0; page < ARCHIVE_MAX_PAGES; page++) {
    const fetched = await channel.messages.fetch({ limit: 100, before });
    if (!fetched || !fetched.size) break;
    const list = [...fetched.values()];
    const oldest = list[list.length - 1] && list[list.length - 1].id;
    list.reverse();
    batches.unshift(list);
    if (fetched.size < 100 || !oldest || oldest === before) break;
    before = oldest;
  }
  return batches.flat();
}

async function archiveCreatorName(interaction, ticket) {
  try {
    const members = interaction.guild && interaction.guild.members;
    if (members && typeof members.fetch === 'function') {
      const member = await members.fetch(ticket.creatorId);
      const name = member && ((member.displayName || member.nickname) || (member.user && (member.user.globalName || member.user.username)));
      if (name) return name;
    }
  } catch (err) {
    console.error('[ticket] archive creator name:', err.message);
  }
  return 'Thành viên';
}

// Copies the closed ticket's thread into one post of the staff-only LƯU TRỮ TICKET forum. Fails closed (returns
// ok:false) so the caller can archive the thread in place instead. Deleting the source thread is the caller's job.
async function archiveThreadToForum(interaction, config, closed, channel) {
  const archiveId = config.ticketArchiveForumChannelId;
  let forum = null;
  try {
    forum = await interaction.client.channels.fetch(archiveId);
    if (!forum || forum.type !== ChannelType.GuildForum || !forum.threads || typeof forum.threads.create !== 'function') {
      throw new Error('kênh LƯU TRỮ TICKET không phải kênh forum');
    }
  } catch (err) {
    console.error('[ticket] archive forum:', err.message);
    logEvent('ticket', 'archive_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, forum: archiveId, err });
    return { ok: false, warning: 'Không tìm thấy kênh forum LƯU TRỮ TICKET (có thể đã bị xoá) — ticket vẫn được lưu trữ tại chỗ. Báo quản lý tạo lại bằng 🗂 Kênh lưu trữ ticket.' };
  }
  let messages;
  try {
    messages = await fetchThreadMessages(channel);
  } catch (err) {
    console.error('[ticket] archive messages:', err.message);
    logEvent('ticket', 'archive_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, forum: archiveId, err });
    return { ok: false, warning: 'Không đọc được tin nhắn trong thread ticket để lưu trữ — ticket vẫn được lưu trữ tại chỗ.' };
  }
  const { chunks } = buildTicketArchive(closed, messages, { botId: interaction.client.user && interaction.client.user.id });
  const name = archivePostName(closed.kind, closed.no, await archiveCreatorName(interaction, closed));
  const warnings = [];
  let post = null;
  try {
    const [first, ...rest] = chunks;
    try {
      post = await forum.threads.create({
        name,
        autoArchiveDuration: THREAD_WEEK,
        message: { content: first.content, allowedMentions: NO_MENTIONS, ...(first.files.length ? { files: first.files } : {}) },
      });
    } catch (err) {
      if (!first.files.length) throw err;
      console.error('[ticket] archive files:', err.message);
      post = await forum.threads.create({ name, autoArchiveDuration: THREAD_WEEK, message: { content: first.content, allowedMentions: NO_MENTIONS } });
      warnings.push('Một số tệp đính kèm không tải lại được vào bài lưu trữ (link gốc vẫn còn trong nội dung).');
    }
    for (const chunk of rest) {
      try {
        await post.send({ content: chunk.content, allowedMentions: NO_MENTIONS, ...(chunk.files.length ? { files: chunk.files } : {}) });
      } catch (err) {
        if (!chunk.files.length) throw err;
        console.error('[ticket] archive files:', err.message);
        await post.send({ content: chunk.content, allowedMentions: NO_MENTIONS });
        warnings.push('Một số tệp đính kèm không tải lại được vào bài lưu trữ (link gốc vẫn còn trong nội dung).');
      }
    }
  } catch (err) {
    if (post && typeof post.delete === 'function') {
      try {
        await post.delete();
      } catch (delErr) {
        console.error('[ticket] cleanup archive post:', delErr.message);
      }
    }
    console.error('[ticket] archive post:', err.message);
    logEvent('ticket', 'archive_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, forum: archiveId, err });
    return { ok: false, warning: 'Không lưu được hội thoại vào kênh LƯU TRỮ TICKET (kiểm tra quyền của bot ở kênh đó) — ticket vẫn được lưu trữ tại chỗ.' };
  }
  return { ok: true, postId: post.id, warnings, messages: messages.length, chunks: chunks.length };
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
      warnings.push('Không tìm thấy thread / kênh ticket để lưu trữ.');
      logEvent('ticket', 'channel_missing', { ...ixCtx(interaction), no: closed.no, channel: closed.channelId, err });
    }
  }
  // Thread tickets are archived only after the panel message is edited (archived threads are read-only): the caller
  // runs archive() once the panel is updated. Legacy channel tickets are closed right here.
  let archive = null;
  if (isThreadChannel(channel)) {
    try {
      await channel.members.remove(closed.creatorId);
    } catch (err) {
      warnings.push('Không gỡ được người tạo khỏi thread (bot thiếu quyền Quản lý thread) — người tạo vẫn có thể thấy thread.');
      logEvent('ticket', 'hide_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, err });
    }
    try {
      if (typeof channel.setName === 'function') await channel.setName(archiveName(closed.kind, closed.no));
    } catch (err) {
      warnings.push('Không đổi tên được thread lưu trữ.');
      logEvent('ticket', 'rename_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, err });
    }
    const archiveInPlace = async () => {
      try {
        await channel.edit({ locked: true, archived: true });
        return { warnings: [], moved: false };
      } catch (err) {
        logEvent('ticket', 'archive_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, err });
        return { warnings: ['Không khoá / lưu trữ được thread ticket (bot thiếu quyền Quản lý thread) — thread vẫn đang mở.'], moved: false };
      }
    };
    // Response to the interaction has to go out before the source thread is deleted (a follow-up on a deleted channel
    // fails with Unknown Channel), hence the beforeDelete hook.
    archive = async (beforeDelete) => {
      if (!config.ticketArchiveForumChannelId) return archiveInPlace();
      const archiveId = config.ticketArchiveForumChannelId;
      const moved = await archiveThreadToForum(interaction, config, closed, channel);
      if (!moved.ok) {
        const fallback = await archiveInPlace();
        return { warnings: [moved.warning, ...fallback.warnings], moved: false };
      }
      const archiveWarnings = [...moved.warnings];
      logEvent('ticket', 'archived', { ...ixCtx(interaction), no: closed.no, kind: closed.kind, channel: channel.id, forum: archiveId, post: moved.postId, messages: moved.messages, chunks: moved.chunks });
      const recordWarn = await updateForumRecord(interaction.client, closed, { archivePostId: moved.postId });
      if (recordWarn) archiveWarnings.push(recordWarn);
      if (typeof beforeDelete === 'function') await beforeDelete({ warnings: archiveWarnings, moved: true });
      try {
        await channel.delete();
      } catch (err) {
        console.error('[ticket] archive delete thread:', err.message);
        logEvent('ticket', 'archive_delete_failed', { ...ixCtx(interaction), no: closed.no, channel: channel.id, forum: archiveId, post: moved.postId, err });
        const fallback = await archiveInPlace();
        return {
          warnings: [...archiveWarnings, 'Đã lưu hội thoại vào kênh LƯU TRỮ TICKET nhưng không xoá được thread ticket khỏi kênh đặt bảng (bot thiếu quyền Quản lý thread).', ...fallback.warnings],
          moved: false,
        };
      }
      return { warnings: archiveWarnings, moved: true };
    };
  } else if (channel) {
    // Legacy channel tickets created before the thread switch: old overwrite logic, still hidden + moved to the archive category.
    try {
      await channel.permissionOverwrites.edit(closed.creatorId, { ViewChannel: false, SendMessages: false }, { type: OverwriteType.Member });
    } catch (err) {
      warnings.push('Không ẩn được kênh khỏi người tạo (bot thiếu quyền Quản lý role / Quản lý kênh, hoặc role của bot thấp hơn người tạo) — người tạo vẫn có thể thấy kênh.');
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
      // Admin notice, not a shout-out to the creator: pings the admin roles only and keeps the creator un-pinged.
      const adminIds = (config.adminRoleIds || []).filter(Boolean);
      const ping = adminIds.map((id) => `<@&${id}>`).join(' ');
      const lines = [`${ping ? `${ping} ` : ''}${k.emoji} Ticket ${formatNo(closed.no)} · ${k.label} đã đóng`];
      lines.push(`👤 Chủ ticket: <@${closed.creatorId}>`);
      if (closed.closedBy) lines.push(`🔒 Đóng bởi: <@${closed.closedBy}>`);
      if (closed.kind === 'sponsor' && closed.amountVnd) lines.push(`💰 Đã tài trợ: ${formatVnd(closed.amountVnd)}`);
      if (closed.forumPostId) lines.push(`📰 Bài post: <#${closed.forumPostId}>`);
      await announce.send({ content: lines.join('\n'), allowedMentions: { roles: adminIds, parse: [] } });
      notified = 'sent';
    } catch (err) {
      notified = 'failed';
      warnings.push('Không đăng được thông báo đóng ticket ở kênh thông báo.');
      logEvent('ticket', 'notice_failed', { ...ixCtx(interaction), no: closed.no, channel: noticeChannelId, err });
    }
  }
  let thanked = 'skipped';
  if (closed.kind === 'sponsor' && closed.amountVnd && config.ticketThanksChannelId) {
    try {
      const thanks = await interaction.client.channels.fetch(config.ticketThanksChannelId);
      // Public thank-you for gift donors: pings the donor only (unlike the admin-only close notice above).
      const lines = [
        `💝 **Cảm ơn <@${closed.creatorId}> đã tặng quà cho bang!**`,
        `🤝 Ticket ${formatNo(closed.no)} · ${KINDS.sponsor.label}`,
        `💰 Đã tài trợ: **${formatVnd(closed.amountVnd)}**`,
      ];
      await thanks.send({ content: lines.join('\n'), allowedMentions: { users: [closed.creatorId], parse: [] } });
      thanked = 'sent';
    } catch (err) {
      thanked = 'failed';
      warnings.push('Không đăng được lời cảm ơn vào kênh cảm ơn tặng quà.');
      logEvent('ticket', 'thanks_failed', { ...ixCtx(interaction), no: closed.no, channel: config.ticketThanksChannelId, err });
    }
  }
  const forumWarn = await updateForumRecord(interaction.client, closed);
  if (forumWarn) warnings.push(forumWarn);
  logEvent('ticket', 'closed', { ...ixCtx(interaction), no: closed.no, kind: closed.kind, channel: closed.channelId, forumPost: closed.forumPostId || undefined, notified, noticeChannel: noticeChannelId || undefined, thanked, thanksChannel: config.ticketThanksChannelId || undefined, amountVnd: closed.amountVnd || undefined });
  return { closed, channel, warnings, notified, thanked, archive };
}

// send(warnings, moved) delivers the staff-facing response; it runs once with the pre-delete state when the thread
// is about to be deleted, and again only if finishing (thread delete / in-place fallback) added new warnings.
async function finishClose(interaction, res, send) {
  const base = [...res.warnings];
  if (!res.archive) {
    if (send) await send(base, false);
    return;
  }
  let preSent = false;
  let preCount = 0;
  const done = await res.archive(async (pre) => {
    preCount = (pre.warnings || []).length;
    if (send) preSent = Boolean(await send([...base, ...pre.warnings], Boolean(pre.moved)));
  });
  const doneWarnings = done.warnings || [];
  if (!preSent || doneWarnings.length > preCount) {
    if (send) await send([...base, ...doneWarnings], Boolean(done.moved));
  }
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
  await finishClose(interaction, res, async (warnings, moved) => {
    if (warnings.length) {
      try {
        await interaction.followUp(eph(`⚠️ Đã đóng ticket ${formatNo(res.closed.no)} nhưng:\n- ${warnings.join('\n- ')}`, { allowedMentions: NO_MENTIONS }));
      } catch (err) {
        console.error('[ticket] close warning:', err.message);
      }
      return true;
    }
    if (moved) {
      try {
        await interaction.followUp(eph(`✅ Đã đóng ticket ${formatNo(res.closed.no)} và lưu hội thoại vào kênh LƯU TRỮ TICKET.`, { allowedMentions: NO_MENTIONS }));
      } catch (err) {
        console.error('[ticket] close archive notice:', err.message);
      }
      return true;
    }
    return false;
  });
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
      warnings.push('Không cập nhật được bảng ticket.');
      console.error('[ticket] panel after close:', err.message);
    }
  }
  await finishClose(interaction, { ...res, warnings }, async (allWarnings, moved) => {
    if (allWarnings.length) await fail(interaction, `⚠️ Đã đóng ticket ${formatNo(res.closed.no)} nhưng:\n- ${allWarnings.join('\n- ')}`);
    else await fail(interaction, `✅ Đã đóng ticket ${formatNo(res.closed.no)}${moved ? ', lưu hội thoại vào kênh LƯU TRỮ TICKET' : ''}${res.notified === 'sent' ? ' và đã gửi thông báo' : ''}${res.thanked === 'sent' ? ', đã đăng lời cảm ơn tặng quà' : ''}.`);
    return true;
  });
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

module.exports = { handle, isTicketStaff, ensureStaffThreadAccess, ensureForumTags, isThreadChannel, THREAD_STAFF_ACCESS };
