const db = require('../db');
const memberStore = require('./members');
const { plainClass } = require('./lineupStyle');

const UNKNOWN_CLASS = 'Chưa rõ';

// ---------- pure ----------

// Role/class label -> comparison key: NFKC (fullwidth / math-bold forms fold to plain letters, NFD recomposes), leftover
// combining marks (emoji variation selector, keycap) removed, anything that is not a letter/digit/space (emoji,
// punctuation) turned into a space, spaces collapsed, lower-cased. A keycap emoji ("1️⃣ Huyết Hà" -> "huyết hà") is dropped
// as decoration, but a plain number is part of the name ("1 Kiếm" != "2 Kiếm"). Vietnamese diacritics stay significant ("Tố Vấn" != "To Van"): they are precomposed letters after NFKC.
function normalizeName(s) {
  return String(s)
    .normalize('NFKC')
    .replace(/[0-9#*]️?⃣/gu, ' ') // keycap emoji (digit + optional VS16 + U+20E3): decoration, "1️⃣Huyết" -> "Huyết"
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Class identity = the plain name, so an old stored "🛡️ Thiết Y" is the same class as the configured "Thiết Y".
const classId = (name) => normalizeName(plainClass(name));
const sameClass = (a, b) => classId(a) === classId(b);

// The configured label of a class (what to store / show), or the name unchanged when no configured class matches.
function canonicalClass(name, classes = []) {
  const id = classId(name);
  return classes.find((c) => classId(c) === id) || name;
}

// name -> one label per class identity: the configured label, else the first spelling seen.
function makeCanon(classes = []) {
  const labels = new Map();
  for (const c of classes) if (!labels.has(classId(c))) labels.set(classId(c), c);
  return (name) => {
    const id = classId(name);
    if (!labels.has(id)) labels.set(id, name);
    return labels.get(id);
  };
}

// Config classes first (in order), then any other class seen in regs (spellings of one class merge).
function orderedClasses(regs, classes) {
  const canon = makeCanon(classes);
  const seen = new Set(classes.map(classId));
  const extra = [];
  for (const r of regs) {
    const k = r.className ? canon(r.className) : UNKNOWN_CLASS;
    if (!seen.has(classId(k))) {
      seen.add(classId(k));
      extra.push(k);
    }
  }
  return [...classes, ...extra];
}

// Counts per status plus per-class join counts (classes with 0 are skipped). Reserve and absent stay out of per-class joins.
function summarize(regs, classes = []) {
  const totals = { join: 0, absent: 0, reserve: 0 };
  const per = new Map();
  const canon = makeCanon(classes);
  for (const r of regs) {
    if (r.status === 'reserve') {
      totals.reserve += 1;
      continue;
    }
    if (r.status === 'absent') {
      totals.absent += 1;
      continue;
    }
    totals.join += 1;
    const k = r.className ? canon(r.className) : UNKNOWN_CLASS;
    const c = per.get(k) || { join: 0 };
    c.join += 1;
    per.set(k, c);
  }
  const byClass = orderedClasses(regs, classes)
    .filter((k) => per.has(k))
    .map((k) => ({ className: k, ...per.get(k) }));
  return { ...totals, byClass };
}

// Names grouped by class for the "Xem danh sách" view (join only).
function groupNamesByClass(regs, classes = []) {
  const groups = new Map();
  const canon = makeCanon(classes);
  for (const r of regs) {
    if (r.status !== 'join') continue;
    const k = r.className ? canon(r.className) : UNKNOWN_CLASS;
    if (!groups.has(k)) groups.set(k, { className: k, join: [] });
    groups.get(k).join.push(r.displayName || r.discordId);
  }
  return orderedClasses(regs, classes)
    .filter((k) => groups.has(k))
    .map((k) => groups.get(k));
}

// The configured class whose name equals one of the member's role names; null when none or more than one class matches.
function classFromRoles(roleNames, classes) {
  const roles = new Set(roleNames.map(normalizeName));
  const hits = classes.filter((c) => {
    const key = classId(c);
    return key && roles.has(key);
  });
  return hits.length === 1 ? hits[0] : null;
}

// ---------- db ----------

// A registration as the bot reads it: eventId / discordId / displayName / className / status (+ timestamps).
const REG_SQL = `select r.war_id as "eventId", r.guild_id as "guildId", m.discord_id as "discordId", m.display_name as "displayName",
  r.class_name as "className", r.status, r.created_at as "createdAt", r.updated_at as "updatedAt"
  from registrations r join discord_members m on m.id = r.member_id`;

function listRegistrations(eventId) {
  if (!db.isId(String(eventId))) return Promise.resolve([]);
  return db.q(`${REG_SQL} where r.war_id = $1 order by r.created_at, m.discord_id`, [String(eventId)]);
}

// Removes the "join" registrations of these people for one war (a manager's "Gỡ báo danh"); an absent answer stays unless
// `withAbsent` (someone who left the Discord server is taken out of every list). With `capacity` the earliest people of the
// reserve list fill the freed places. -> the Discord ids removed
async function removeRegistrations(eventId, discordIds, { withAbsent = false, capacity = null } = {}) {
  if (!db.isId(String(eventId)) || !(discordIds || []).length) return [];
  const remove = () =>
    db.q(
      `delete from registrations r using discord_members m where r.member_id = m.id and r.war_id = $1 and m.discord_id = any($2)${withAbsent ? '' : ` and r.status <> 'absent'`} returning m.discord_id`,
      [String(eventId), [...discordIds]]
    );
  if (capacity == null) return (await remove()).map((r) => r.discord_id);
  return db.tx(async () => {
    await db.one('select id from war_events where id = $1 for update', [String(eventId)]);
    const removed = (await remove()).map((r) => r.discord_id);
    if (removed.length) await promoteReserves(eventId, capacity);
    return removed;
  });
}

function getRegistration(eventId, discordId) {
  if (!db.isId(String(eventId))) return Promise.resolve(null);
  return db.one(`${REG_SQL} where r.war_id = $1 and m.discord_id = $2`, [String(eventId), discordId]);
}

// The earliest people of the reserve list (sign-up order) take the free places up to `capacity`.
// Must run inside the transaction that holds the war_events row lock (or right after an upsert there). -> promoted rows.
async function promoteReserves(eventId, capacity) {
  const counted = await db.one("select count(*)::int as n from registrations where war_id = $1 and status = 'join'", [String(eventId)]);
  const free = Number(capacity) - Number(counted && counted.n);
  if (!(free > 0)) return [];
  const picked = await db.q(
    `select m.discord_id as "discordId", m.display_name as "displayName", r.class_name as "className"
       from registrations r join discord_members m on m.id = r.member_id
      where r.war_id = $1 and r.status = 'reserve' order by r.created_at, m.discord_id limit $2`,
    [String(eventId), free]
  );
  if (!picked.length) return [];
  await db.q(
    `update registrations r set status = 'join'
       from discord_members m
      where r.member_id = m.id and r.war_id = $1 and m.discord_id = any($2::text[]) and r.status = 'reserve'`,
    [String(eventId), picked.map((p) => p.discordId)]
  );
  return picked;
}

// onlyIfOpen: the war row is locked and must still be open and before its deadline, else nothing is written and the result is null
// (a lock / publish committing at the same moment wins over the click).
// capacity: the join list holds at most this many people; a 'join' that does not fit is refused ({ rejected: 'full' }), a
// 'reserve' needs a full join list ({ rejected: 'not_full' } when a place is still open), and free places pull the earliest
// reserve people up to 'join'. Without capacity nothing is capped (old data / seeds). Returns the written row, or a rejected marker.
async function upsertRegistration({ eventId, guildId, discordId, displayName, status, className, onlyIfOpen = false, capacity = null }) {
  const cap = Number.isInteger(capacity) && capacity > 0 ? capacity : null;
  return db.tx(async () => {
    if (onlyIfOpen || cap !== null) {
      const war = await db.one('select status, deadline_at from war_events where id = $1 for update', [String(eventId)]);
      if (onlyIfOpen && (!war || war.status !== 'open' || new Date() > new Date(war.deadline_at))) return null;
    }
    const mid = await memberStore.memberId(guildId, discordId, displayName);
    const existing = await db.one('select status from registrations where war_id = $1 and member_id = $2', [String(eventId), mid]);
    const my = existing ? existing.status : null;
    if (cap !== null) {
      const counted = await db.one("select count(*)::int as n from registrations where war_id = $1 and status = 'join'", [String(eventId)]);
      const joinCount = Number(counted.n);
      if (status === 'join' && my !== 'join' && joinCount >= cap) return { rejected: 'full', existing: my };
      if (status === 'reserve') {
        if (my === 'join') return { rejected: 'already_join' };
        if (joinCount < cap) return { rejected: 'not_full' };
      }
    }
    await db.q(
      `insert into registrations (war_id, member_id, guild_id, status, class_name) values ($1, $2, $3, $4, $5)
       on conflict (war_id, member_id) do update set status = excluded.status, class_name = excluded.class_name`,
      [String(eventId), mid, guildId, status, className ?? null]
    );
    const promoted = cap !== null ? await promoteReserves(eventId, cap) : [];
    const row = await db.one(`${REG_SQL} where r.war_id = $1 and r.member_id = $2`, [String(eventId), mid]);
    return promoted.length ? { ...row, promoted } : row;
  });
}

async function updateRegistrationClass(eventId, discordId, className, displayName) {
  return db.tx(async () => {
    const row = await db.one(
      `update registrations r set class_name = $3 from discord_members m
       where r.member_id = m.id and r.war_id = $1 and m.discord_id = $2 returning r.member_id, r.guild_id`,
      [String(eventId), discordId, className ?? null]
    );
    if (row && displayName !== undefined) await db.q('update discord_members set display_name = $2 where id = $1', [row.member_id, String(displayName)]);
    return { matchedCount: row ? 1 : 0, modifiedCount: row ? 1 : 0 };
  });
}

// The member changed their server name: names live on the member row only, so one write covers every list.
async function syncMemberName(guildId, discordId, displayName) {
  await db.q('update discord_members set display_name = $3 where guild_id = $1 and discord_id = $2', [guildId, discordId, String(displayName)]);
}

function getMember(guildId, discordId) {
  return memberStore.getMember(guildId, discordId);
}

function saveMemberClass(guildId, discordId, displayName, className) {
  return memberStore.saveMember(guildId, discordId, { displayName, className });
}

// The member's wanted party mission ('def' | 'cong' | 'daytru' | 'vattu' | 'any'), remembered for every war.
function saveMemberMission(guildId, discordId, displayName, missionPref) {
  return memberStore.saveMember(guildId, discordId, { displayName, missionPref });
}

module.exports = {
  UNKNOWN_CLASS,
  classId,
  sameClass,
  canonicalClass,
  makeCanon,
  normalizeName,
  orderedClasses,
  classFromRoles,
  summarize,
  groupNamesByClass,
  listRegistrations,
  removeRegistrations,
  getRegistration,
  upsertRegistration,
  promoteReserves,
  updateRegistrationClass,
  getMember,
  syncMemberName,
  saveMemberClass,
  saveMemberMission,
};
