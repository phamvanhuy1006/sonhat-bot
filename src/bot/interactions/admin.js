const { MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const warService = require('../../services/warService');
const { listRegistrations, summarize } = require('../../services/registrationService');
const { getConfigOrDefault, updateConfig, parseSettings } = require('../../services/guildConfigService');
const feed = require('../../services/reportFeed');
const { parseTarget } = require('../../services/headcountService');
const { layoutOf } = require('../../services/teamService');
const { parseLocalDateTime, formatLocalDateTime, formatDayTime, discordTs } = require('../../utils/time');
const { isAdmin } = require('../permissions');
const { buildCreateModal, buildSettingsModal, buildOffWarnModal } = require('../ui/settingsModal');
const { postWarMessage, moveWarMessage, scheduleRefresh, schedulePanelRefresh, refreshNow, refreshPanelNow } = require('../refresher');
const { NO_PERMISSION, eph } = require('./common');
const { stylesOf, autoEmojiNames } = require('../classStyle');
const { noteState } = require('../gameNames');
const { ensureMembers, MEMBERS_WARNING } = require('../memberCache');
const { memberInfo, groupUnregistered, tracked } = require('../../services/rosterService');
const { buildUnregView, buildUnregNotice, splitByGame, NO_ROLE } = require('../ui/unreg');
const { buildRolesView } = require('../ui/panel');
const memberSync = require('../../services/memberSync');
const { isComplete } = require('../memberCache');
const gameRoster = require('./gameRoster');
const gameMap = require('./gameMap');
const depart = require('./depart');
const gameRename = require('./gameRename');
const regExport = require('./regExport');
const report = require('./report');
const reportImport = require('./reportImport');
const db = require('../../db');
const gameRosterService = require('../../services/gameRosterService');
const { buildDepartDone, messageTexts } = require('../ui/departNotice');
const { setupView } = require('./setup');
const { logEvent, ixCtx } = require('../../eventLog');

const NO_EVENT = 'Chưa có bang chiến nào đang diễn ra.';

function countsLine(regs) {
  const s = summarize(regs);
  return `✅ ${s.join} · ❌ ${s.absent}`;
}

// The match time is fixed by the guild schedule (earliest start in the future); the admin only picks the deadline.
async function showCreateModal(interaction, config, kind = 'war') {
  const scrim = kind === 'scrim';
  const branch = kind === 'branch';
  if (scrim && !(config.schedule.scrim && config.schedule.scrim.enabled)) return interaction.reply(eph('⚠️ Scrim đang tắt. Bật ở ⚙️ Cài đặt trước.'));
  if (branch && !warService.isBranchMode(config)) return interaction.reply(eph('⚠️ Chưa chọn role bang nhánh. Dùng bảng điều khiển → 🎭 Role thành viên (hoặc /setup → 🚪 Cổng vào → 🌿 Bang nhánh) trước.'));
  if (branch && !config.branchWarChannelId) return interaction.reply(eph('⚠️ Chưa chọn kênh báo danh bang nhánh. Dùng /setup → 🚪 Cổng vào → 🌿 Bang nhánh trước.'));
  const schedule = scrim ? config.schedule.scrim : config.schedule;
  const { warStart, deadline } = scrim ? warService.computeScrimCycle(schedule, new Date()) : warService.computeCycle(schedule, new Date());
  return interaction.showModal(
    buildCreateModal({ deadline: formatLocalDateTime(deadline), war: warService.formatWarWindow(warStart, schedule), scrim, branch })
  );
}

// Reply for a week that already has its war: never create a second one. When the war message sits in another channel than
// the current announce channel (open/locked event) a button offers to move it.
function existingWeekReply(event, config) {
  const link = warService.messageLink(event);
  const channelId = warService.announceChannelOf(config, event);
  const label = warService.eventLabel(event);
  const reply = {
    content:
      event.status === 'done'
        ? `⚠️ ${label} tuần này (**${event.title}**) đã kết thúc rồi, không tạo thêm ${label.toLowerCase()} mới${link ? ` — ${link}` : ''}`
        : `⚠️ Tuần này đã có **${event.title}** (${warService.STATUS_LABELS[event.status] || event.status})${link ? ` — ${link}` : ''}`,
  };
  if (canMove(event, config)) {
    reply.content += `
Bài đang ở <#${event.channelId}>, kênh thông báo hiện tại là <#${channelId}>.`;
    reply.components = [
      new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`adm:move:${event._id}`).setLabel('📌 Chuyển bài sang kênh mới').setStyle(ButtonStyle.Primary)),
    ];
  }
  return reply;
}

const canMove = warService.canMoveMessage;

// `kind` = 'war' (the weekly guild war), 'branch' (the branch guild's war: same schedule/cycle, own event and channel) or
// 'scrim' (the weekly scrim): same path, different cycle and title.
async function onCreateSubmit(interaction, config, kind = 'war') {
  const scrim = kind === 'scrim';
  const branch = kind === 'branch';
  if (scrim && !(config.schedule.scrim && config.schedule.scrim.enabled)) return interaction.editReply('⚠️ Scrim đang tắt. Bật ở ⚙️ Cài đặt trước.');
  if (branch && !warService.branchWarEnabled(config)) return interaction.editReply('⚠️ Bang nhánh chưa bật (cần role bang nhánh và kênh báo danh bang nhánh). Dùng /setup → 🚪 Cổng vào → 🌿 Bang nhánh trước.');
  const channelId = warService.announceChannelOf(config, branch ? 'war-branch' : kind);
  if (!channelId) return interaction.editReply('⚠️ Chưa chọn kênh thông báo. Dùng lệnh /setup trước.');
  const now = new Date();
  const cycle = scrim ? warService.computeScrimCycle(config.schedule.scrim, now) : warService.computeCycle(config.schedule, now);
  const { warStart: startAt } = cycle;
  const title = scrim
    ? warService.buildScrimTitle(startAt, config.schedule.scrim)
    : warService.buildTitle(startAt, config.schedule, branch ? 'branch' : 'main');
  const windowMs = scrim ? warService.SCRIM_DUPLICATE_WINDOW : warService.DUPLICATE_WINDOW;
  const filter = scrim ? { kind: 'scrim', side: 'main' } : { kind: 'war', side: branch ? 'branch' : 'main' };
  const existing = await warService.findEventByStart(interaction.guildId, startAt, windowMs, filter);
  if (existing) {
    logEvent('admin', 'create', { ...ixCtx(interaction), kind, result: 'existing', eid: String(existing._id), status: existing.status });
    return interaction.editReply(existingWeekReply(existing, config));
  }
  const deadlineAt = parseLocalDateTime(interaction.fields.getTextInputValue('deadline'), now);
  const error = warService.validateEventTimes(startAt, deadlineAt, now);
  if (error) return interaction.editReply(`❌ ${error}`);
  // A scrim's default lock is its own absolute time (Thursday 12:00), not N hours before the match as the war's is.
  const remindAt = scrim ? cycle.remindAt : warService.remindAtFor(deadlineAt, config.schedule.remindBeforeHours, now);

  let event;
  try {
    event = await warService.createEvent({
      guildId: interaction.guildId,
      title,
      startAt,
      deadlineAt,
      remindAt,
      auto: false,
      ...(branch ? { side: 'branch' } : {}),
    });
  } catch (err) {
    if (!db.isUniqueViolation(err)) throw err;
    const raced = await warService.findEventByStart(interaction.guildId, startAt, windowMs, filter); // created by a parallel click / the scheduler
    if (!raced) throw err;
    logEvent('admin', 'create', { ...ixCtx(interaction), kind, result: 'existing', eid: String(raced._id), status: raced.status, raced: true });
    return interaction.editReply(existingWeekReply(raced, config));
  }
  try {
    const posted = await postWarMessage(interaction.client, config, event);
    if (!posted) throw new Error('the war message is already being posted');
    schedulePanelRefresh(interaction.client, interaction.guildId); // the dashboard shows the new event
    logEvent('admin', 'create', { ...ixCtx(interaction), kind, result: 'created', eid: String(event._id), deadline: deadlineAt.toISOString() });
    return interaction.editReply(`✅ Đã tạo **${title}** và đăng ở ${warService.messageLink(posted)}`);
  } catch (err) {
    console.error('[admin] post war message:', err.message);
    logEvent('admin', 'create', { ...ixCtx(interaction), kind, result: 'error', stage: 'post', eid: String(event._id), err });
    return interaction.editReply(
      `❌ Không đăng được thông báo vào <#${channelId}>. Kiểm tra quyền của bot (Xem kênh, Gửi tin nhắn, Nhúng liên kết).`
    );
  }
}

// True when the clicked message is the /setup view (it carries the setup:postall button; setup:post on a view posted before 📌 Đăng tất cả).
const isSetupMessage = (interaction) =>
  ((interaction.message && interaction.message.components) || []).some((row) =>
    (row.components || []).some((c) => ['setup:postall', 'setup:post'].includes(c.customId || c.custom_id))
  );

// adm:move:<eid> - re-post the war message in the current announce channel (button of the "already exists" reply, or of the
// /setup view: there the view is drawn again with the result as its note instead of being replaced by plain text)
async function onMove(interaction, config, eventId) {
  const fromSetup = isSetupMessage(interaction);
  const done = async (content) => interaction.editReply(fromSetup ? await setupView(interaction, config, content) : { content, components: [] });
  const event = await warService.getEvent(eventId);
  if (!event || event.guildId !== interaction.guildId) return done('Bang chiến không tồn tại hoặc đã bị xoá.');
  const channelId = warService.announceChannelOf(config, event);
  if (!channelId) return done('⚠️ Chưa chọn kênh thông báo. Dùng lệnh /setup trước.');
  if (event.status !== 'open' && event.status !== 'locked') return done(`${warService.eventLabel(event)} **${event.title}** đang ở trạng thái "${warService.STATUS_LABELS[event.status]}", không chuyển bài được.`);
  if (!event.messageId || event.channelId === channelId) return done(`Bài **${event.title}** đã ở <#${channelId}>: ${warService.messageLink(event)}`);
  let result;
  try {
    result = await moveWarMessage(interaction.client, config, event);
  } catch (err) {
    console.error('[admin] move war message:', err.message);
    logEvent('admin', 'move', { ...ixCtx(interaction), eid: String(eventId), result: 'error', err });
    return done(`❌ Không đăng được bài vào <#${channelId}>. Kiểm tra quyền của bot (Xem kênh, Gửi tin nhắn, Nhúng liên kết). Bài cũ giữ nguyên.`);
  }
  logEvent('admin', 'move', { ...ixCtx(interaction), eid: String(eventId), result: result.moved ? 'moved' : 'noop', oldDelete: result.oldDelete, fromSetup });
  if (!result.moved) return done('Bài vừa được chuyển hoặc bang chiến vừa đổi trạng thái, không làm gì thêm.');
  scheduleRefresh(interaction.client, event._id, 0); // the new message was built before the move: show fresh counts / lock state
  const oldLink = `https://discord.com/channels/${event.guildId}/${event.channelId}/${event.messageId}`;
  const note = result.oldDelete === 'failed' ? `
⚠️ Chưa xoá được bài cũ ở <#${event.channelId}> (thiếu quyền?). Xoá tay: ${oldLink}` : '';
  return done(`✅ Đã chuyển **${event.title}** sang <#${channelId}>: ${warService.messageLink(result.event)}. Đăng ký giữ nguyên.${note}`);
}

// `eventId` = the event the clicked dashboard block belongs to (a scrim and a war may both be open). Without it (an old
// dashboard, posted before the ids carried one) the current event is used, as before.
async function onLock(interaction, config, eventId = null) {
  // A dashboard block with no event sends "none-war" / "none-scrim": not an id, so it falls back to the current event.
  const id = db.isId(String(eventId)) ? eventId : null;
  const event = id ? await warService.getEvent(id) : await warService.getCurrentEvent(interaction.guildId);
  if (!event || event.guildId !== interaction.guildId) return interaction.editReply(NO_EVENT);
  let updated;
  let message;
  let lockResult;
  if (event.status === 'open') {
    updated = await warService.lockEvent(event._id);
    message = `🔒 Đã chốt danh sách **${event.title}**.`;
    lockResult = { result: 'locked' };
  } else if (event.status === 'locked') {
    if (new Date(event.startAt) <= new Date()) return interaction.editReply('Đã quá giờ đánh, không thể mở lại đăng ký.');
    // the regular lock time (start - lockBeforeHours) while it is still ahead, else the war start
    const deadline = warService.reopenDeadline(event, config.schedule, new Date());
    updated = await warService.reopenEvent(event._id, deadline);
    message = `🟢 Đã mở lại đăng ký **${event.title}** (hạn mới: ${discordTs(deadline, 'f')}).`;
    lockResult = { result: 'reopened', deadline: new Date(deadline).toISOString() };
  } else {
    return interaction.editReply(`${warService.eventLabel(event)} **${event.title}** đang ở trạng thái "${warService.STATUS_LABELS[event.status]}", không thể chốt/mở lại.`);
  }
  if (!updated) return interaction.editReply('Trạng thái vừa thay đổi, hãy thử lại.');
  scheduleRefresh(interaction.client, event._id, 0);
  logEvent('admin', 'lock', { ...ixCtx(interaction), eid: String(event._id), ...lockResult });
  const regs = await listRegistrations(event._id);
  return interaction.editReply(`${message}\n${countsLine(regs)}`);
}

// Plain infos of the guild's members; the cache is fetched when it is not known to be complete (see memberCache).
// -> { infos, complete }: complete=false means the fetch failed and the infos may be missing people.
async function memberInfos(guild) {
  const { complete } = await ensureMembers(guild);
  return { infos: [...guild.members.cache.values()].map(memberInfo), complete };
}

const STALE_LIST = 'Danh sách đã được làm mới — bấm 👥 Chưa đăng ký để mở lại.';

// Answers an unreg button. A message that has text content (an old confirm step / notice) cannot become Components V2 in place
// (discord.js cannot clear content): it is edited to a plain componentless line and the V2 answer goes as a new ephemeral follow-up.
// A failing edit also falls back to a follow-up, so the answer (above all "đã nhắc N người") is never lost.
async function answer(interaction, payload, inPlace = true) {
  const followUp = () => interaction.followUp({ ...payload, flags: payload.flags | MessageFlags.Ephemeral });
  if (inPlace && interaction.message?.content) {
    await interaction.editReply({ content: STALE_LIST, embeds: [], components: [] }).catch((err) => console.error('[admin] unreg stale edit:', err.message));
    return followUp();
  }
  try {
    return await interaction.editReply(payload);
  } catch (err) {
    console.error('[admin] unreg edit failed, using a follow-up:', err.message);
    return followUp();
  }
}
const REMIND_COOLDOWN_MIN = Math.round(warService.MANUAL_REMIND_COOLDOWN_MS / 60000);
const reminding = new Set(); // event ids with a manual reminder being sent by this process

// -> { ids: Set of the Discord ids that match somebody of the in-game roster (by name or by hand), names: Map(id -> game name) };
// null without a roster (no split then).
async function inGameIds(guildId, infos) {
  try {
    const state = (db.isConnected() ? 1 : 0);
    noteState('admin', state);
    if (state !== 1) return null; // no DB connection: no split
    const found = await gameRosterService.matchGuild(guildId, infos.map((i) => ({ id: i.id, name: i.name, bot: i.bot, roleIds: i.roleIds })));
    return found ? { ids: new Set(found.match.matched.filter((m) => m.how !== 'prefix').map((m) => m.discordId)), names: gameRosterService.gameNameMap(found.match) } : null;
  } catch (err) {
    console.error('[admin] game roster match:', err.message);
    return null;
  }
}

// Scrim and branch war lists refresh themselves (the dashboard has one per scrim / branch war); the main war list keeps the old ids.
const scopeOf = (event) => (event && (warService.kindOf(event) === 'scrim' || warService.sideOf(event) === 'branch') ? String(event._id) : null);

async function unregisteredOf(interaction, config, event) {
  const [{ infos, complete }, regs] = await Promise.all([memberInfos(interaction.guild), listRegistrations(event._id)]);
  const roleIds = warService.displayRoleIdsOf(config, event);
  const grouped = groupUnregistered(infos, regs.map((r) => r.discordId), config, event);
  const game = await inGameIds(interaction.guildId, infos);
  return { ...grouped, roleIds, complete, trackedCount: tracked(infos, config, event).length, inGame: game && game.ids, gameNames: game && game.names };
}

const viewOpts = (interaction, config, grouped, extra = {}) => ({
  styles: stylesOf(interaction.guild, config),
  incomplete: !grouped.complete,
  inGame: grouped.inGame,
  gameNames: grouped.gameNames,
  trackedCount: grouped.trackedCount,
  memberRoleId: config.memberRoleId,
  roleIds: grouped.roleIds || [],
  ...extra,
});

// adm:unreg | adm:unreg:r | adm:unreg:<eid> | adm:unreg:r:<eid> (refresh/cancel with a scoped branch list edits it in place)
async function onUnreg(interaction, config, inPlace = false, eventId = null) {
  const picked = eventId ? await warService.getEvent(eventId) : await warService.getCurrentEvent(interaction.guildId);
  const event = picked && picked.guildId === interaction.guildId ? picked : null;
  if (!event) return answer(interaction, buildUnregNotice(NO_EVENT, { back: false }), inPlace);
  const scopeId = scopeOf(event);
  if (!warService.tracksEvent(config, event)) return answer(interaction, buildUnregNotice(NO_ROLE, { back: false, scopeId }), inPlace);
  const grouped = await unregisteredOf(interaction, config, event);
  const split = grouped.inGame ? splitByGame(grouped, grouped.inGame) : null; // only for the log line
  logEvent('unreg', 'view', {
    ...ixCtx(interaction),
    eid: String(event._id),
    total: grouped.total,
    inGame: split ? split.inGame.total : null,
    unknown: split ? split.notInGame.total : grouped.total,
    trackedCount: grouped.trackedCount,
    incomplete: !grouped.complete,
    refresh: inPlace,
  });
  return answer(interaction, buildUnregView(event, grouped, viewOpts(interaction, config, grouped, { scopeId })), inPlace);
}

// adm:unregping:<eid>[:g] (confirm step) | adm:unregok:<eid>[:g] (send ONE reminder, split by length, users only).
// ":g" = only the people the bot found in the game roster; without it everybody who has not registered.
async function onUnregPing(interaction, config, eventId, send, only = false) {
  const event = await warService.getEvent(eventId);
  if (!event || event.guildId !== interaction.guildId) return answer(interaction, buildUnregNotice('Bang chiến không tồn tại hoặc đã bị xoá.', { back: false }));
  const scopeId = scopeOf(event);
  if (!warService.tracksEvent(config, event)) return answer(interaction, buildUnregNotice(NO_ROLE, { back: false, scopeId }));
  if (!warService.canRegister(event, new Date())) return answer(interaction, buildUnregNotice('Đăng ký đã đóng, không cần nhắc.', { back: false, scopeId }));
  const grouped = await unregisteredOf(interaction, config, event);
  const target = only ? { ...(grouped.inGame ? splitByGame(grouped, grouped.inGame).inGame : { total: 0, groups: [] }), complete: grouped.complete } : grouped;
  if (!target.total) {
    if (only && grouped.trackedCount !== 0) return answer(interaction, buildUnregNotice('Chưa có ai xác định được là đang ở bang để nhắc.', { scopeId }));
    return answer(interaction, buildUnregView(event, grouped, viewOpts(interaction, config, grouped, { scopeId })));
  }
  if (!send) {
    logEvent('unreg', 'confirm', { ...ixCtx(interaction), eid: String(event._id), target: only ? 'in' : 'all', total: target.total });
    return answer(interaction, buildUnregView(event, grouped, viewOpts(interaction, config, grouped, { confirm: only ? 'in' : 'all', scopeId })));
  }
  return sendReminder(interaction, config, event, target, only);
}

// One manual reminder per event per MANUAL_REMIND_COOLDOWN: an in-process lock (double click while sending) plus an atomic
// claim in the DB (another process / a second admin).
async function sendReminder(interaction, config, event, grouped, only = false) {
  const key = String(event._id);
  const target = only ? 'in' : 'all';
  const scopeId = scopeOf(event);
  if (reminding.has(key)) {
    logEvent('unreg', 'cooldown', { ...ixCtx(interaction), eid: key, reason: 'busy' });
    return answer(interaction, buildUnregNotice('⏳ Đang gửi nhắc cho bang chiến này, đợi chút.', { scopeId }));
  }
  reminding.add(key);
  try {
    const now = new Date();
    const claim = await warService.claimManualRemind(event._id, now);
    if (!claim.claimed) {
      logEvent('unreg', 'cooldown', { ...ixCtx(interaction), eid: key, reason: 'recent', at: claim.at ? new Date(claim.at).toISOString() : undefined });
      const at = claim.at ? ` lúc ${discordTs(new Date(claim.at), 'R')}` : '';
      return answer(interaction, buildUnregNotice(`⏳ Vừa nhắc${at}, đợi ${REMIND_COOLDOWN_MIN} phút.`, { scopeId }));
    }
    const channelId = warService.announceChannelOf(config, event) || event.channelId;
    const link = warService.messageLink(event);
    const header = `📣 **${event.title}** — nhắc đăng ký (hạn ${discordTs(new Date(event.deadlineAt), 'R')}).${link ? ` Đăng ký tại: ${link}` : ''}
Chưa đăng ký:`;
    const messages = warService.buildReminderMessages(header, grouped.groups.flatMap((g) => g.ids));
    let sent = 0;
    try {
      const channel = await interaction.client.channels.fetch(channelId);
      for (const content of messages) {
        await channel.send({ content, allowedMentions: { parse: ['users'] } });
        sent++;
      }
    } catch (err) {
      console.error('[admin] unreg ping:', err.message);
      logEvent('unreg', 'failed', { ...ixCtx(interaction), eid: key, target, total: grouped.total, sent, messages: messages.length, channel: channelId, err });
      if (sent === 0) await warService.releaseManualRemind(event._id, now).catch(() => {}); // nothing went out: do not burn the cooldown
      const detail = sent ? `Chỉ ${sent}/${messages.length} tin đã gửi, các tin còn lại bị lỗi.` : 'Chưa có tin nào được gửi.';
      return answer(interaction, buildUnregNotice(`❌ Không gửi được vào <#${channelId}>. Kiểm tra quyền của bot. ${detail}`, { scopeId }));
    }
    logEvent('unreg', 'sent', { ...ixCtx(interaction), eid: key, target, total: grouped.total, sent, messages: messages.length, incomplete: !grouped.complete });
    const warning = grouped.complete ? '' : `\n${MEMBERS_WARNING}`;
    return answer(interaction, buildUnregNotice(`✅ Đã nhắc ${grouped.total} người ở <#${channelId}> (${sent}/${messages.length} tin).${warning}`, { scopeId }));
  } finally {
    reminding.delete(key);
  }
}

// ---------- 🎭 Role thành viên (dashboard): the three role lists that define the tracked members / who may play each kind ----------

const ROLE_LIST_FIELDS = {
  war: { field: 'warRoleIds', legacy: 'memberRoleId', label: 'Bang chiến' },
  branch: { field: 'branchRoleIds', legacy: 'gateBranchRoleId', label: 'Bang nhánh' },
  scrim: { field: 'scrimRoleIds', label: 'Scrim' },
};

async function rolesMemberCount(interaction, config) {
  try {
    if (!isComplete(interaction.guild)) return null;
    return tracked([...interaction.guild.members.cache.values()].map(memberInfo), config).length;
  } catch {
    return null;
  }
}

function syncNoteOf(sync) {
  if (!sync) return '⚠️ Chưa đồng bộ được bảng thành viên (chưa tải đủ thành viên Discord hoặc lỗi DB).';
  if (sync.skipped) return null;
  return `🔄 Đã đồng bộ discord_members: thêm ${sync.added}, cập nhật ${sync.updated}, xoá ${sync.removed} — đang theo dõi ${sync.tracked} người.`;
}

// Redraws the panels that depend on the role lists (dashboard + open events).
async function refreshAfterRoles(client, guildId) {
  try {
    for (const event of await warService.listActiveEvents(guildId)) if (event.messageId) scheduleRefresh(client, event._id, 0);
    schedulePanelRefresh(client, guildId, 0);
  } catch (err) {
    console.error('[admin] refresh after roles:', err.message);
  }
}

async function onRolesView(interaction, config, note = null) {
  const memberCount = await rolesMemberCount(interaction, config);
  return interaction.editReply(buildRolesView(config, { note, memberCount }));
}

async function onRoleList(interaction, config, key) {
  const entry = ROLE_LIST_FIELDS[key];
  if (!entry) return interaction.editReply(buildRolesView(config));
  const roleIds = [...new Set(interaction.values || [])].filter(Boolean).slice(0, 10);
  const patch = { [entry.field]: roleIds };
  if (entry.legacy) patch[entry.legacy] = null; // an explicit list choice replaces the old single-role setting
  config = await updateConfig(interaction.guildId, patch);
  const sync = await memberSync.syncGuild(interaction.guild, config);
  await refreshAfterRoles(interaction.client, interaction.guildId);
  logEvent('admin', 'role_set', { ...ixCtx(interaction), list: key, count: roleIds.length, sync: sync && !sync.skipped ? { added: sync.added, updated: sync.updated, removed: sync.removed } : null });
  const done = syncNoteOf(sync);
  const note = `✅ Đã lưu danh sách **${entry.label}** (${roleIds.length} role).${done ? `\n${done}` : ''}`;
  return onRolesView(interaction, config, note);
}

async function onRoleSync(interaction, config) {
  const sync = await memberSync.syncGuild(interaction.guild, config);
  await refreshAfterRoles(interaction.client, interaction.guildId);
  logEvent('admin', 'role_sync', { ...ixCtx(interaction), sync: sync && !sync.skipped ? { added: sync.added, updated: sync.updated, removed: sync.removed, tracked: sync.tracked } : null });
  return onRolesView(interaction, config, syncNoteOf(sync) || 'ℹ️ Chưa có danh sách role nào để đồng bộ.');
}

async function onSettingsSubmit(interaction, config) {
  const get = (id) => interaction.fields.getTextInputValue(id) || '';
  const { value, error } = parseSettings({
    classes: get('classes'),
    groupCount: get('groupCount'),
    war: get('war'),
    open: get('open'),
    timing: get('timing'),
  }, { autoEmoji: (list) => autoEmojiNames(interaction.guild, list), prevEmojis: config.classEmojis });
  if (error) {
    logEvent('admin', 'settings', { ...ixCtx(interaction), result: 'invalid' });
    return interaction.editReply(`❌ ${error}`);
  }
  const saved = await updateConfig(interaction.guildId, {
    classes: value.classes,
    classEmojis: value.classEmojis,
    groupCount: value.groupCount,
    schedule: { ...config.schedule, ...value.schedule },
  });
  // capacity / classes / schedule appear on the war message and the dashboard: draw them again
  const current = await warService.getCurrentEvent(interaction.guildId).catch(() => null);
  if (current) scheduleRefresh(interaction.client, current._id, 0);
  const s = saved.schedule;
  const layout = layoutOf(saved);
  logEvent('admin', 'settings', { ...ixCtx(interaction), result: 'saved', classes: saved.classes.length, groupCount: saved.groupCount, autoOpen: Boolean(s.enabled) });
  return interaction.editReply(
    [
      '✅ Đã lưu cài đặt.',
      `Môn phái (${saved.classes.length}): ${saved.classes.join(', ')}`,
      `Số nhóm: ${saved.groupCount} (mỗi nhóm ${layout.partiesPerGroup} PT × ${layout.partySize})`,
      `Lịch đánh: ${formatDayTime(s.warDay, s.warTime)} · chốt trước ${s.lockBeforeHours} giờ · nhắc trước hạn ${s.remindBeforeHours} giờ`,
      `Tự mở đăng ký: ${s.enabled ? formatDayTime(s.openDay, s.openTime) : 'tắt'}${s.enabled && s.openPing ? ' · tag role thành viên: bật' : ''}`,
    ].join('\n')
  );
}

// adm:offcfgModal - the "🎚️ Ngưỡng" form: days offline before the managers are told (0 = off), and the wanted number
// of official members (an empty / missing field leaves it as it is: a form opened before that field existed).
async function onOffWarnSubmit(interaction, config) {
  const raw = String(interaction.fields.getTextInputValue('days') || '').trim();
  const days = /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(days) || days > 60) {
    logEvent('admin', 'off_warn', { ...ixCtx(interaction), result: 'invalid' });
    return interaction.editReply('❌ Số ngày phải là số nguyên từ 0 đến 60 (0 = tắt cảnh báo).');
  }
  const targetRaw = String(interaction.fields.getTextInputValue('target') || '').trim();
  const patch = { offWarnDays: days };
  if (targetRaw) {
    const parsed = parseTarget(targetRaw);
    if (parsed.error) {
      logEvent('admin', 'off_warn', { ...ixCtx(interaction), result: 'invalid', field: 'target' });
      return interaction.editReply(`❌ ${parsed.error}`);
    }
    patch.rosterTarget = parsed.value;
  }
  await updateConfig(interaction.guildId, patch);
  if (patch.rosterTarget !== undefined) schedulePanelRefresh(interaction.client, interaction.guildId); // the dashboard shows the target
  logEvent('admin', 'off_warn', { ...ixCtx(interaction), result: 'saved', days, target: patch.rosterTarget });
  const targetNote = patch.rosterTarget !== undefined ? ` Mục tiêu quân số chính thức: **${patch.rosterTarget}**.` : '';
  const main = days ? `✅ Đã lưu: sau mỗi lần cập nhật danh sách game, bot báo quản lý người off từ **${days} ngày** trở lên mà không có đơn xin nghỉ.` : '✅ Đã tắt cảnh báo off quá số ngày.';
  return interaction.editReply(main + targetNote);
}

// adm:create | adm:createModal | adm:lock | adm:regexp (see ./regExport) | adm:settings | adm:settingsModal
// | adm:unreg[:r] | adm:unregping:<eid>[:g] | adm:unregok:<eid>[:g] | adm:move:<eid>
// | adm:report (see ./report) | adm:game | adm:gamexlsx | adm:gameup | adm:gameupModal | adm:gameadd | adm:gameaddModal | adm:gameuid | adm:gameuidModal | adm:gmap[:r|:g] | adm:gmapp:<page> | adm:gmapm:<index>:<page>:<ver> | adm:gmaps:<index>:<ver> | adm:gmapsug:<ver> | adm:gmapg:<page>:<ver> | adm:gmapu:<index>:<ver> | adm:gmapdel (see ./gameMap)
// | adm:depok:<rosterId> | adm:depunlink:<rosterId> | adm:depreg:<rosterId> | adm:depmerge:<rosterId> (the "left the game, still on Discord" notice, see ./depart)
// adm:offok:<rosterId> - ✅ Đã xử lý on the "off quá N ngày" card (admin-gated in handle): the card turns green with who handled it.
async function onOffDone(interaction, rosterId) {
  const texts = messageTexts(interaction.message);
  if (!texts.length) return interaction.followUp(eph('Không đọc được thông báo để cập nhật.'));
  await interaction.editReply(buildDepartDone({ texts, adminId: interaction.user.id }));
  logEvent('roster', 'off_done', { ...ixCtx(interaction), rosterId });
}

async function handle(interaction, parts) {
  const action = parts[1];
  const opensModal = action === 'create' || action === 'scrimModal' || action === 'branchModal' || action === 'settings' || action === 'offcfg' || action === 'gameup' || action === 'gameadd' || action === 'gameuid' || action === 'rimp';
  // Buttons inside the ephemeral unreg list edit it in place; everything else opens a new ephemeral reply.
  const inPlace = action === 'grenpair' || action === 'grenold' || action === 'grennew' || action === 'grenok' || (action === 'gren' && parts[2] === 'r') || action === 'gmapsug' || action === 'gmapg' || action === 'gmapu' || action === 'gmapdel' || action === 'gmapp' || action === 'gmapm' || action === 'gmaps' || (action === 'gmap' && (parts[2] === 'r' || parts[2] === 'g')) || action === 'unregping' || action === 'unregok' || action === 'move' || action === 'depok' || action === 'offok' || (action === 'unreg' && parts[2] === 'r') || action === 'rimpok' || action === 'rimpno' || action === 'rolelist' || action === 'rolesync';
  if (inPlace) await interaction.deferUpdate();
  else if (!opensModal) await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // Modals must open within Discord's 3s window: Manage Server needs no DB at all, the config is cached otherwise.
  let config = null;
  let allowed = isAdmin(interaction.member, null, interaction.memberPermissions);
  if (!allowed) {
    config = await getConfigOrDefault(interaction.guildId);
    allowed = isAdmin(interaction.member, config, interaction.memberPermissions);
  }
  if (!allowed) {
    if (opensModal) return interaction.reply(eph(NO_PERMISSION));
    if (action === 'depok' || action === 'offok') return interaction.followUp(eph(NO_PERMISSION)); // the public notice stays as it is; only the clicker is told
    const unregView = action === 'unregping' || action === 'unregok' || (action === 'unreg' && parts[2] === 'r');
    if (action === 'rimpok' || action === 'rimpno') return interaction.editReply({ content: NO_PERMISSION, components: [] });
    return unregView ? answer(interaction, buildUnregNotice(NO_PERMISSION, { back: false })) : interaction.editReply(NO_PERMISSION);
  }
  if (!config) config = await getConfigOrDefault(interaction.guildId);

  switch (action) {
    case 'roles':
      return onRolesView(interaction, config);
    case 'rolelist':
      return onRoleList(interaction, config, parts[2]);
    case 'rolesync':
      return onRoleSync(interaction, config);
    case 'create':
      return showCreateModal(interaction, config);
    case 'scrimModal':
      return showCreateModal(interaction, config, 'scrim');
    case 'branchModal':
      return showCreateModal(interaction, config, 'branch');
    case 'settings':
      return interaction.showModal(buildSettingsModal(config, stylesOf(interaction.guild, config)));
    case 'createModal':
      return onCreateSubmit(interaction, config);
    case 'settingsModal':
      return onSettingsSubmit(interaction, config);
    case 'lock':
      return onLock(interaction, config, parts[2]);
    case 'regexp':
      return regExport.onExport(interaction, config, { eventId: db.isId(String(parts[2])) ? parts[2] : null });
    case 'scrim':
      return onCreateSubmit(interaction, config, 'scrim');
    case 'branch':
      return onCreateSubmit(interaction, config, 'branch');
    case 'report':
      return report.onReport(interaction, config);
    case 'rimp':
      return reportImport.onOpen(interaction);
    case 'rimpModal':
      return reportImport.onSubmit(interaction, config);
    case 'rimpok':
      return reportImport.onApply(interaction, config, parts[2]);
    case 'rimpno':
      return reportImport.onCancel(interaction, parts[2]);
    case 'unreg': {
      const refresh = parts[2] === 'r';
      const rawId = refresh ? parts[3] : parts[2];
      return onUnreg(interaction, config, refresh, rawId && db.isId(String(rawId)) ? rawId : null);
    }
    case 'unregping':
    case 'unregok':
      return onUnregPing(interaction, config, parts[2], action === 'unregok', parts[3] === 'g');
    case 'game':
      return gameRoster.onView(interaction, config);
    case 'gamexlsx':
      return gameRoster.onXlsx(interaction, config);
    case 'gameup':
      return gameRoster.onUpload(interaction);
    case 'gameupModal':
      return gameRoster.onUploadSubmit(interaction, config);
    case 'gameadd':
      return gameRoster.onAdd(interaction, config);
    case 'gameaddModal':
      return gameRoster.onAddSubmit(interaction, config);
    case 'gameuid':
      return gameRoster.onUid(interaction);
    case 'gameuidModal':
      return gameRoster.onUidSubmit(interaction, config);
    case 'gmap':
      return parts[2] === 'g' ? gameRoster.onBack(interaction, config) : gameMap.handle(interaction, parts);
    case 'gmapp':
    case 'gmapm':
    case 'gmaps':
    case 'gmapg':
    case 'gmapu':
    case 'gmapsug':
    case 'gmapdel':
      return gameMap.handle(interaction, parts);
    case 'depok':
      return depart.onDone(interaction, config, parts[2]);
    case 'offok':
      return onOffDone(interaction, parts[2]);
    case 'offcfg':
      return interaction.showModal(buildOffWarnModal(config));
    case 'offcfgModal':
      return onOffWarnSubmit(interaction, config);
    case 'depunlink':
      return depart.onUnlink(interaction, config, parts[2]);
    case 'depreg':
      return depart.onUnreg(interaction, config, parts[2]);
    case 'depmerge':
      return depart.onMerge(interaction, config, parts[2]);
    case 'gren':
    case 'grenpair':
    case 'grenold':
    case 'grennew':
    case 'grenok':
      return gameRename.handle(interaction, parts);
    case 'move':
      return onMove(interaction, config, parts[2]);
    default:
      return interaction.editReply('Chức năng không tồn tại.');
  }
}

module.exports = { handle };
