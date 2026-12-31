const { PermissionFlagsBits, ChannelType, OverwriteType } = require('discord.js');
const { getOrCreateConfig, updateConfig, isOn } = require('../../services/guildConfigService');
const { FEATURES, FEATURE_KEYS, featuresOf } = require('../../services/features');
const { FORUM_NAME, ARCHIVE_FORUM_NAME, FORUM_TAGS, staffRoleIds } = require('../../services/ticketService');
const warService = require('../../services/warService');
const { isAdmin } = require('../permissions');
const { buildSetupView } = require('../ui/panel');
const { isComplete } = require('../memberCache');
const { postOrUpdatePanel, scheduleRefresh, schedulePanelRefresh } = require('../refresher');
const { postAllPanels, summaryLines, logResults } = require('../postAll');
const { postOrUpdateGnPanel } = require('../gnPanel');
const { postOrUpdateMailPanel } = require('../mailPanel');
const { postOrUpdateEventPanel } = require('../eventPanel');
const { eventAdminChannelOf } = require('../../services/eventService');
const { mailboxReady, loadPublicKey, keyFingerprint } = require('../../services/mailService');
const { postOrUpdateGatePanel } = require('../gatePanel');
const { postOrUpdateTicketPanel } = require('../ticketPanel');
const { gateHealth, roleProblem, PROBLEM_TEXT } = require('../gateRoles');
const { buildWelcomeModal, readWelcomeModal } = require('../ui/gateSetup');
const { buildStaffNameModal } = require('../ui/tickets');
const { ensureStaffThreadAccess, ensureForumTags, THREAD_STAFF_ACCESS } = require('./tickets');
const { inboxOf } = require('./mailbox');
const { NO_PERMISSION, eph } = require('./common');
const { logEvent, ixCtx } = require('../../eventLog');
const voiceHang = require('../voiceHang');
const memberSync = require('../../services/memberSync');

// SHA-256 fingerprint of the installed mailbox public key (null when there is none): the owner compares it with the keygen output.
function mailKeyFingerprint() {
  const pem = loadPublicKey();
  return pem ? keyFingerprint(pem) : null;
}

// Live checks for the 🎁 ticket screen: every ticket is a private thread in the panel channel plus a record post in the
// staff-only TICKET HỖ TRỢ forum, so the bot needs the thread permissions (create / post in / archive threads and create
// forum posts), Manage Channels (create the forum + tags) and Manage Roles (grant staff roles thread access there).
const STAFF_FORUM_ALLOW = Object.keys(THREAD_STAFF_ACCESS).map((key) => PermissionFlagsBits[key]).filter(Boolean);
const BOT_FORUM_ALLOW = [...STAFF_FORUM_ALLOW, PermissionFlagsBits.ManageChannels];

function ticketHealth(guild) {
  const me = guild && guild.members && guild.members.me;
  if (!me) return [{ ok: false, text: 'Bot chưa có trong server hoặc chưa tải được thông tin của bot.' }];
  const has = (flag) => Boolean(me.permissions && typeof me.permissions.has === 'function' && me.permissions.has(flag));
  const threadPerms = [
    [PermissionFlagsBits.CreatePrivateThreads, 'Tạo thread riêng tư'],
    [PermissionFlagsBits.CreatePublicThreads, 'Tạo bài post (forum)'],
    [PermissionFlagsBits.SendMessagesInThreads, 'Gửi tin nhắn trong thread'],
    [PermissionFlagsBits.ManageThreads, 'Quản lý thread'],
  ];
  const missing = threadPerms.filter(([flag]) => !has(flag)).map(([, label]) => `**${label}**`);
  return [
    missing.length
      ? { ok: false, text: `Bot thiếu quyền ${missing.join(', ')}: không tạo / đóng / lưu trữ thread ticket được.` }
      : { ok: true, text: 'Bot có quyền Tạo thread riêng tư, Tạo bài post (forum), Gửi tin nhắn trong thread, Quản lý thread.' },
    has(PermissionFlagsBits.ManageChannels)
      ? { ok: true, text: 'Bot có quyền Quản lý kênh: tự tạo kênh forum TICKET HỖ TRỢ + 2 tag Nhận Thưởng, Tặng Quà được.' }
      : { ok: false, text: 'Bot thiếu quyền **Quản lý kênh**: tạo tay kênh forum TICKET HỖ TRỢ (2 tag Nhận Thưởng, Tặng Quà) rồi bấm 📰 Kênh TICKET HỖ TRỢ.' },
    has(PermissionFlagsBits.ManageRoles)
      ? { ok: true, text: 'Bot có quyền Quản lý role: tự cấp quyền Quản lý thread cho role nhân viên ở kênh đặt bảng ticket và kênh TICKET HỖ TRỢ được.' }
      : { ok: false, text: 'Bot thiếu quyền **Quản lý role** (Manage Roles): cấp tay Xem kênh, Gửi tin nhắn trong thread, Quản lý thread cho role nhân viên / quản lý.' },
  ];
}

// The /setup view with live checks: the bot's permissions in both channels, the member count of the member role (cache
// complete only) and - when the open/locked war message is not in the announce channel - the button that moves it.
async function setupView(interaction, config, note, view = null) {
  const guild = interaction.guild;
  if (view === 'ticket') return buildSetupView(config, note, { guild, view, health: ticketHealth(guild) });
  if (view === 'gn' || view === 'feat' || view === 'adv' || view === 'ticketNotice' || view === 'ticketThanks') return buildSetupView(config, note, { guild, view });
  if (view === 'ev') return buildSetupView(config, note, { guild, view, watchOn: require('../client').messageContentEnabled() }); // (lazy: client.js loads this module)
  if (view === 'gate') return buildSetupView(config, note, { guild, view, health: gateHealth(config, guild) });
  if (view === 'gate2') return buildSetupView(config, note, { guild, view });
  if (view === 'voice') return buildSetupView(config, note, { guild, view, voiceStatus: voiceHang.statusLine(guild, config) });
  if (view === 'mb') return buildSetupView(config, note, { guild, view, mailReady: mailboxReady(), mailFingerprint: mailKeyFingerprint() });
  let memberCount;
  const trackedRoleIds = warService.trackedRoleIdsOf(config);
  if (trackedRoleIds.length && guild && guild.members && guild.members.cache && isComplete(guild)) {
    memberCount = [...guild.members.cache.values()].filter((m) => !(m.user && m.user.bot) && m.roles && m.roles.cache && trackedRoleIds.some((id) => m.roles.cache.has(id))).length;
  }
  // manager roles that belong to a bot / integration (role.managed, or role.tags.botId)
  const roles = guild && guild.roles && guild.roles.cache;
  const botRoleIds = roles ? config.adminRoleIds.filter((id) => { const r = roles.get(id); return r && (r.managed || (r.tags && r.tags.botId)); }) : [];
  let moveEvent = null;
  try {
    const event = await warService.getCurrentEvent(interaction.guildId);
    if (event && warService.canMoveMessage(event, config)) moveEvent = event;
  } catch (err) {
    console.error('[setup] current event:', err.message);
  }
  return buildSetupView(config, note, { guild, memberCount, moveEvent, botRoleIds });
}

// setup:announce | setup:admin | setup:roles | setup:member | setup:postall (📌 Đăng tất cả) | setup:featview | setup:features (the 🧩 Tính năng select) | setup:advview | setup:warroles | setup:scrimroles | setup:scrimchan (⚙️ Nâng cao: who may register and the scrim channel) | setup:post | setup:gnview | setup:main | setup:gnchan | setup:gnpost
// | setup:gateview | setup:gatechan | setup:gateadmin | setup:gatestranger | setup:gateguestrole | setup:gatebranchrole | setup:gatetoggle | setup:gateauto | setup:gatepost | setup:gatewelcome (+ modal gatewelcomeModal) (the 🚪 Cổng vào sub-view)
// | setup:mbview | setup:mbchan | setup:mbinbox | setup:mbpost (the 📮 Hòm thư sub-view) | setup:evview | setup:evchan | setup:evadmin | setup:evpost (the 🎉 Sự kiện sub-view)
// (all admin-gated: the member side of the name link is gn:*, see ./gameName)
async function handle(interaction, parts) {
  if (parts[1] === 'gatewelcome') {
    // the ✏️ Lời chào button opens a modal: it must be the first answer, so the admin check comes first
    const current = await getOrCreateConfig(interaction.guildId);
    if (!isAdmin(interaction.member, current, interaction.memberPermissions)) return interaction.reply(eph(NO_PERMISSION));
    return interaction.showModal(buildWelcomeModal(current, interaction.guild));
  }
  if (parts[1] === 'tkname') {
    const current = await getOrCreateConfig(interaction.guildId);
    if (!isAdmin(interaction.member, current, interaction.memberPermissions)) return interaction.reply(eph(NO_PERMISSION));
    return interaction.showModal(buildStaffNameModal(current));
  }
  await interaction.deferUpdate();
  let config = await getOrCreateConfig(interaction.guildId);
  if (!isAdmin(interaction.member, config, interaction.memberPermissions)) return interaction.followUp(eph(NO_PERMISSION));

  const values = interaction.values || [];
  let note;
  let view = null;
  let rolesChanged = false;
  switch (parts[1]) {
    case 'announce':
      config = await updateConfig(interaction.guildId, { announceChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'announce', set: Boolean(values[0]) });
      break;
    case 'admin':
      config = await updateConfig(interaction.guildId, { adminChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'admin', set: Boolean(values[0]) });
      break;
    case 'scrimchan':
      view = 'adv';
      config = await updateConfig(interaction.guildId, { scrimChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'scrimchan', set: Boolean(values[0]) });
      break;
    case 'warroles':
    case 'scrimroles': {
      view = 'adv';
      const roleIds = [...new Set(values)].filter(Boolean);
      config = await updateConfig(interaction.guildId, parts[1] === 'warroles' ? { warRoleIds: roleIds, memberRoleId: null } : { scrimRoleIds: roleIds });
      rolesChanged = true;
      logEvent('setup', 'role_set', { ...ixCtx(interaction), select: parts[1], count: roleIds.length });
      break;
    }
    case 'roles':
      config = await updateConfig(interaction.guildId, { adminRoleIds: values });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'roles', count: values.length });
      break;
    case 'member': {
      const roleIds = [...new Set(values)].filter(Boolean);
      config = await updateConfig(interaction.guildId, { warRoleIds: roleIds, memberRoleId: null });
      rolesChanged = true;
      logEvent('setup', 'role_set', { ...ixCtx(interaction), select: 'member', count: roleIds.length });
      break;
    }
    case 'postall': {
      const results = await postAllPanels(interaction.client, config, interaction.guild);
      logResults(ixCtx(interaction), results);
      note = summaryLines(results).join('\n');
      config = await getOrCreateConfig(interaction.guildId); // the stored panel ids may have changed
      break;
    }
    case 'featview':
      view = 'feat';
      break;
    case 'advview':
      view = 'adv';
      break;
    case 'features': {
      view = 'feat';
      const picked = new Set(values);
      const before = featuresOf(config);
      const next = Object.fromEntries(FEATURE_KEYS.map((key) => [key, picked.has(key)]));
      config = await updateConfig(interaction.guildId, { features: next, gateEnabled: next.gate }); // features.gate is the source of truth; gateEnabled is kept in step for older readers
      logEvent('setup', 'features_set', { ...ixCtx(interaction), on: FEATURE_KEYS.filter((k) => next[k]), off: FEATURE_KEYS.filter((k) => !next[k]) });
      note = featuresNote(before, next);
      await refreshAfterToggle(interaction.client, interaction.guildId);
      await voiceHang.syncGuild(interaction.client, interaction.guildId, config).catch((err) => console.error('[setup] voice:', err.message)); // 🎧 on: join, off: leave
      break;
    }
    case 'voiceview':
      view = 'voice';
      break;
    case 'tkview':
      view = 'ticket';
      break;
    case 'tkback':
      view = 'feat';
      break;
    case 'tknotice':
      view = 'ticketNotice';
      break;
    case 'tknoticeback':
      view = 'ticket';
      break;
    case 'tknoticechan':
      view = 'ticketNotice';
      config = await updateConfig(interaction.guildId, { ticketNoticeChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'tknoticechan', set: Boolean(values[0]) });
      break;
    case 'tkthanks':
      view = 'ticketThanks';
      break;
    case 'tkthanksback':
      view = 'ticket';
      break;
    case 'tkthankschan':
      view = 'ticketThanks';
      config = await updateConfig(interaction.guildId, { ticketThanksChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'tkthankschan', set: Boolean(values[0]) });
      break;
    case 'tkchan':
      view = 'ticket';
      config = await updateConfig(interaction.guildId, { ticketChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'tkchan', set: Boolean(values[0]) });
      break;
    case 'tkroles': {
      view = 'ticket';
      const roleIds = [...new Set(values)].filter(Boolean).slice(0, 10);
      config = await updateConfig(interaction.guildId, { ticketStaffRoleIds: roleIds });
      logEvent('setup', 'role_set', { ...ixCtx(interaction), select: 'tkroles', count: roleIds.length });
      break;
    }
    case 'tkpost':
      view = 'ticket';
      note = await postTicketPanel(interaction, config);
      config = await getOrCreateConfig(interaction.guildId); // the stored panel ids may have changed
      break;
    case 'tkforum':
      view = 'ticket';
      note = await ensureTicketForum(interaction, config);
      config = await getOrCreateConfig(interaction.guildId);
      break;
    case 'tkarchive':
      view = 'ticket';
      note = await ensureTicketArchiveForum(interaction, config);
      config = await getOrCreateConfig(interaction.guildId);
      break;
    case 'tknameModal': {
      view = 'ticket';
      const raw = interaction.fields && typeof interaction.fields.getTextInputValue === 'function' ? interaction.fields.getTextInputValue('name') : '';
      const name = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      config = await updateConfig(interaction.guildId, { ticketStaffName: name || null });
      logEvent('setup', 'ticket_staff_name', { ...ixCtx(interaction), custom: Boolean(name) });
      note = name ? `✅ Tên nhân viên ẩn danh: **${name}** (dùng cho mọi loại ticket khi trả lời ẩn danh).` : '✅ Đã xoá tên tuỳ chỉnh — dùng tên mặc định theo loại ticket.';
      break;
    }
    case 'voicechan':
    case 'voiceclear': {
      view = 'voice';
      const channelId = parts[1] === 'voicechan' ? values[0] || null : null;
      config = await updateConfig(interaction.guildId, { hangChannelId: channelId });
      const res = await voiceHang.syncGuild(interaction.client, interaction.guildId, config);
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: parts[1], set: Boolean(channelId), voice: res.action });
      note = voiceHang.noteOf(res, config);
      break;
    }
    case 'post':
      note = await postPanel(interaction, config);
      config = await getOrCreateConfig(interaction.guildId); // the stored dashboard ids may have changed
      break;
    case 'gnview':
      view = 'gn';
      break;
    case 'main':
      break;
    case 'gnchan':
      view = 'gn';
      config = await updateConfig(interaction.guildId, { gnChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'gnchan', set: Boolean(values[0]) });
      break;
    case 'gnpost':
      view = 'gn';
      note = await postGnPanel(interaction, config);
      config = await getOrCreateConfig(interaction.guildId); // the stored panel ids may have changed
      break;
    case 'mbview':
      view = 'mb';
      break;
    case 'mbchan':
      view = 'mb';
      config = await updateConfig(interaction.guildId, { mailChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'mbchan', set: Boolean(values[0]) });
      break;
    case 'mbinbox':
      view = 'mb';
      config = await updateConfig(interaction.guildId, { mailInboxChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'mbinbox', set: Boolean(values[0]) });
      break;
    case 'mbpost':
      view = 'mb';
      note = await postMailPanel(interaction, config);
      config = await getOrCreateConfig(interaction.guildId); // the stored panel ids may have changed
      break;
    case 'evview':
      view = 'ev';
      break;
    case 'evchan':
      view = 'ev';
      config = await updateConfig(interaction.guildId, { eventChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'evchan', set: Boolean(values[0]) });
      break;
    case 'evwatch':
      view = 'ev';
      config = await updateConfig(interaction.guildId, { eventWatchChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'evwatch', set: Boolean(values[0]) });
      break;
    case 'evadmin':
      view = 'ev';
      config = await updateConfig(interaction.guildId, { eventAdminChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'evadmin', set: Boolean(values[0]) });
      break;
    case 'evpost':
      view = 'ev';
      note = await postEventPanel(interaction, config);
      config = await getOrCreateConfig(interaction.guildId); // the stored panel ids may have changed
      break;
    case 'gateview':
      view = 'gate';
      break;
    case 'gatepage': // the second gate page: the branch role + ✏️ Lời chào
      view = 'gate2';
      break;
    case 'gatechan':
      view = 'gate';
      config = await updateConfig(interaction.guildId, { gateChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'gatechan', set: Boolean(values[0]) });
      break;
    case 'gateguestrole': {
      view = 'gate';
      // the guest role is handed out on a click-and-approve: it must be safe like the other gate roles (checked here, and again by the health lines)
      const problem = values[0] ? roleProblem(interaction.guild, values[0], config, 'guest') : null;
      if (problem && problem !== 'no_manage_roles' && problem !== 'no_bot') {
        note = `⚠️ Role khách <@&${values[0]}> chưa lưu: ${PROBLEM_TEXT[problem]}.`;
        logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'gateguestrole', set: false, problem });
        break;
      }
      config = await updateConfig(interaction.guildId, { guestRoleId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'gateguestrole', set: Boolean(values[0]) });
      note = values[0] ? '🤝 Đã lưu role khách. Bấm 📌 để bảng cổng vào hiện nút Khách.' : '🤝 Đã tắt nút Khách. Bấm 📌 để bảng cổng vào cập nhật.';
      break;
    }
    case 'gatebranchrole': {
      view = 'gate2';
      const roleIds = [...new Set(values)].filter(Boolean).slice(0, 10);
      // the branch roles are handed out on approval: they must be safe like the other gate roles (checked here, and again by the health lines)
      let problem = null;
      for (const roleId of roleIds) {
        const found = roleProblem(interaction.guild, roleId, config, 'branch');
        if (found && found !== 'no_manage_roles' && found !== 'no_bot') {
          problem = { roleId, problem: found };
          break;
        }
      }
      if (problem) {
        note = `⚠️ Role bang nhánh <@&${problem.roleId}> chưa lưu: ${PROBLEM_TEXT[problem.problem]}.`;
        logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'gatebranchrole', set: false, problem: problem.problem });
        break;
      }
      config = await updateConfig(interaction.guildId, { branchRoleIds: roleIds, gateBranchRoleId: roleIds[0] || null });
      rolesChanged = true;
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'gatebranchrole', set: roleIds.length > 0, count: roleIds.length });
      note = roleIds.length ? '🌿 Đã lưu role bang nhánh. Form xin vào giờ có thêm lựa chọn Bang chiến / Bang nhánh.' : '🌿 Đã tắt lựa chọn bang nhánh.';
      break;
    }
    case 'branchwarChan': {
      view = 'gate2';
      config = await updateConfig(interaction.guildId, { branchWarChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'branchwarChan', set: Boolean(values[0]) });
      note = values[0] ? '🌿 Đã lưu kênh báo danh war bang nhánh.' : '🌿 Đã bỏ kênh riêng: war bang nhánh sẽ đăng chung kênh thông báo.';
      break;
    }
    case 'gateguest': // retired role selects of older /setup messages: nothing is saved, the gate view is just redrawn
    case 'gatepending':
      view = 'gate';
      break;
    case 'gatestranger':
      view = 'gate';
      if (values[0] && values[0] === config.guestRoleId) {
        note = `⚠️ Role người lạ <@&${values[0]}> chưa lưu: ${PROBLEM_TEXT.guest_same_as_stranger}.`;
        break;
      }
      config = await updateConfig(interaction.guildId, { strangerRoleId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'gatestranger', set: Boolean(values[0]) });
      break;
    case 'gateadmin':
      view = 'gate';
      config = await updateConfig(interaction.guildId, { gateAdminChannelId: values[0] || null });
      logEvent('setup', 'channel_set', { ...ixCtx(interaction), select: 'gateadmin', set: Boolean(values[0]) });
      break;
    case 'gatetoggle':
      view = 'gate';
      config = await updateConfig(interaction.guildId, { features: { ...featuresOf(config), gate: !isOn(config, 'gate') }, gateEnabled: !isOn(config, 'gate') });
      logEvent('setup', 'gate_toggle', { ...ixCtx(interaction), enabled: isOn(config, 'gate') });
      break;
    case 'gateauto':
      view = 'gate';
      config = await updateConfig(interaction.guildId, { gateAutoApprove: config.gateAutoApprove === false });
      logEvent('setup', 'gate_auto', { ...ixCtx(interaction), enabled: config.gateAutoApprove !== false });
      note = config.gateAutoApprove !== false ? '🤖 Đã bật tự duyệt. Bấm 📌 để bảng cổng vào cập nhật chú thích.' : '✋ Đã tắt tự duyệt: mọi yêu cầu chờ quản lý. Bấm 📌 để bảng cổng vào cập nhật chú thích.';
      break;
    case 'gatepost':
      view = 'gate';
      note = await postGatePanel(interaction, config);
      config = await getOrCreateConfig(interaction.guildId); // the stored panel ids may have changed
      break;
    case 'gatewelcomeModal': {
      view = 'gate';
      const parsed = readWelcomeModal(interaction.fields, interaction.guild, config);
      config = await updateConfig(interaction.guildId, { gateGuildName: parsed.guildName, gateWelcomeMember: parsed.member });
      logEvent('setup', 'gate_welcome', { ...ixCtx(interaction), custom: { member: Boolean(parsed.member), name: Boolean(parsed.guildName) } });
      note = '✅ Đã lưu lời chào (bấm 📌 để bảng cổng vào cập nhật tên bang).';
      break;
    }
    default:
      return;
  }
  if (rolesChanged) {
    await memberSync.syncGuild(interaction.guild, config);
    await refreshAfterToggle(interaction.client, interaction.guildId);
  }
  return interaction.editReply(await setupView(interaction, config, note, view));
}

// The note under the 🧩 view after saving: what was saved, and the extra setup of every feature that was just turned on.
function featuresNote(before, next) {
  const turnedOn = FEATURES.filter((f) => next[f.key] && !before[f.key]);
  const lines = ['✅ Đã lưu. Thẻ bang chiến và bảng điều khiển sẽ cập nhật ngay.'];
  for (const f of turnedOn) if (f.setup) lines.push(f.setup);
  if (turnedOn.length) lines.push('Rồi bấm ↩ Quay lại → 📌 Đăng tất cả để đăng bảng của tính năng mới bật.');
  return lines.join('\n');
}

// The war messages (buttons) and the dashboard follow a change of toggles. Never throws.
async function refreshAfterToggle(client, guildId) {
  try {
    for (const event of await warService.listActiveEvents(guildId)) if (event.messageId) scheduleRefresh(client, event._id, 0);
    schedulePanelRefresh(client, guildId, 0);
  } catch (err) {
    console.error('[setup] refresh after toggle:', err.message);
  }
}

// Posts / refreshes the member panel "Liên kết tên trong game" in the chosen channel.
async function postGnPanel(interaction, config) {
  if (!config.gnChannelId) return '⚠️ Hãy chọn kênh liên kết tên trước.';
  try {
    const res = await postOrUpdateGnPanel(interaction.client, config);
    logEvent('setup', 'gn_panel_posted', { ...ixCtx(interaction), result: res.action, channel: res.channelId });
    return res.action === 'edited' ? `✅ Đã làm mới bảng liên kết tên ở <#${res.channelId}>.` : `✅ Đã đăng bảng liên kết tên ở <#${res.channelId}>.`;
  } catch (err) {
    console.error('[setup] post gn panel:', err.message);
    logEvent('setup', 'gn_panel_posted', { ...ixCtx(interaction), result: 'error', channel: config.gnChannelId, err });
    return `❌ Không gửi được vào <#${config.gnChannelId}>. Kiểm tra quyền của bot (Xem kênh, Gửi tin nhắn).`;
  }
}

// Posts / refreshes the gate panel "Chào mừng" in the gate channel.
async function postGatePanel(interaction, config) {
  if (!config.gateChannelId) return '⚠️ Hãy chọn kênh cổng vào trước.';
  try {
    const res = await postOrUpdateGatePanel(interaction.client, config);
    logEvent('setup', 'gate_panel_posted', { ...ixCtx(interaction), result: res.action, channel: res.channelId });
    return res.action === 'edited' ? `✅ Đã làm mới bảng cổng vào ở <#${res.channelId}>.` : `✅ Đã đăng bảng cổng vào ở <#${res.channelId}>.`;
  } catch (err) {
    console.error('[setup] post gate panel:', err.message);
    logEvent('setup', 'gate_panel_posted', { ...ixCtx(interaction), result: 'error', channel: config.gateChannelId, err });
    return `❌ Không gửi được vào <#${config.gateChannelId}>. Kiểm tra quyền của bot (Xem kênh, Gửi tin nhắn).`;
  }
}

// Posts / refreshes the member panel "Hòm thư góp ý" in the chosen channel.
async function postMailPanel(interaction, config) {
  if (!config.mailChannelId) return '⚠️ Hãy chọn kênh đặt bảng hòm thư trước.';
  if (!inboxOf(config)) return '⚠️ Hãy chọn kênh nhận thư (hoặc kênh admin) trước.';
  try {
    const res = await postOrUpdateMailPanel(interaction.client, config);
    logEvent('setup', 'mail_panel_posted', { ...ixCtx(interaction), result: res.action, channel: res.channelId });
    return res.action === 'edited' ? `✅ Đã làm mới bảng hòm thư ở <#${res.channelId}>.` : `✅ Đã đăng bảng hòm thư ở <#${res.channelId}>.`;
  } catch (err) {
    console.error('[setup] post mail panel:', err.message);
    logEvent('setup', 'mail_panel_posted', { ...ixCtx(interaction), result: 'error', channel: config.mailChannelId, err });
    return `❌ Không gửi được vào <#${config.mailChannelId}>. Kiểm tra quyền của bot (Xem kênh, Gửi tin nhắn).`;
  }
}

// Posts / refreshes the persistent event management panel in the management channel (event channel, else the admin channel).
async function postEventPanel(interaction, config) {
  const channelId = eventAdminChannelOf(config);
  if (!channelId) return '⚠️ Hãy chọn kênh quản lý sự kiện (hoặc kênh admin) trước.';
  try {
    const res = await postOrUpdateEventPanel(interaction.client, config);
    logEvent('setup', 'event_panel_posted', { ...ixCtx(interaction), result: res.action, channel: res.channelId });
    return res.action === 'edited' ? `✅ Đã làm mới bảng quản lý sự kiện ở <#${res.channelId}>.` : `✅ Đã đăng bảng quản lý sự kiện ở <#${res.channelId}>.`;
  } catch (err) {
    console.error('[setup] post event panel:', err.message);
    logEvent('setup', 'event_panel_posted', { ...ixCtx(interaction), result: 'error', channel: channelId, err });
    return `❌ Không gửi được vào <#${channelId}>. Kiểm tra quyền của bot (Xem kênh, Gửi tin nhắn).`;
  }
}

// Posts / refreshes the public ticket panel in ticketChannelId (or the announce channel) and makes sure the staff roles
// can see / close the private threads created there and read the posts in the TICKET HỖ TRỢ forum.
async function postTicketPanel(interaction, config) {
  const channelId = config.ticketChannelId || config.announceChannelId;
  if (!channelId) return '⚠️ Hãy chọn kênh đặt bảng ticket (hoặc kênh thông báo) trước.';
  try {
    const res = await postOrUpdateTicketPanel(interaction.client, config);
    logEvent('setup', 'ticket_panel_posted', { ...ixCtx(interaction), result: res.action, channel: res.channelId });
    const lines = [res.action === 'edited' ? `✅ Đã làm mới bảng ticket ở <#${res.channelId}>.` : `✅ Đã đăng bảng ticket ở <#${res.channelId}>.`];
    const access = await ensureStaffThreadAccess(interaction.client, interaction.guild, config);
    if (access.granted.length) lines.push('✅ Đã cấp quyền Quản lý thread ở kênh đó cho role nhân viên / role quản lý để xem và đóng ticket.');
    for (const w of access.warnings) lines.push(`⚠️ ${w}`);
    if (config.ticketForumChannelId) {
      try {
        const forum = await interaction.client.channels.fetch(config.ticketForumChannelId);
        if (forum) {
          const forumAccess = await ensureStaffThreadAccess(interaction.client, interaction.guild, config, forum);
          if (forumAccess.granted.length) lines.push('✅ Đã cấp quyền xem kênh TICKET HỖ TRỢ cho role nhân viên / role quản lý.');
          for (const w of forumAccess.warnings) lines.push(`⚠️ ${w}`);
        } else {
          lines.push('⚠️ Không tìm thấy kênh forum TICKET HỖ TRỢ đã lưu — bấm 📰 Kênh TICKET HỖ TRỢ để tạo / chọn lại.');
        }
      } catch (err) {
        lines.push('⚠️ Không tìm thấy kênh forum TICKET HỖ TRỢ đã lưu — bấm 📰 Kênh TICKET HỖ TRỢ để tạo / chọn lại.');
      }
    } else {
      lines.push('⚠️ Chưa có kênh forum TICKET HỖ TRỢ — bấm 📰 Kênh TICKET HỖ TRỢ để bot tạo kênh, nếu chưa có thì ticket mới không mở được.');
    }
    return lines.join('\n');
  } catch (err) {
    console.error('[setup] post ticket panel:', err.message);
    logEvent('setup', 'ticket_panel_posted', { ...ixCtx(interaction), result: 'error', channel: channelId, err });
    return `❌ Không gửi được vào <#${channelId}>. Kiểm tra quyền của bot (Xem kênh, Gửi tin nhắn).`;
  }
}

const normForumName = (name) => String(name || '').trim().toLocaleLowerCase('vi').replace(/[\s\-_]+/g, ' ');

// Creates (or adopts) a staff-only forum channel (TICKET HỖ TRỢ, LƯU TRỮ TICKET) with the given tags and saves its id
// under spec.savedKey. @everyone is denied View, so ticket creators never see it.
async function ensureStaffForumChannel(interaction, config, spec) {
  const { savedKey, name, tags = [], logAction, noGuild, createFailed, createdText, adoptedText, grantedText } = spec;
  const guild = interaction.guild;
  if (!guild || !guild.channels) return noGuild;
  const listChannels = async () => {
    if (typeof guild.channels.fetch === 'function') {
      try {
        return await guild.channels.fetch();
      } catch (err) {
        console.error('[setup] fetch channels:', err.message);
      }
    }
    return guild.channels.cache;
  };
  const byName = async () => {
    const all = await listChannels();
    if (!all || typeof all.values !== 'function') return null;
    for (const ch of all.values()) {
      if (ch && ch.type === ChannelType.GuildForum && normForumName(ch.name) === normForumName(name)) return ch;
    }
    return null;
  };
  let forum = null;
  let created = false;
  if (config[savedKey]) {
    try {
      const found = await interaction.client.channels.fetch(config[savedKey]);
      if (found && found.type === ChannelType.GuildForum) forum = found;
    } catch (err) {
      console.error(`[setup] stored ${logAction} forum:`, err.message);
    }
  }
  if (!forum) forum = await byName();
  if (!forum) {
    try {
      const panelId = config.ticketChannelId || config.announceChannelId;
      let parent = null;
      if (panelId) {
        try {
          const panel = await interaction.client.channels.fetch(panelId);
          parent = (panel && panel.parentId) || null;
        } catch (err) {
          parent = null;
        }
      }
      const everyoneId = (guild.roles && guild.roles.everyone && guild.roles.everyone.id) || guild.id;
      const overwrites = [{ id: everyoneId, deny: [PermissionFlagsBits.ViewChannel], type: OverwriteType.Role }];
      for (const roleId of staffRoleIds(config)) {
        if (roleId === everyoneId) continue;
        overwrites.push({ id: roleId, allow: STAFF_FORUM_ALLOW, type: OverwriteType.Role });
      }
      const botId = interaction.client.user && interaction.client.user.id;
      if (botId) overwrites.push({ id: botId, allow: BOT_FORUM_ALLOW, type: OverwriteType.Member });
      const opts = {
        name,
        type: ChannelType.GuildForum,
        permissionOverwrites: overwrites,
      };
      if (tags.length) opts.availableTags = tags.map((tag) => ({ name: tag }));
      if (parent) opts.parent = parent;
      forum = await guild.channels.create(opts);
      created = true;
    } catch (err) {
      console.error(`[setup] create ${logAction} forum:`, err.message);
      logEvent('setup', logAction, { ...ixCtx(interaction), action: 'error', err });
      return createFailed;
    }
  }
  config = await updateConfig(interaction.guildId, { [savedKey]: forum.id });
  const tagRes = await ensureForumTags(forum, tags);
  const access = await ensureStaffThreadAccess(interaction.client, guild, config, forum);
  logEvent('setup', logAction, { ...ixCtx(interaction), action: created ? 'created' : 'adopted', channel: forum.id, granted: access.granted.length || undefined });
  const lines = [created ? createdText(forum.id) : adoptedText(forum.id)];
  if (access.granted.length) lines.push(grantedText);
  for (const w of [...tagRes.warnings, ...access.warnings]) lines.push(`⚠️ ${w}`);
  return lines.join('\n');
}

// The staff-only forum "TICKET HỖ TRỢ" with the Nhận Thưởng / Tặng Quà tags: every ticket posts its record there
// (title "0008 - <creator>").
function ensureTicketForum(interaction, config) {
  return ensureStaffForumChannel(interaction, config, {
    savedKey: 'ticketForumChannelId',
    name: FORUM_NAME,
    tags: FORUM_TAGS,
    logAction: 'ticket_forum',
    noGuild: `❌ Không tìm thấy server để tạo kênh ${FORUM_NAME}.`,
    createFailed: `❌ Không tạo được kênh forum ${FORUM_NAME}. Hãy kiểm tra quyền **Quản lý kênh** của bot, hoặc tạo tay kênh forum tên **${FORUM_NAME}** (2 tag Nhận Thưởng, Tặng Quà) rồi bấm lại nút 📰 Kênh TICKET HỖ TRỢ.`,
    createdText: (id) => `✅ Đã tạo kênh forum **${FORUM_NAME}** (<#${id}>) với 2 tag Nhận Thưởng, Tặng Quà — chỉ role nhân viên / role quản lý + bot xem được (người tạo ticket không thấy).`,
    adoptedText: (id) => `✅ Dùng kênh forum **${FORUM_NAME}** (<#${id}>) — đã kiểm tra 2 tag Nhận Thưởng, Tặng Quà.`,
    grantedText: `✅ Đã cấp quyền xem kênh ${FORUM_NAME} cho role nhân viên / role quản lý.`,
  });
}

// The staff-only forum "LƯU TRỮ TICKET": closed tickets' conversations are copied here as one post per ticket before
// the thread is deleted from the ticket channel.
function ensureTicketArchiveForum(interaction, config) {
  return ensureStaffForumChannel(interaction, config, {
    savedKey: 'ticketArchiveForumChannelId',
    name: ARCHIVE_FORUM_NAME,
    tags: [],
    logAction: 'ticket_archive_forum',
    noGuild: `❌ Không tìm thấy server để tạo kênh ${ARCHIVE_FORUM_NAME}.`,
    createFailed: `❌ Không tạo được kênh forum ${ARCHIVE_FORUM_NAME}. Hãy kiểm tra quyền **Quản lý kênh** của bot, hoặc tạo tay kênh forum tên **${ARCHIVE_FORUM_NAME}** rồi bấm lại nút 🗂 Kênh lưu trữ ticket.`,
    createdText: (id) => `✅ Đã tạo kênh forum **${ARCHIVE_FORUM_NAME}** (<#${id}>) — chỉ role nhân viên / role quản lý + bot xem được (người tạo ticket không thấy). Ticket đóng sẽ được lưu hội thoại vào đây rồi xoá thread khỏi kênh đặt bảng ticket.`,
    adoptedText: (id) => `✅ Dùng kênh forum **${ARCHIVE_FORUM_NAME}** (<#${id}>). Ticket đóng sẽ được lưu hội thoại vào đây rồi xoá thread khỏi kênh đặt bảng ticket.`,
    grantedText: `✅ Đã cấp quyền xem kênh ${ARCHIVE_FORUM_NAME} cho role nhân viên / role quản lý.`,
  });
}

// Edits the stored dashboard when it still exists, else posts a new one (and stores its ids).
async function postPanel(interaction, config) {
  if (!config.announceChannelId || !config.adminChannelId) return '⚠️ Hãy chọn kênh thông báo và kênh admin trước.';
  try {
    const res = await postOrUpdatePanel(interaction.client, config);
    logEvent('setup', 'panel_posted', { ...ixCtx(interaction), result: res.action, channel: res.channelId });
    return res.action === 'edited'
      ? `✅ Đã làm mới bảng điều khiển ở <#${res.channelId}>.`
      : `✅ Đã đăng bảng điều khiển ở <#${res.channelId}>.`;
  } catch (err) {
    console.error('[setup] post panel:', err.message);
    logEvent('setup', 'panel_posted', { ...ixCtx(interaction), result: 'error', channel: config.adminChannelId, err });
    return `❌ Không gửi được vào <#${config.adminChannelId}>. Kiểm tra quyền của bot (Xem kênh, Gửi tin nhắn, Nhúng liên kết).`;
  }
}

module.exports = { handle, setupView };
