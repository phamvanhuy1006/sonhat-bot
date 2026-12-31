const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  PermissionFlagsBits,
} = require('discord.js');
const warService = require('../../services/warService');
const { STATUS_LABELS } = warService;
const { discordTs } = require('../../utils/time');
const { truncate, textDisplay, separator, v2Payload } = require('./common');
const { missingLine } = require('../eventStats');
const { headcountLines } = require('../../services/headcountService');
const { isOn, FEATURES, enabledLine } = require('../../services/features');
const { KINDS } = require('../../services/ticketService');

const PANEL_COLOR = 0x9b59b6;

const button = (id, label, style = ButtonStyle.Secondary, disabled = false) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);

// The admin dashboard: ONE live Components V2 message (refreshed by bot/refresher.js).
// `cards` = [{ event, stats }] of the open events (a scrim and a war may both be open), scrim first: it closes earlier in the
// week. A card that has no event says so in its own block, so a missing scrim is not mistaken for a missing war.
// `game` = { count, at } of the last in-game roster import;
// `roleEmpty` = the member role is set but nobody holds it (the member cache is complete): the "⏳ chưa đăng ký" count is left out and this is said instead.
// `headcount` = { official, apprentice } of the latest game roster (null without a roster: no quân số line); `rosterTarget` = the wanted number of official members.
// The ids of the buttons carry the event id (`adm:lock:<eid>`): with two events open, "chốt" must not act on the other one. The
// no-id spellings still answer (an old dashboard, drawn before this change), picking the current event as they used to.
function eventBlock({ event = null, stats = null }, kind) {
  const scrim = kind === 'scrim';
  const branch = kind === 'war-branch';
  const icon = scrim ? '🟣' : branch ? '🌿' : '⚔️';
  const lines = [];
  if (event && stats) {
    lines.push(`${icon} **${truncate(event.title, 150)}** · ${STATUS_LABELS[event.status] || event.status}`);
    if (event.status === 'open') {
      const deadline = new Date(event.deadlineAt);
      lines.push(`⏰ Chốt ${discordTs(deadline, 't')} ${discordTs(deadline, 'd')} (${discordTs(deadline, 'R')})`);
    }
    lines.push(
      `✅ **${stats.join}**/${stats.capacity} đi · ❌ ${stats.absent} vắng${stats.reserve ? ` · 🪑 ${stats.reserve} dự bị` : ''}${stats.unregistered === null ? '' : ` · ⏳ ${stats.unregistered} chưa đăng ký`}`
    );
    lines.push(...stats.missing.map(missingLine));
  } else {
    lines.push(scrim ? '🟣 Chưa có scrim tuần này' : branch ? '🌿 Chưa có bang nhánh tuần này' : '⚔️ Chưa có bang chiến tuần này');
  }
  const has = Boolean(event);
  const locked = has && event.status === 'locked';
  const canLock = has && (event.status === 'open' || event.status === 'locked');
  const canPublish = has && event.status !== 'done';
  const eid = has ? `:${event._id}` : '';
  // A block without an event still shows its buttons (disabled), and two blocks must not share a custom id: no event, the id
  // says so plainly (`adm:lock:none-<kind>`, `tm:pub:none`). Handlers only read the third field as an event id, and refuse
  // anything that is not one, so those fall back to the current event like the old ids did.
  const suffix = eid || `:none-${kind}`;
  return { lines, locked, canLock, canPublish, has, eid, suffix, scrim, branch, kind };
}

function buildPanel({ cards, event = null, stats = null, game = null, roleEmpty = false, headcount = null, rosterTarget, config = null } = {}) {
  // `cards` is the current shape; a lone { event, stats } is the single-event shape (and the no-event case), kept so callers
  // and older tests keep working. Without either, both blocks are drawn empty.
  const list = cards ? [...cards] : event || stats ? [{ kind: 'war', event, stats }] : [{ kind: 'scrim', event: null, stats: null }, { kind: 'war', event: null, stats: null }];
  if (!cards && config && warService.isBranchMode(config) && config.branchWarChannelId && !list.some((c) => c.kind === 'war-branch')) {
    list.push({ kind: 'war-branch', event: null, stats: null });
  }
  const blocks = list.map((c) => ({ ...eventBlock(c, c.kind), kind: c.kind }));
  const rows = blocks.map((b) => {
    if (b.scrim) {
      return new ActionRowBuilder().addComponents(
        button('adm:scrimModal', b.has ? '🟣 Tạo scrim tuần sau' : '🟣 Tạo scrim', ButtonStyle.Primary),
        b.locked ? button(`adm:lock${b.suffix}`, '🟢 Mở lại', ButtonStyle.Success) : button(`adm:lock${b.suffix}`, '🔒 Chốt', ButtonStyle.Secondary, !b.canLock),
        button(`adm:regexp${b.suffix}`, '📋 Dữ liệu scrim', ButtonStyle.Secondary, !b.has),
        button(b.has ? `adm:unreg:${b.eid.slice(1)}` : 'adm:unreg:none-scrim', '👥 Chưa đăng ký', ButtonStyle.Secondary, !b.has)
      );
    }
    if (b.branch) {
      return new ActionRowBuilder().addComponents(
        button('adm:branchModal', b.has ? '🌿 Tạo bang nhánh tuần sau' : '🌿 Tạo bang nhánh', ButtonStyle.Primary),
        b.locked ? button(`adm:lock${b.suffix}`, '🟢 Mở lại', ButtonStyle.Success) : button(`adm:lock${b.suffix}`, '🔒 Chốt', ButtonStyle.Secondary, !b.canLock),
        button(`tm:pub${b.eid || ':none-war-branch'}`, '📢 Công bố', ButtonStyle.Primary, !b.canPublish),
        button(`adm:regexp${b.suffix}`, '📋 Dữ liệu đăng ký', ButtonStyle.Secondary, !b.has),
        button(b.has ? `adm:unreg:${b.eid.slice(1)}` : 'adm:unreg:none-war-branch', '👥 Chưa đăng ký', ButtonStyle.Secondary, !b.has)
      );
    }
    return new ActionRowBuilder().addComponents(
      button('adm:create', '⚔️ Tạo bang chiến', ButtonStyle.Primary),
      b.locked ? button(`adm:lock${b.suffix}`, '🟢 Mở lại', ButtonStyle.Success) : button(`adm:lock${b.suffix}`, '🔒 Chốt', ButtonStyle.Secondary, !b.canLock),
      button(`tm:pub${b.eid || ':none'}`, '📢 Công bố', ButtonStyle.Primary, !b.canPublish),
      button(`adm:regexp${b.suffix}`, '📋 Dữ liệu đăng ký', ButtonStyle.Secondary, !b.has)
    );
  });
  const member = ['👥 **Thành viên**'];
  if (config) {
    const roleList = (label, ids) => `${label}: ${ids.length ? ids.map((id) => `<@&${id}>`).join(' ') : '_chưa chọn_'}`;
    member.push(
      [
        roleList('⚔️ Bang chiến', warService.warRoleIdsOf(config)),
        roleList('🌿 Bang nhánh', warService.branchRoleIdsOf(config)),
        roleList('🟣 Scrim', warService.scrimRoleIdsOf(config)),
      ].join(' · ')
    );
  }
  if (roleEmpty) member.push('⚠️ Role thành viên chưa có ai');
  if (game) member.push(`🎮 Game: ${game.count} người · cập nhật ${discordTs(new Date(game.at), 'R')}`);
  member.push(...headcountLines(headcount, rosterTarget));

  const container = new ContainerBuilder()
    .setAccentColor(PANEL_COLOR)
    .addTextDisplayComponents(textDisplay('### 🏯 Bảng điều khiển'), textDisplay(blocks.map((b) => b.lines.join('\n')).join('\n\n')));
  for (const row of rows) container.addActionRowComponents(row);
  container
    .addSeparatorComponents(separator())
    .addTextDisplayComponents(textDisplay(member.join('\n')))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        button('adm:unreg', '👥 Chưa đăng ký'),
        button('adm:game', '🎮 Thành viên game'),
        button('adm:report', '📊 Báo cáo')
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(button('adm:roles', '🎭 Role thành viên'), button('adm:settings', '⚙️ Cài đặt'), button('adm:offcfg', '🎚️ Ngưỡng'))
    )
    .addTextDisplayComponents(textDisplay('-# Chỉ quản lý dùng được các nút này.'));
  return v2Payload([container]);
}

// The 🎭 Role thành viên picker (admin dashboard -> adm:roles): the three role lists that decide who is a member and who
// may play each kind. Any role in a list counts, and a person holding several roles is still counted once.
function buildRolesView(config, { note = null, memberCount = null } = {}) {
  const roleSelect = (customId, placeholder, ids) => {
    const menu = new RoleSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).setMinValues(0).setMaxValues(10);
    if (ids.length) menu.setDefaultRoles(ids.slice(0, 10));
    return menu;
  };
  const warRoles = warService.warRoleIdsOf(config);
  const branchRoles = warService.branchRoleIdsOf(config);
  const scrimRoles = warService.scrimRoleIdsOf(config);
  const roleLine = (label, ids) => `${ids.length ? '✅' : '⚪'} ${label}: ${ids.length ? ids.map((id) => `<@&${id}>`).join(' ') : '_chưa chọn_'}`;
  const count = Number.isInteger(memberCount) ? `\n👥 Thành viên theo dõi: **${memberCount}** người (giữ nhiều role vẫn tính một lần).` : '';
  const lines = [
    '**🎭 Role thành viên**',
    'Chọn nhiều role cho mỗi danh sách. Người giữ bất kỳ role nào trong danh sách được tính là thành viên.',
    roleLine('⚔️ Bang chiến', warRoles),
    roleLine('🌿 Bang nhánh', branchRoles),
    roleLine('🟣 Scrim', scrimRoles),
    `Chọn xong là lưu ngay; bảng discord_members tự đồng bộ theo danh sách.${count}`,
  ];
  if (note) lines.push('', note);
  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(roleSelect('adm:rolelist:war', 'Bang chiến: các role được tính là thành viên (nhiều role được; trống = mọi người)', warRoles)),
      new ActionRowBuilder().addComponents(roleSelect('adm:rolelist:branch', 'Bang nhánh: các role được tính là thành viên (nhiều role được)', branchRoles)),
      new ActionRowBuilder().addComponents(roleSelect('adm:rolelist:scrim', 'Scrim: các role được tham gia scrim (nhiều role được)', scrimRoles)),
      new ActionRowBuilder().addComponents(button('adm:rolesync', '🔄 Đồng bộ thành viên')),
    ],
  };
}

// Permissions the bot needs in the announce / admin channel, with their Vietnamese names.
const CHANNEL_PERMISSIONS = [
  ['ViewChannel', 'Xem kênh'],
  ['SendMessages', 'Gửi tin nhắn'],
  ['EmbedLinks', 'Nhúng liên kết'],
  ['AttachFiles', 'Đính kèm tệp'],
];

// Names of the CHANNEL_PERMISSIONS the bot lacks in `channel`; null when the channel is unknown.
function missingPermissions(guild, channel) {
  if (!channel || !guild || !guild.members || !guild.members.me || typeof channel.permissionsFor !== 'function') return null;
  const perms = channel.permissionsFor(guild.members.me);
  if (!perms) return null;
  return CHANNEL_PERMISSIONS.filter(([flag]) => !perms.has(PermissionFlagsBits[flag])).map(([, name]) => name);
}

function channelLine(label, id, guild) {
  if (!id) return `⚠️ ${label}: _chưa chọn_`;
  const channel = guild && guild.channels && guild.channels.cache ? guild.channels.cache.get(id) : null;
  if (guild && !channel) return `⚠️ ${label}: <#${id}>. Bot không thấy kênh này.`;
  const missing = missingPermissions(guild, channel);
  if (missing && missing.length) return `⚠️ ${label}: <#${id}>. Bot thiếu quyền: ${missing.join(', ')}`;
  return `✅ ${label}: <#${id}>`;
}

// Ephemeral /setup view; selects show current values. `ctx` = { guild?, memberCount?, moveEvent? }:
//  - guild: the bot's permissions in the announce / admin channel are checked (when given),
//  - memberCount: members with the member role (only when the member cache is known to be complete),
//  - botRoleIds: the chosen manager roles that belong to a bot / integration (nobody can hold them like a normal role),
//  - moveEvent: an open/locked event whose message sits in another channel -> a "Chuyển bài" button.
// The second /setup screen (ctx.view === 'gn'): where the member panel "🎮 Liên kết tên trong game" goes.
function buildGnSetupView(config, note, ctx = {}) {
  const chan = new ChannelSelectMenuBuilder()
    .setCustomId('setup:gnchan')
    .setPlaceholder('Kênh liên kết tên trong game')
    .setChannelTypes(ChannelType.GuildText);
  if (config.gnChannelId) chan.setDefaultChannels(config.gnChannelId);
  const lines = [
    '**🎮 Bảng liên kết tên trong game**',
    'Thành viên tự chọn nhân vật của mình trong game ở bảng này (dùng lúc nào cũng được).',
    config.gnChannelId ? channelLine('Kênh', config.gnChannelId, ctx.guild) : '⚠️ Kênh: _chưa chọn_',
    config.gnPanelMessageId ? '✅ Bảng đã đăng. Bấm nút bên dưới để làm mới (hoặc đăng lại nếu bị xoá).' : 'Chưa đăng bảng.',
  ];
  if (note) lines.push('', note);
  return {
    content: lines.join('\n'),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(chan),
      new ActionRowBuilder().addComponents(button('setup:gnpost', '📌 Đăng / làm mới bảng liên kết tên', ButtonStyle.Success, !config.gnChannelId), button('setup:main', '↩ Quay lại')),
    ],
  };
}

// The third /setup screen (ctx.view === 'mb'): the "📮 Hòm thư góp ý" panel channel and the inbox channel where managers read the letters.
// ctx.mailReady = the owner's public key is installed (anonymous letters possible).
function buildMailSetupView(config, note, ctx = {}) {
  const inboxId = config.mailInboxChannelId || config.adminChannelId;
  const chan = new ChannelSelectMenuBuilder().setCustomId('setup:mbchan').setPlaceholder('Kênh đặt bảng hòm thư (thành viên thấy nút gửi)').setChannelTypes(ChannelType.GuildText);
  if (config.mailChannelId) chan.setDefaultChannels(config.mailChannelId);
  const inbox = new ChannelSelectMenuBuilder().setCustomId('setup:mbinbox').setPlaceholder('Kênh nhận thư (quản lý đọc), mặc định = kênh admin').setChannelTypes(ChannelType.GuildText);
  if (inboxId) inbox.setDefaultChannels(inboxId);
  const lines = [
    '**📮 Hòm thư góp ý**',
    'Thành viên gửi góp ý (có thể ẩn danh) từ bảng này. Thư hiện ở kênh nhận thư để quản lý xem và trả lời.',
    config.mailChannelId ? channelLine('Kênh bảng', config.mailChannelId, ctx.guild) : '⚠️ Kênh bảng: _chưa chọn_',
    inboxId ? channelLine(`Kênh nhận thư${config.mailInboxChannelId ? '' : ' (= kênh admin)'}`, inboxId, ctx.guild) : '⚠️ Kênh nhận thư: _chưa chọn_ (và chưa có kênh admin)',
    ctx.mailReady ? `🔑 Thư ẩn danh: sẵn sàng${ctx.mailFingerprint ? ` · dấu vân tay khoá: \`${ctx.mailFingerprint}\` (so với lúc chạy mail:keygen)` : ''}` : '⚠️ Thư ẩn danh: chưa bật (chưa có config/mailbox-public.pem, chủ bot chạy `npm run mail:keygen`). Gửi kèm tên vẫn dùng được.',
    config.mailPanelMessageId ? '✅ Bảng đã đăng. Bấm nút bên dưới để làm mới (hoặc đăng lại nếu bị xoá).' : 'Chưa đăng bảng.',
  ];
  if (note) lines.push('', note);
  return {
    content: lines.join('\n'),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(chan),
      new ActionRowBuilder().addComponents(inbox),
      new ActionRowBuilder().addComponents(button('setup:mbpost', '📌 Đăng / làm mới bảng hòm thư', ButtonStyle.Success, !config.mailChannelId || !inboxId), button('setup:main', '↩ Quay lại')),
    ],
  };
}

// The fourth /setup screen (ctx.view === 'ev'): the watched channel (a manager's post there becomes an event, its card answers the post) and where
// managers handle events (the shortfall notice and the persistent panel; unset = the admin channel, and the line says so). ctx.watchOn = false: the bot
// logged in without the Message Content intent. (The old "card channel" eventChannelId has no picker any more: only a fallback for older events.)
function buildEventSetupView(config, note, ctx = {}) {
  const adminId = config.eventAdminChannelId || config.adminChannelId;
  const admin = new ChannelSelectMenuBuilder().setCustomId('setup:evadmin').setPlaceholder('Kênh quản lý sự kiện (bảng quản lý, tin thiếu người)').setChannelTypes(ChannelType.GuildText);
  if (config.eventAdminChannelId) admin.setDefaultChannels(config.eventAdminChannelId);
  const watch = new ChannelSelectMenuBuilder().setCustomId('setup:evwatch').setPlaceholder('Kênh đăng bài sự kiện (bài của quản lý ở đây được mở báo danh)').setChannelTypes(ChannelType.GuildText).setMinValues(0).setMaxValues(1);
  if (config.eventWatchChannelId) watch.setDefaultChannels(config.eventWatchChannelId);
  const watchLine = !config.eventWatchChannelId
    ? '⚠️ Kênh đăng bài sự kiện: _chưa chọn_ (chưa có cách tạo sự kiện mới)'
    : ctx.watchOn === false
      ? `⚠️ Kênh đăng bài sự kiện: <#${config.eventWatchChannelId}>. Bot chưa đọc được bài: bật **Message Content Intent** ở Discord Developer Portal → Bot rồi khởi động lại bot.`
      : channelLine('Kênh đăng bài sự kiện', config.eventWatchChannelId, ctx.guild);
  const lines = [
    '**🎉 Sự kiện**',
    '• Quản lý đăng bài sự kiện ở kênh đăng bài: bot trả lời ngay dưới bài bằng thẻ điểm danh (✅ / ❌ và số người đã tick). Bài có ghi giờ thì bot tự nhắc và tự chốt theo giờ đó; không ghi giờ thì quản lý tự bấm chốt.',
    '• Bảng quản lý ở kênh quản lý sự kiện: xem, sửa, chốt, huỷ, nhắc các sự kiện đang mở.',
    watchLine,
    adminId ? channelLine(`Kênh quản lý sự kiện${config.eventAdminChannelId ? '' : ' (mặc định: kênh admin)'}`, adminId, ctx.guild) : '⚠️ Kênh quản lý sự kiện: _chưa chọn_ (và chưa có kênh admin)',
    config.eventPanelMessageId ? '✅ Bảng quản lý đã đăng. Bấm nút bên dưới để làm mới (hoặc đăng lại nếu bị xoá).' : 'Chưa đăng bảng quản lý.',
  ];
  if (note) lines.push('', note);
  return {
    content: lines.join('\n'),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(watch),
      new ActionRowBuilder().addComponents(admin),
      new ActionRowBuilder().addComponents(button('setup:evpost', '📌 Đăng / làm mới bảng quản lý sự kiện', ButtonStyle.Success, !adminId), button('setup:main', '↩ Quay lại')),
    ],
  };
}

// The fifth /setup screen (ctx.view === 'gate'): the new-member gate. ctx.health = gateHealth(config, guild) lines [{ ok, text }].
function buildGateSetupView(config, note, ctx = {}) {
  const gateChan = new ChannelSelectMenuBuilder().setCustomId('setup:gatechan').setPlaceholder('Kênh cổng vào (người mới chỉ thấy kênh này)').setChannelTypes(ChannelType.GuildText);
  if (config.gateChannelId) gateChan.setDefaultChannels(config.gateChannelId);
  const adminId = config.gateAdminChannelId || config.adminChannelId;
  const admin = new ChannelSelectMenuBuilder().setCustomId('setup:gateadmin').setPlaceholder('Kênh nhận yêu cầu vào bang (mặc định = kênh admin)').setChannelTypes(ChannelType.GuildText);
  if (config.gateAdminChannelId) admin.setDefaultChannels(config.gateAdminChannelId);
  else if (config.adminChannelId) admin.setDefaultChannels(config.adminChannelId);
  const stranger = new RoleSelectMenuBuilder().setCustomId('setup:gatestranger').setPlaceholder('Role người lạ (gán khi vào server, gỡ khi được duyệt). Để trống = không dùng').setMinValues(0).setMaxValues(1);
  if (config.strangerRoleId) stranger.setDefaultRoles(config.strangerRoleId);
  const guest = new RoleSelectMenuBuilder().setCustomId('setup:gateguestrole').setPlaceholder('Role khách (người bấm 🤝 Vào làm khách tự nhận). Để trống = không có nút').setMinValues(0).setMaxValues(1);
  if (config.guestRoleId) guest.setDefaultRoles(config.guestRoleId);
  const branchRoles = warService.branchRoleIdsOf(config);
  const branchText = branchRoles.map((id) => `<@&${id}>`).join(' ');
  const lines = [
    '**🚪 Cổng vào người mới**',
    '• Người mới chỉ thấy kênh cổng vào. Quyền kênh bạn tự chỉnh, bot không đụng.',
    '• Họ bấm ⚔️ Xin vào bang rồi nhập tên nhân vật.',
    '• Tên có trong danh sách game: bot tự duyệt, cấp role thành viên + role phái. Quản lý nhận thẻ có nút ↩️ Thu hồi.',
    '• Tên tự gõ: chờ quản lý duyệt.',
    config.guestRoleId ? `🤝 Vào làm khách: **BẬT** (ai bấm cũng tự nhận role <@&${config.guestRoleId}>, không cần duyệt). Bấm 📌 để bảng cổng vào hiện nút.` : '🤝 Vào làm khách: **TẮT** (chọn role khách bên dưới để bật)',
    branchRoles.length
      ? `🌿 Bang nhánh: **BẬT** (form xin vào có thêm lựa chọn Bang chiến / Bang nhánh; người vào bang nhánh nhận ${branchText})`
      : '🌿 Bang nhánh: **TẮT** (chọn role bang nhánh bên dưới để form xin vào có thêm lựa chọn Bang chiến / Bang nhánh)',
    config.gateAutoApprove !== false ? '🤖 Tự duyệt: **BẬT** (tên có trong danh sách game vào ngay)' : '✋ Tự duyệt: **TẮT** (mọi yêu cầu chờ quản lý duyệt)',
    isOn(config, 'gate') ? '🟢 Cổng đang **BẬT**' : '⚪ Cổng đang **TẮT** (bảng vẫn dùng được khi đã đăng, nhưng nút báo cổng đang tắt; bật lại ở 🧩 Tính năng)',
    config.gateChannelId ? channelLine('Kênh cổng vào', config.gateChannelId, ctx.guild) : '⚠️ Kênh cổng vào: _chưa chọn_',
    adminId ? `✅ Kênh nhận yêu cầu: <#${adminId}>${config.gateAdminChannelId ? '' : ' (= kênh admin)'}` : '⚠️ Kênh nhận yêu cầu: _chưa chọn_ (và chưa có kênh admin)',
    `✏️ Lời chào: thành viên ${config.gateWelcomeMember ? 'tuỳ chỉnh' : 'mặc định'}${config.gateGuildName ? `, tên bang "${truncate(config.gateGuildName, 40)}"` : ''}`,
    config.gatePanelMessageId ? '✅ Bảng đã đăng. Bấm nút bên dưới để làm mới (hoặc đăng lại nếu bị xoá).' : 'Chưa đăng bảng.',
    '',
    '**Kiểm tra**',
    ...(ctx.health || []).map((h) => (/^(-#|ℹ️)/.test(h.text) ? h.text : `${h.ok ? '✅' : '⚠️'} ${h.text}`)),
  ];
  if (note) lines.push('', note);
  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(gateChan),
      new ActionRowBuilder().addComponents(admin),
      new ActionRowBuilder().addComponents(stranger),
      new ActionRowBuilder().addComponents(guest),
      new ActionRowBuilder().addComponents(
        button('setup:gateauto', config.gateAutoApprove !== false ? '✋ Tắt tự duyệt' : '🤖 Bật tự duyệt'),
        button('setup:gatetoggle', isOn(config, 'gate') ? '⏸ Tắt cổng' : '▶ Bật cổng', isOn(config, 'gate') ? ButtonStyle.Danger : ButtonStyle.Success),
        button('setup:gatepost', '📌 Đăng / làm mới bảng cổng vào', ButtonStyle.Success, !config.gateChannelId),
        button('setup:gatepage', '🌿 Bang nhánh'),
        button('setup:main', '↩ Quay lại')
      ),
    ],
  };
}

// The second 🚪 page (ctx.view === 'gate2'): the branch role, the branch war channel and ✏️ Lời chào — the gate page's five rows are full.
function buildGatePage2View(config, note, ctx = {}) {
  const branchRoles = warService.branchRoleIdsOf(config);
  const branch = new RoleSelectMenuBuilder().setCustomId('setup:gatebranchrole').setPlaceholder('Role bang nhánh (nhiều role được; để trống = form chỉ có bang chiến)').setMinValues(0).setMaxValues(10);
  if (branchRoles.length) branch.setDefaultRoles(branchRoles.slice(0, 10));
  const branchChan = new ChannelSelectMenuBuilder()
    .setCustomId('setup:branchwarChan')
    .setPlaceholder('Kênh báo danh war bang nhánh (để trống = kênh thông báo)')
    .setChannelTypes(ChannelType.GuildText)
    .setMinValues(0)
    .setMaxValues(1);
  if (config.branchWarChannelId) branchChan.setDefaultChannels(config.branchWarChannelId);
  const branchText = branchRoles.map((id) => `<@&${id}>`).join(' ');
  const lines = [
    '**🚪 Cổng vào · Bang nhánh**',
    'Người xin chọn **Bang chiến** hoặc **Bang nhánh**; quản lý vẫn đổi được khi duyệt.',
    branchRoles.length
      ? `🌿 Bang nhánh: **BẬT** — người vào bang nhánh nhận ${branchText}.`
      : '🌿 Bang nhánh: **TẮT** — chọn role bên dưới để form xin vào có thêm lựa chọn Bang nhánh.',
    config.branchWarChannelId ? channelLine('Kênh báo danh bang nhánh', config.branchWarChannelId, ctx.guild) : '🌿 Kênh báo danh bang nhánh: _dùng kênh thông báo_ (bấm menu để tách kênh riêng)',
    branchRoles.length && !config.branchWarChannelId ? '⚠️ Chưa tách kênh báo danh bang nhánh: war bang nhánh sẽ đăng chung kênh thông báo.' : null,
    `✏️ Lời chào: thành viên ${config.gateWelcomeMember ? 'tuỳ chỉnh' : 'mặc định'}${config.gateGuildName ? `, tên bang "${truncate(config.gateGuildName, 40)}"` : ''}`,
  ].filter(Boolean);
  if (note) lines.push('', note);
  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(branch),
      new ActionRowBuilder().addComponents(branchChan),
      new ActionRowBuilder().addComponents(button('setup:gatewelcome', '✏️ Lời chào'), button('setup:gateview', '↩ Cổng vào'), button('setup:main', '↩ Quay lại')),
    ],
  };
}

// The 🧩 Tính năng screen (ctx.view === 'feat'): one multi-select with the eight toggles, the switched-on ones preselected.
function buildFeaturesSetupView(config, note) {
  const select = new StringSelectMenuBuilder()
    .setCustomId('setup:features')
    .setPlaceholder('Chọn các tính năng muốn bật')
    .setMinValues(0)
    .setMaxValues(FEATURES.length)
    .addOptions(FEATURES.map((f) => ({ label: f.label, value: f.key, description: truncate(f.desc, 100), emoji: { name: f.emoji }, default: isOn(config, f.key) })));
  const lines = [
    '**🧩 Tính năng**',
    'Bật những gì bang bạn dùng, tắt phần còn lại: nút, nhắc và thông báo của tính năng tắt sẽ ẩn / ngừng (dữ liệu cũ vẫn còn).',
    'Luôn bật: đăng ký bang chiến, 🎯 Vai trò, phái, 📋 danh sách, 👥 chưa đăng ký + nhắc, 📢 công bố, 🎮 liên kết tên + thành viên game, 📊 Báo cáo, 👥 quân số.',
    `Đang bật: ${enabledLine(config)}`,
  ];
  if (note) lines.push('', note);
  const back = new ActionRowBuilder();
  if (isOn(config, 'tickets')) back.addComponents(button('setup:tkview', '🎁 Cấu hình ticket', ButtonStyle.Secondary));
  back.addComponents(button('setup:main', '↩ Quay lại'));
  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [new ActionRowBuilder().addComponents(select), back],
  };
}

// The 🎁 Cấu hình ticket screen (ctx.view === 'ticket'): the channel holding the public panel and every private ticket
// thread, the staff-only TICKET HỖ TRỢ forum holding one record post per ticket, and the staff roles (admin roles too).
function buildTicketSetupView(config, note, ctx = {}) {
  const panelChan = new ChannelSelectMenuBuilder()
    .setCustomId('setup:tkchan')
    .setPlaceholder('Kênh đặt bảng ticket (chứa thread trao đổi; để trống = kênh thông báo)')
    .setChannelTypes(ChannelType.GuildText)
    .setMinValues(0)
    .setMaxValues(1);
  if (config.ticketChannelId) panelChan.setDefaultChannels(config.ticketChannelId);
  const staffSelect = new RoleSelectMenuBuilder()
    .setCustomId('setup:tkroles')
    .setPlaceholder('Role nhân viên xử lý ticket (role quản lý luôn được)')
    .setMinValues(0)
    .setMaxValues(10);
  const staffIds = config.ticketStaffRoleIds || [];
  if (staffIds.length) staffSelect.setDefaultRoles(staffIds.slice(0, 10));
  const panelLine = config.ticketChannelId
    ? channelLine('Kênh đặt bảng ticket', config.ticketChannelId, ctx.guild)
    : config.announceChannelId
      ? `⚪ Kênh đặt bảng ticket: _dùng kênh thông báo_ (<#${config.announceChannelId}>)`
      : '⚠️ Kênh đặt bảng ticket: _chưa chọn_ (chọn kênh ở màn chính)';
  const forumLine = config.ticketForumChannelId
    ? channelLine('Kênh TICKET HỖ TRỢ (forum)', config.ticketForumChannelId, ctx.guild)
    : '⚠️ Kênh TICKET HỖ TRỢ: _chưa có_ — bấm 📰 Kênh TICKET HỖ TRỢ để bot tạo (tag Nhận Thưởng, Tặng Quà)';
  const archiveLine = config.ticketArchiveForumChannelId
    ? channelLine('Kênh lưu trữ ticket (forum)', config.ticketArchiveForumChannelId, ctx.guild)
    : '⚪ Kênh lưu trữ ticket: _chưa có_ — ticket đóng vẫn lưu trữ tại chỗ; bấm 🗂 Kênh lưu trữ ticket để tạo kênh forum LƯU TRỮ TICKET.';
  const noticeLine = config.ticketNoticeChannelId
    ? channelLine('Kênh thông báo ticket', config.ticketNoticeChannelId, ctx.guild)
    : config.announceChannelId
      ? `⚪ Kênh thông báo ticket: _dùng kênh thông báo chung_ (<#${config.announceChannelId}>)`
      : '⚠️ Kênh thông báo ticket: _chưa chọn_ (chọn kênh riêng hoặc chọn kênh thông báo ở màn chính)';
  const staffName = config.ticketStaffName
    ? `**${config.ticketStaffName}** (dùng cho mọi loại ticket)`
    : `_mặc định_ (Nhận thưởng: "${KINDS.reward.staffLabel}", Hỗ trợ: "${KINDS.support.staffLabel}", Tài trợ: "${KINDS.sponsor.staffLabel}")`;
  const thanksLine = config.ticketThanksChannelId
    ? channelLine('Kênh cảm ơn tặng quà', config.ticketThanksChannelId, ctx.guild)
    : '⚪ Kênh cảm ơn tặng quà: _chưa chọn_';
  const lines = [
    '**🎁 Ticket nhận thưởng**',
    'Bấm nút ở bảng công khai → bot tạo thread riêng tư (người tạo + nhân viên/quản lý + bot) và 1 bài post trong kênh forum TICKET HỖ TRỢ (chỉ nhân viên/quản lý xem).',
    'Người tạo gửi ID game + tên nhân vật (ING) + yêu cầu trong thread; nhân viên trả lời ẩn danh rồi đóng.',
    'Bài post TICKET HỖ TRỢ: tiêu đề "số thứ tự - tên chủ ticket" (vd `0008 - Huy Pham`), tag Nhận Thưởng (nhận thưởng), Tặng Quà (tài trợ).',
    'Đóng ticket: gỡ người tạo khỏi thread, đổi tên `archive-…`; có kênh lưu trữ thì copy hội thoại thành 1 bài post rồi xoá thread, không thì khoá + lưu trữ tại chỗ. Bài post TICKET HỖ TRỢ cập nhật trạng thái. Kênh thông báo báo tin đóng ticket cho quản lý.',
    panelLine,
    forumLine,
    archiveLine,
    noticeLine,
    thanksLine,
    `✅ Role nhân viên ticket: ${staffIds.length ? staffIds.map((id) => `<@&${id}>`).join(' ') : '_chưa chọn_'}`,
    `✅ Role quản lý: ${config.adminRoleIds.length ? config.adminRoleIds.map((id) => `<@&${id}>`).join(' ') : '_người có quyền Quản lý máy chủ_'}`,
    `✏️ Tên nhân viên ẩn danh: ${staffName}`,
    '-# 📌 tự cấp quyền Xem kênh, Gửi tin nhắn trong thread, Quản lý thread cho role nhân viên / quản lý ở kênh bảng ticket (cần Quản lý role). 📰 / 🗂 kênh forum TICKET HỖ TRỢ + LƯU TRỮ TICKET (cần Quản lý kênh).',
  ];
  if (ctx.health && ctx.health.length) {
    lines.push('', '**Kiểm tra**', ...ctx.health.map((h) => (/^(-#|ℹ️)/.test(h.text) ? h.text : `${h.ok ? '✅' : '⚠️'} ${h.text}`)));
  }
  if (note) lines.push('', note);
  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(panelChan),
      new ActionRowBuilder().addComponents(staffSelect),
      new ActionRowBuilder().addComponents(
        button('setup:tkpost', '📌 Đăng / làm mới bảng ticket', ButtonStyle.Success),
        button('setup:tkforum', '📰 Kênh TICKET HỖ TRỢ', ButtonStyle.Secondary),
        button('setup:tknotice', '📢 Kênh thông báo ticket', ButtonStyle.Secondary),
        button('setup:tkname', '✏️ Tên nhân viên ẩn danh', ButtonStyle.Secondary)
      ),
      new ActionRowBuilder().addComponents(
        button('setup:tkarchive', '🗂 Kênh lưu trữ ticket', ButtonStyle.Secondary),
        button('setup:tkthanks', '💝 Kênh cảm ơn', ButtonStyle.Secondary),
        button('setup:tkback', '↩ Tính năng', ButtonStyle.Secondary)
      ),
    ],
  };
}

// The 📢 ticket notice screen (ctx.view === 'ticketNotice'): the ticket setup page's five rows are full, so the notice
// channel select lives here and falls back to the guild's announce channel when left empty.
function buildTicketNoticeView(config, note, ctx = {}) {
  const noticeChan = new ChannelSelectMenuBuilder()
    .setCustomId('setup:tknoticechan')
    .setPlaceholder('Kênh nhận thông báo đóng ticket cho quản lý (để trống = kênh thông báo chung)')
    .setChannelTypes(ChannelType.GuildText)
    .setMinValues(0)
    .setMaxValues(1);
  if (config.ticketNoticeChannelId) noticeChan.setDefaultChannels(config.ticketNoticeChannelId);
  const noticeLine = config.ticketNoticeChannelId
    ? channelLine('Kênh thông báo ticket', config.ticketNoticeChannelId, ctx.guild)
    : config.announceChannelId
      ? `⚪ Kênh thông báo ticket: _dùng kênh thông báo chung_ (<#${config.announceChannelId}>)`
      : '⚠️ Kênh thông báo ticket: _chưa chọn_ (chọn kênh riêng hoặc chọn kênh thông báo ở màn chính)';
  const lines = [
    '**📢 Kênh thông báo ticket**',
    'Khi nhân viên đóng ticket, bot tag role quản lý và gửi thông báo vào kênh này: ticket nào vừa đóng, chủ ticket, người đóng, số tiền tài trợ và bài post TICKET HỖ TRỢ. Người tạo ticket không bị tag.',
    'Để trống để dùng kênh thông báo chung của bot.',
    noticeLine,
  ];
  if (note) lines.push('', note);
  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(noticeChan),
      new ActionRowBuilder().addComponents(button('setup:tknoticeback', '↩ Cấu hình ticket', ButtonStyle.Secondary)),
    ],
  };
}

// The 💝 ticket thanks screen (ctx.view === 'ticketThanks'): when a sponsor ticket closes with an amount, the bot posts
// a public thank-you pinging the donor here. No fallback channel: left empty, no thank-you is posted.
function buildTicketThanksView(config, note, ctx = {}) {
  const thanksChan = new ChannelSelectMenuBuilder()
    .setCustomId('setup:tkthankschan')
    .setPlaceholder('Kênh đăng lời cảm ơn người tặng quà (để trống = không đăng)')
    .setChannelTypes(ChannelType.GuildText)
    .setMinValues(0)
    .setMaxValues(1);
  if (config.ticketThanksChannelId) thanksChan.setDefaultChannels(config.ticketThanksChannelId);
  const thanksLine = config.ticketThanksChannelId
    ? channelLine('Kênh cảm ơn tặng quà', config.ticketThanksChannelId, ctx.guild)
    : '⚪ Kênh cảm ơn tặng quà: _chưa chọn_ — chưa đăng lời cảm ơn.';
  const lines = [
    '**💝 Kênh cảm ơn tặng quà**',
    'Khi nhân viên đóng ticket Tặng Quà và nhập số tiền tài trợ, bot đăng lời cảm ơn vào kênh này: tag người tặng quà (chủ ticket) kèm số tiền đã tài trợ. Ticket Nhận thưởng / Hỗ trợ không đăng.',
    'Để trống để không đăng lời cảm ơn.',
    thanksLine,
  ];
  if (note) lines.push('', note);
  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(thanksChan),
      new ActionRowBuilder().addComponents(button('setup:tkthanksback', '↩ Cấu hình ticket', ButtonStyle.Secondary)),
    ],
  };
}

// The ⚙️ Nâng cao screen (ctx.view === 'adv'): who may register (roles per kind), the scrim channel, then the separate-channel
// sub-views, only those of the enabled features (🎮 is always there).
function buildAdvancedSetupView(config, note, ctx = {}) {
  const roleSelect = (customId, placeholder, ids) => {
    const menu = new RoleSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).setMinValues(0).setMaxValues(10);
    if (ids && ids.length) menu.setDefaultRoles(ids.slice(0, 10));
    return menu;
  };
  const warRoleIds = config.warRoleIds || [];
  const scrimRoleIds = config.scrimRoleIds || [];
  const warRoles = roleSelect('setup:warroles', 'Role được tham gia bang chiến (để trống = mọi người)', warRoleIds);
  const scrimRoles = roleSelect('setup:scrimroles', 'Role được tham gia scrim (để trống = mọi người)', scrimRoleIds);
  const scrimChan = new ChannelSelectMenuBuilder()
    .setCustomId('setup:scrimchan')
    .setPlaceholder('Kênh báo danh scrim (để trống = kênh thông báo)')
    .setChannelTypes(ChannelType.GuildText)
    .setMinValues(0)
    .setMaxValues(1);
  if (config.scrimChannelId) scrimChan.setDefaultChannels(config.scrimChannelId);
  const row = new ActionRowBuilder().addComponents(button('setup:gnview', '🎮 Bảng liên kết tên'));
  if (isOn(config, 'mailbox')) row.addComponents(button('setup:mbview', '📮 Hòm thư'));
  if (isOn(config, 'events')) row.addComponents(button('setup:evview', '🎉 Sự kiện'));
  if (isOn(config, 'gate')) row.addComponents(button('setup:gateview', '🚪 Cổng vào'));
  if (isOn(config, 'voiceHang')) row.addComponents(button('setup:voiceview', '🎧 Treo voice'));
  const roleLine = (label, ids) => (ids.length ? `✅ ${label}: ${ids.map((id) => `<@&${id}>`).join(' ')}` : `⚪ ${label}: _mọi người_`);
  const lines = [
    '**⚙️ Nâng cao**',
    roleLine('Role tham gia bang chiến', warRoleIds),
    roleLine('Role tham gia scrim', scrimRoleIds),
    'Chỉ người có role ở trên mới đăng ký được; nhắc nhở, danh sách chưa đăng ký và ping mở đăng ký cũng chỉ tính những người đó.',
    config.scrimChannelId ? channelLine('Kênh báo danh scrim', config.scrimChannelId, ctx.guild) : '🟣 Kênh báo danh scrim: _dùng kênh thông báo_ (bấm menu để tách ra)',
    'Chỉ cần khi muốn kênh riêng cho từng bảng. 📌 Đăng tất cả đã dùng kênh mặc định (kênh thông báo / kênh admin).',
    'Muốn thêm 📮 / 🎉 / 🚪 / 🎧 ở đây: bật ở 🧩 Tính năng trước.',
  ];
  if (note) lines.push('', note);
  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(warRoles),
      new ActionRowBuilder().addComponents(scrimRoles),
      new ActionRowBuilder().addComponents(scrimChan),
      row,
      new ActionRowBuilder().addComponents(button('setup:main', '↩ Quay lại')),
    ],
  };
}

// The 🎧 Treo voice screen (ctx.view === 'voice'): the voice channel the bot sits in. ctx.voiceStatus = where the bot is now.
function buildVoiceSetupView(config, note, ctx = {}) {
  const chan = new ChannelSelectMenuBuilder()
    .setCustomId('setup:voicechan')
    .setPlaceholder('Kênh voice bot ngồi treo')
    .setChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice);
  if (config.hangChannelId) chan.setDefaultChannels(config.hangChannelId);
  const lines = [
    '**🎧 Treo voice**',
    'Bot vào ngồi sẵn trong kênh voice đã chọn (tắt mic, tắt loa) và tự vào lại khi bị kéo ra hay mất kết nối. Bot cần quyền Xem kênh + Kết nối ở kênh đó.',
    config.hangChannelId ? channelLine('Kênh', config.hangChannelId, ctx.guild) : '⚠️ Kênh: _chưa chọn_',
  ];
  if (ctx.voiceStatus) lines.push(ctx.voiceStatus);
  if (note) lines.push('', note);
  return {
    content: lines.join('\n'),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(chan),
      new ActionRowBuilder().addComponents(button('setup:voiceclear', '⏏ Rời kênh', ButtonStyle.Danger, !config.hangChannelId), button('setup:main', '↩ Quay lại')),
    ],
  };
}

function buildSetupView(config, note, ctx = {}) {
  if (ctx.view === 'feat') return buildFeaturesSetupView(config, note);
  if (ctx.view === 'ticket') return buildTicketSetupView(config, note, ctx);
  if (ctx.view === 'ticketNotice') return buildTicketNoticeView(config, note, ctx);
  if (ctx.view === 'ticketThanks') return buildTicketThanksView(config, note, ctx);
  if (ctx.view === 'adv') return buildAdvancedSetupView(config, note, ctx);
  if (ctx.view === 'gate') return buildGateSetupView(config, note, ctx);
  if (ctx.view === 'gate2') return buildGatePage2View(config, note, ctx);
  if (ctx.view === 'gn') return buildGnSetupView(config, note, ctx);
  if (ctx.view === 'mb') return buildMailSetupView(config, note, ctx);
  if (ctx.view === 'ev') return buildEventSetupView(config, note, ctx);
  if (ctx.view === 'voice') return buildVoiceSetupView(config, note, ctx);
  const announce = new ChannelSelectMenuBuilder()
    .setCustomId('setup:announce')
    .setPlaceholder('Kênh thông báo bang chiến')
    .setChannelTypes(ChannelType.GuildText);
  if (config.announceChannelId) announce.setDefaultChannels(config.announceChannelId);

  const admin = new ChannelSelectMenuBuilder()
    .setCustomId('setup:admin')
    .setPlaceholder('Kênh admin (đặt bảng điều khiển)')
    .setChannelTypes(ChannelType.GuildText);
  if (config.adminChannelId) admin.setDefaultChannels(config.adminChannelId);

  const roles = new RoleSelectMenuBuilder()
    .setCustomId('setup:roles')
    .setPlaceholder('Role quản lý (được dùng bảng điều khiển)')
    .setMinValues(0)
    .setMaxValues(10);
  if (config.adminRoleIds.length) roles.setDefaultRoles(config.adminRoleIds.slice(0, 10));

  const member = new RoleSelectMenuBuilder()
    .setCustomId('setup:member')
    .setPlaceholder('Bang chiến: các role được tính là thành viên (nhiều role được; trống = mọi người)')
    .setMinValues(0)
    .setMaxValues(10);
  const warRoles = warService.warRoleIdsOf(config);
  const branchRoles = warService.branchRoleIdsOf(config);
  const scrimRoles = warService.scrimRoleIdsOf(config);
  if (warRoles.length) member.setDefaultRoles(warRoles.slice(0, 10));

  const botRoles = (ctx.botRoleIds || []).filter((id) => config.adminRoleIds.includes(id));
  const memberCount = Number.isInteger(ctx.memberCount) ? ` (${ctx.memberCount} người)` : '';
  const hasRoleLists = Boolean((config.warRoleIds && config.warRoleIds.length) || (config.branchRoleIds && config.branchRoleIds.length) || (config.scrimRoleIds && config.scrimRoleIds.length));
  const roleSummary = (label, ids) => `${ids.length ? '✅' : '⚪'} ${label}: ${ids.length ? ids.map((id) => `<@&${id}>`).join(' ') : '_chưa chọn_'}`;
  const memberLines = hasRoleLists
    ? [
        '👥 **Thành viên** — giữ bất kỳ role nào trong các danh sách dưới đây là thành viên (nhiều role vẫn tính một lần):',
        roleSummary('⚔️ Bang chiến', warRoles),
        roleSummary('🌿 Bang nhánh', branchRoles),
        roleSummary('🟣 Scrim', scrimRoles),
        ...(ctx.memberCount === 0 ? ['⚠️ Role thành viên chưa có ai'] : Number.isInteger(ctx.memberCount) ? [`👥 Đang theo dõi: ${ctx.memberCount} người`] : []),
      ]
    : [
        config.memberRoleId
          ? ctx.memberCount === 0
            ? `⚠️ Role thành viên chưa có ai: <@&${config.memberRoleId}> (0 người)`
            : `✅ Role thành viên: <@&${config.memberRoleId}>${memberCount}`
          : '⚠️ Role thành viên: _chưa chọn_ (không đếm / nhắc được người chưa đăng ký)',
      ];
  const lines = [
    '**Cài đặt bot bang hội**',
    channelLine('Kênh thông báo', config.announceChannelId, ctx.guild),
    channelLine('Kênh admin', config.adminChannelId, ctx.guild),
    `✅ Role quản lý: ${config.adminRoleIds.length ? config.adminRoleIds.map((id) => `<@&${id}>`).join(' ') : '_chỉ người có quyền Quản lý máy chủ_'}`,
    ...(botRoles.length ? [`⚠️ Role quản lý là role của bot: ${botRoles.map((id) => `<@&${id}>`).join(' ')}. Hãy chọn role gán cho người.`] : []),
    ...memberLines,
    'Chọn đủ 3 danh sách role (Bang chiến / Bang nhánh / Scrim) ở bảng điều khiển → 🎭 Role thành viên.',
  ];
  lines.push(`Tính năng đang bật: ${enabledLine(config)}`);
  if (ctx.moveEvent) lines.push('', `📌 Bài **${ctx.moveEvent.title}** đang ở <#${ctx.moveEvent.channelId}>, khác kênh thông báo hiện tại.`);
  if (note) lines.push('', note);

  // A plain message holds 5 rows: 4 selects + this row of at most 4 buttons (the "Chuyển bài" one only while an event message sits in another channel).
  const lastRow = new ActionRowBuilder().addComponents(button('setup:postall', '📌 Đăng tất cả', ButtonStyle.Success), button('setup:featview', '🧩 Tính năng'), button('setup:advview', '⚙️ Nâng cao'));
  if (ctx.moveEvent) lastRow.addComponents(button(`adm:move:${ctx.moveEvent._id}`, '📌 Chuyển bài sang kênh mới', ButtonStyle.Primary));

  return {
    content: truncate(lines.join('\n'), 2000),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder().addComponents(announce),
      new ActionRowBuilder().addComponents(admin),
      new ActionRowBuilder().addComponents(roles),
      new ActionRowBuilder().addComponents(member),
      lastRow,
    ],
  };
}

module.exports = { buildPanel, buildRolesView, buildSetupView, missingPermissions };
