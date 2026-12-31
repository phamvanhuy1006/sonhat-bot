const db = require('../db');
const defaults = require('../../config/defaults');
const { parseDayTime, formatDayTime } = require('../utils/time');
const { computeCycle, computeScrimCycle } = require('./warService');
const { splitClassToken, plainClass } = require('./lineupStyle');
const { classId } = require('./registrationService');
const features = require('./features');

const MAX_CLASSES = 25; // one string select holds 25 options
const MAX_CLASS_LENGTH = 40; // class name ends up inside customIds (100 chars max)
const MAX_GROUPS = 4;
const OPEN_PING_TOKEN = ' +tag'; // after the auto-open time: "T2 12:00 +tag" = tag the member role when the war message is posted
const OPEN_PING_RE = /\s*\+\s*tag\s*$/i;

// ---------- pure ----------

// Current config -> prefill strings for the settings modal. Classes show as "<plain name> :emoji:" (modal inputs cannot
// render custom emojis): the stored override, else the server emoji auto-matching picks (`styles` = Map from
// resolveClassStyles), else just the name.
function formatSettings(config, styles) {
  const s = config.schedule;
  return {
    classes: config.classes
      .map((c) => {
        const o = (config.classEmojis || []).find((x) => classId(x.className) === classId(c));
        const style = styles && styles.get(c);
        const token = (o && o.emoji) || (style && style.emoji && style.emoji.name);
        return token ? `${plainClass(c)} :${token}:` : plainClass(c);
      })
      .join('\n'),
    groupCount: String(config.groupCount ?? defaults.groupCount),
    war: formatDayTime(s.warDay, s.warTime),
    open: s.enabled ? `${formatDayTime(s.openDay, s.openTime)}${s.openPing ? OPEN_PING_TOKEN : ''}` : '',
    timing: `${s.lockBeforeHours}/${s.remindBeforeHours}`,
    scrim: s.scrim && s.scrim.enabled ? `${formatDayTime(s.scrim.warDay, s.scrim.warTime)} / ${formatDayTime(s.scrim.openDay, s.scrim.openTime)} / ${formatDayTime(s.scrim.lockDay, s.scrim.lockTime)} / ${s.scrim.remindBeforeHours}` : '',
  };
}

// "T5 20:30 / T2 00:00 / T5 12:00 / 1" -> { enabled: true, warDay, warTime, ... }
// '' -> undefined (the field was left alone: keep what is stored). 'off' -> 'off' (turn the scrim off).
function parseScrim(text) {
  const raw = String(text || '').trim();
  if (!raw) return { value: undefined };
  if (/^(off|tắt|tat)$/i.test(raw)) return { value: 'off' };
  const parts = raw.split('/').map((s) => s.trim());
  if (parts.length < 3 || parts.length > 4) return { error: 'Scrim không hợp lệ. Ví dụ: T5 20:30 / T2 00:00 / T5 12:00 / 1' };
  const war = parseDayTime(parts[0]);
  const open = parseDayTime(parts[1]);
  const lock = parseDayTime(parts[2]);
  if (!war) return { error: 'Giờ scrim không hợp lệ. Ví dụ: T5 20:30' };
  if (!open) return { error: 'Giờ mở vote không hợp lệ. Ví dụ: T2 00:00' };
  if (!lock) return { error: 'Giờ đóng vote không hợp lệ. Ví dụ: T5 12:00' };
  const remindText = (parts[3] || '1').replace(',', '.');
  const remindBeforeHours = Number(remindText);
  if (!Number.isFinite(remindBeforeHours) || remindBeforeHours < 0 || remindBeforeHours > 168) {
    return { error: 'Số giờ nhắc trước khi đóng phải từ 0 đến 168 (0 = không nhắc).' };
  }
  const scrim = {
    enabled: true,
    warDay: war.day,
    warTime: war.time,
    warDurationMinutes: defaults.schedule.scrim.warDurationMinutes,
    openDay: open.day,
    openTime: open.time,
    lockDay: lock.day,
    lockTime: lock.time,
    remindBeforeHours,
  };
  // The lock must fall in the week of the match and before it. computeScrimCycle's previousWeekly can only walk back, so a
  // later time on the same weekday silently lands a whole week early: check the weekday order too, not just the dates.
  const HOUR_MS = 60 * 60 * 1000;
  const cycle = computeScrimCycle(scrim, new Date());
  const sameWeek = (a, b) => b - a <= 7 * 24 * HOUR_MS;
  if (!(sameWeek(cycle.openAt, cycle.deadline) && sameWeek(cycle.deadline, cycle.warStart) && cycle.openAt < cycle.deadline && cycle.deadline < cycle.warStart)) {
    return { error: 'Mốc mở / đóng vote phải nằm trong tuần của trận và theo thứ tự mở → đóng → trận.' };
  }
  return { value: scrim };
}

// Raw modal strings -> { value } or { error }.
// value.schedule is partial: openDay/openTime are omitted when auto-open is turned off.
// `autoEmoji(classList)` -> Map<className, name|null> of the server emoji auto-matching picks: a :token: equal to it is NOT
// stored as an override (auto-matching stays the default) - unless it equals the override already stored for that class
// (`prevEmojis` = config.classEmojis): a deliberate choice is preserved. Anything else is an explicit override.
function parseSettings({ classes, groupCount, war, open, timing, scrim }, { autoEmoji, prevEmojis = [] } = {}) {
  // The modal holds 5 components at most, so the scrim rides in the "timing" field after a "|" ("2/3 | T5 20:30 / ...").
  // A separate `scrim` key is still read (older callers, tests).
  const [timingPart, scrimPart] = String(timing ?? '').split('|');
  if (scrim === undefined) scrim = scrimPart;
  // "🩸 Huyết Hà :HH_icon:" -> class "🩸 Huyết Hà" (the identity stored in registrations) + emoji override "HH_icon".
  const parsed = String(classes || '')
    .split(/\r?\n/)
    .map(splitClassToken)
    .filter((c) => c.name);
  const classList = [];
  const seen = new Map(); // classId -> first label
  for (const c of parsed) {
    const id = classId(c.name);
    if (!id) return { error: `Tên môn phái không hợp lệ (chỉ có biểu tượng): ${c.name}` };
    if (seen.has(id)) return { error: `Môn phái bị trùng: "${seen.get(id)}" và "${c.name}" là một.` };
    seen.set(id, c.name);
    classList.push(c.name);
  }
  const auto = autoEmoji && classList.length <= MAX_CLASSES ? autoEmoji(classList) : new Map();
  const stored = (name) => {
    const o = (prevEmojis || []).find((x) => classId(x.className) === classId(name));
    return o && o.emoji ? o.emoji.toLowerCase() : null;
  };
  const classEmojis = [];
  for (const c of parsed) {
    if (!c.emoji || classEmojis.some((x) => x.className === c.name)) continue;
    const picked = auto.get(c.name);
    const token = c.emoji.toLowerCase();
    if (picked && picked.toLowerCase() === token && stored(c.name) !== token) continue;
    classEmojis.push({ className: c.name, emoji: c.emoji });
  }
  if (classList.length === 0) return { error: 'Cần ít nhất 1 môn phái.' };
  if (classList.length > MAX_CLASSES) return { error: `Tối đa ${MAX_CLASSES} môn phái.` };
  const tooLong = classList.find((c) => c.length > MAX_CLASS_LENGTH);
  if (tooLong) return { error: `Tên môn phái quá dài (tối đa ${MAX_CLASS_LENGTH} ký tự): ${tooLong}` };

  const countText = String(groupCount).trim();
  const count = /^\d+$/.test(countText) ? Number(countText) : NaN;
  if (!Number.isInteger(count) || count < 1 || count > MAX_GROUPS) {
    return { error: `Số nhóm phải là số nguyên từ 1 đến ${MAX_GROUPS}.` };
  }

  const warDt = parseDayTime(war);
  if (!warDt) return { error: 'Lịch đánh không hợp lệ. Ví dụ: T7 20:00' };

  const m = /^\s*(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)\s*$/.exec(String(timingPart || ''));
  if (!m) return { error: 'Hạn chốt/nhắc không hợp lệ. Ví dụ: 2/3' };
  const lockBeforeHours = Number(m[1].replace(',', '.'));
  const remindBeforeHours = Number(m[2].replace(',', '.'));
  if (lockBeforeHours > 168 || remindBeforeHours > 168) return { error: 'Số giờ tối đa là 168.' };

  const schedule = { warDay: warDt.day, warTime: warDt.time, lockBeforeHours, remindBeforeHours, enabled: false, openPing: false };

  const openText = String(open || '');
  if (openText.replace(OPEN_PING_RE, '').trim()) {
    const openDt = parseDayTime(openText.replace(OPEN_PING_RE, ''));
    if (!openDt) return { error: 'Giờ mở đăng ký không hợp lệ. Ví dụ: T2 12:00 (thêm +tag để bot tag role thành viên; để trống = tắt tự động)' };
    Object.assign(schedule, { enabled: true, openDay: openDt.day, openTime: openDt.time, openPing: OPEN_PING_RE.test(openText) });
    const cycle = computeCycle(schedule, new Date());
    if (cycle.openAt >= cycle.deadline) return { error: 'Giờ mở đăng ký phải trước hạn chốt.' };
  }

  // The scrim is only written when the field says something: an untouched field leaves the stored schedule exactly as it was
  // (a guild that never used the scrim keeps its old config, and the round-trip tests stay untouched). 'off' turns it off.
  const scrimParsed = parseScrim(scrim);
  if (scrimParsed.error) return { error: scrimParsed.error };
  const next = { ...schedule };
  if (scrimParsed.value === 'off') next.scrim = null;
  else if (scrimParsed.value) next.scrim = scrimParsed.value;

  return { value: { classes: classList, classEmojis, groupCount: count, schedule: next } };
}

// ---------- db ----------

// guilds row -> the config object the bot reads (settings + guildId + timestamps). Dates kept in the JSON come back as Date.
const DATE_KEYS = ['departNoticeImportedAt', 'departNoticeAt', 'offNoticeImportedAt'];
function rowToConfig(row) {
  if (!row) return null;
  const config = { ...row.settings, guildId: row.id, createdAt: row.created_at, updatedAt: row.updated_at };
  for (const k of DATE_KEYS) if (config[k]) config[k] = new Date(config[k]);
  return config;
}

// What a new guilds row stores: every field with its default (the old document defaults), features at the new-guild values.
function newSettings(guildId) {
  const { guildId: _g, ...base } = defaultConfig(guildId);
  return {
    ...base,
    departNoticeRosterId: null,
    departNoticeImportedAt: null,
    departNoticeIds: [],
    departNoticeMore: 0,
    departNoticeAt: null,
    offNoticeRosterId: null,
    offNoticeImportedAt: null,
    features: { ...features.NEW_GUILD_DEFAULTS },
  };
}

// The field rules the old schema enforced on every write. -> error message or null.
const EMOJI_TOKEN = /^([A-Za-z0-9_]{2,32}|none)$/;
const intIn = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const ROLE_LIST_MAX = 10; // one role select holds 10 options
function invalidPatch(patch) {
  const has = (k) => Object.prototype.hasOwnProperty.call(patch, k);
  for (const k of ['warRoleIds', 'branchRoleIds', 'scrimRoleIds', 'ticketStaffRoleIds']) {
    if (has(k) && (!Array.isArray(patch[k]) || patch[k].length > ROLE_LIST_MAX || patch[k].some((id) => typeof id !== 'string' || !id))) return k;
  }
  if (has('groupCount') && !intIn(patch.groupCount, 1, MAX_GROUPS)) return 'groupCount';
  if (has('rosterTarget') && !intIn(patch.rosterTarget, 1, defaults.officialCap)) return 'rosterTarget';
  if (has('offWarnDays') && !intIn(patch.offWarnDays, 0, 60)) return 'offWarnDays';
  if (has('classEmojis') && !(patch.classEmojis || []).every((x) => String(x.className || '').length <= 40 && (x.emoji == null || EMOJI_TOKEN.test(x.emoji)))) return 'classEmojis';
  const maxLen = { gateGuildName: 60, gateWelcomeMember: 4000, gateWelcomeGuest: 2000, ticketStaffName: 40 };
  for (const [k, n] of Object.entries(maxLen)) if (has(k) && patch[k] != null && String(patch[k]).length > n) return k;
  if (has('schedule') && patch.schedule) {
    const sc = patch.schedule;
    const day = (v) => v === undefined || intIn(v, 0, 6);
    if (!day(sc.warDay) || !day(sc.openDay)) return 'schedule';
    if (sc.warDurationMinutes !== undefined && !(sc.warDurationMinutes >= 1)) return 'schedule';
    if ([sc.lockBeforeHours, sc.remindBeforeHours].some((v) => v !== undefined && !(v >= 0))) return 'schedule';
    if (sc.openPing !== undefined && typeof sc.openPing !== 'boolean') return 'schedule';
    if (sc.scrim !== undefined) {
      if (sc.scrim === null) return null; // turning the scrim off is always valid
      const x = sc.scrim;
      if (!day(x.warDay) || !day(x.openDay) || !day(x.lockDay)) return 'schedule';
      if (x.warDurationMinutes !== undefined && !(x.warDurationMinutes >= 1)) return 'schedule';
      if (x.remindBeforeHours !== undefined && !(x.remindBeforeHours >= 0)) return 'schedule';
    }
  }
  return null;
}

// Read-only config lookups sit on the hot path (every button click), so they are cached briefly.
// Every write made by this process refreshes the entry; other processes catch up within the TTL.
const CONFIG_TTL_MS = 60 * 1000;
const cache = new Map(); // guildId -> { config, at }
// Bumped around every write: a read that started before a write must not cache what it saw (it may be stale).
const generations = new Map(); // guildId -> number

function generationOf(guildId) {
  return generations.get(guildId) || 0;
}

function bumpGeneration(guildId) {
  generations.set(guildId, generationOf(guildId) + 1);
}

function remember(guildId, config) {
  if (config) cache.set(guildId, { config, at: Date.now() });
  else cache.delete(guildId);
  return config;
}

function clearConfigCache() {
  cache.clear();
}

// What an un-configured guild behaves like (same as a freshly created GuildConfig).
function defaultConfig(guildId) {
  return {
    guildId,
    announceChannelId: null,
    scrimChannelId: null, // where scrim messages go; null = the announce channel
    branchWarChannelId: null, // where branch war messages go; null = the announce channel
    adminChannelId: null,
    panelChannelId: null,
    panelMessageId: null,
    adminRoleIds: [],
    memberRoleId: null, // legacy single member role (warRoleIds falls back to it)
    warRoleIds: [], // Bang chiến member role list (any role counts; empty = no restriction)
    branchRoleIds: [], // Bang nhánh member role list (any role counts; empty = branch split off)
    scrimRoleIds: [], // roles allowed to register for a scrim (empty = everybody)
    classes: normalizeConfig({ classes: [...defaults.classes] }).classes,
    classEmojis: [],
    gnChannelId: null,
    gnPanelChannelId: null,
    gnPanelMessageId: null,
    mailChannelId: null,
    mailInboxChannelId: null,
    mailPanelChannelId: null,
    mailPanelMessageId: null,
    mailBlocked: [],
    eventChannelId: null,
    eventAdminChannelId: null,
    eventPanelChannelId: null,
    eventPanelMessageId: null,
    eventWatchChannelId: null, // posts of managers here become events (the bot answers each with a card): no fallback channel
    hangChannelId: null,
    gateEnabled: false,
    gateChannelId: null,
    gatePanelChannelId: null,
    gatePanelMessageId: null,
    gateAdminChannelId: null,
    gateAutoApprove: true,
    guestRoleId: null,
    gateBranchRoleId: null, // legacy single branch role (branchRoleIds falls back to it)
    pendingRoleId: null,
    strangerRoleId: null,
    gateGuildName: null,
    gateWelcomeMember: null,
    gateWelcomeGuest: null,
    ticketChannelId: null, // channel of the public ticket panel and every private conversation thread (falls back to announceChannelId)
    ticketForumChannelId: null, // forum channel "TICKET HỖ TRỢ": staff-only record post per ticket (title "0008 - <creator>", tags Nhận Thưởng / Tặng Quà)
    ticketArchiveForumChannelId: null, // forum channel "LƯU TRỮ TICKET" (staff-only): closed tickets' conversation copy before the thread is deleted
    ticketNoticeChannelId: null, // where closed-ticket notices for the admin roles go (falls back to announceChannelId)
    ticketThanksChannelId: null, // where closed sponsor tickets post a public thank-you pinging the donor (null = no post)
    ticketPanelChannelId: null,
    ticketPanelMessageId: null,
    ticketArchiveCategoryId: null, // legacy: where closed channel tickets were moved (thread tickets are archived in place)
    ticketStaffRoleIds: [], // roles that handle tickets (adminRoleIds always count too)
    ticketStaffName: null, // custom name shown above anonymous staff replies (null = per-kind default)
    offWarnDays: 5,
    rosterTarget: defaults.rosterTarget,
    groupCount: defaults.groupCount,
    schedule: { ...defaults.schedule },
  };
}

// A config whose class list repeats a class (same classId) would give selects duplicate defaults: keep the first spelling.
function normalizeConfig(config) {
  if (!config || !Array.isArray(config.classes)) return config;
  const seen = new Set();
  const classes = config.classes.filter((c) => {
    const id = classId(c);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return classes.length === config.classes.length ? config : { ...config, classes };
}

// Never writes. Returns null when the guild has no config document yet. `fresh` bypasses the cache (and refreshes it):
// for decisions that rewrite stored data and must not act on a config another process has already changed.
async function getConfig(guildId, { fresh = false } = {}) {
  const hit = cache.get(guildId);
  if (!fresh && hit && Date.now() - hit.at < CONFIG_TTL_MS) return hit.config;
  const generation = generationOf(guildId);
  const config = normalizeConfig(rowToConfig(await db.one('select id, settings, created_at, updated_at from guilds where id = $1', [guildId])));
  return generation === generationOf(guildId) ? remember(guildId, config) : config;
}

async function getConfigOrDefault(guildId, options) {
  return (await getConfig(guildId, options)) || defaultConfig(guildId);
}

// Runs a write and refreshes the cache with its result, unless another writer overlapped (its result may be newer
// than ours, or ours newer than what it will return): then the entry is dropped and the next read reloads it.
async function cachedWrite(guildId, write) {
  bumpGeneration(guildId); // a read in flight must not re-cache the old value (see getConfig)
  const myGen = generationOf(guildId);
  let config;
  try {
    config = await write();
  } finally {
    bumpGeneration(guildId); // ... including reads that began before the write finished (also on failure)
  }
  if (generationOf(guildId) !== myGen + 1) {
    cache.delete(guildId);
    return config;
  }
  return remember(guildId, config);
}

// Creates the document if missing: only for /setup.
function getOrCreateConfig(guildId) {
  return cachedWrite(guildId, async () =>
    rowToConfig(
      await db.one(
        `with ins as (insert into guilds (id, settings) values ($1, $2) on conflict (id) do nothing returning id, settings, created_at, updated_at)
         select * from ins union all select id, settings, created_at, updated_at from guilds where id = $1 and not exists (select 1 from ins)`,
        [guildId, JSON.stringify(newSettings(guildId))]
      )
    )
  );
}

async function updateConfig(guildId, patch) {
  const bad = invalidPatch(patch);
  if (bad) {
    const err = new Error(`invalid config value: ${bad}`);
    err.name = 'ValidationError';
    throw err;
  }
  cache.delete(guildId);
  // top-level keys replace the stored ones (jsonb ||), like $set did; a missing row starts from the defaults
  return cachedWrite(guildId, async () =>
    rowToConfig(
      await db.one(
        `insert into guilds (id, settings) values ($1, $2::jsonb || $3::jsonb)
         on conflict (id) do update set settings = guilds.settings || $3::jsonb
         returning id, settings, created_at, updated_at`,
        [guildId, JSON.stringify(newSettings(guildId)), JSON.stringify(patch)]
      )
    )
  );
}

// Clears the stored dashboard ids only while the stored message id is still `messageId` (the one that just failed): a
// dashboard stored meanwhile (e.g. by /setup) is kept. The cache entry is dropped either way. -> true when it cleared them.
async function clearPanelIf(guildId, messageId) {
  let matched = false;
  await cachedWrite(guildId, async () => {
    const row = await db.one(
      `update guilds set settings = settings || '{"panelChannelId": null, "panelMessageId": null}'::jsonb
       where id = $1 and settings->>'panelMessageId' = $2 returning id, settings, created_at, updated_at`,
      [guildId, String(messageId)]
    );
    matched = !!row;
    return rowToConfig(row);
  });
  cache.delete(guildId);
  return matched;
}

// Guilds the scheduler must look at: the war schedule on, or the scrim one (its own switch: a guild may run scrims only).
async function listScheduledConfigs() {
  const rows = await db.q(
    `select id, settings, created_at, updated_at from guilds
      where settings->>'announceChannelId' is not null
        and ((settings->'schedule'->>'enabled')::boolean
          or coalesce((settings->'schedule'->'scrim'->>'enabled')::boolean, false))`
  );
  return rows.map(rowToConfig);
}

// Guilds with a stored dashboard message (startup redraw).
async function listPanelConfigs() {
  const rows = await db.q(`select id, settings, created_at, updated_at from guilds where settings->>'panelMessageId' is not null and settings->>'panelChannelId' is not null`);
  return rows.map(rowToConfig);
}

module.exports = {
  MAX_CLASSES,
  MAX_CLASS_LENGTH,
  formatSettings,
  parseSettings,
  CONFIG_TTL_MS,
  defaultConfig,
  getConfig,
  getConfigOrDefault,
  clearConfigCache,
  getOrCreateConfig,
  updateConfig,
  clearPanelIf,
  listScheduledConfigs,
  listPanelConfigs,
  invalidPatch,
  rowToConfig,
  isOn: features.isOn,
  featuresOf: features.featuresOf,
};
