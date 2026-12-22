// Keeps discord_members in step with the guild's member role lists (Bang chiến / Bang nhánh / scrim).
// A role holder without a row gets one, a holder whose Discord name changed is updated, and a row whose person no longer
// holds any listed role is deleted — unless history depends on it (registrations, links, events, attendance, gate requests),
// where deleting would cascade away data the guild still needs to see. With no role list configured nothing is deleted.
const db = require('../db');
const warService = require('./warService');
const { memberInfo, isStranger } = require('./rosterService');

function trackedRolesOf(config) {
  return warService.trackedRoleIdsOf(config);
}

// A tracked member is a non-bot, non-stranger holder of at least one role in any configured list. Overlapping roles still
// make one member: the caller walks Discord members, never roles.
function isTrackedMember(info, config, trackedRoles = trackedRolesOf(config)) {
  if (!info || info.bot || !info.id || isStranger(info, config)) return false;
  return trackedRoles.some((id) => (info.roleIds || []).includes(id));
}

const DISPLAY_NAME = (info) => (typeof info.name === 'string' ? info.name : '');

async function upsertRow(guildId, info) {
  return db.q(
    `insert into discord_members (guild_id, discord_id, display_name) values ($1, $2, $3)
     on conflict (guild_id, discord_id) do update set display_name = excluded.display_name
     where excluded.display_name <> '' and discord_members.display_name is distinct from excluded.display_name
     returning id`,
    [guildId, info.id, DISPLAY_NAME(info)]
  );
}

// Deletes one row only when nothing references it. FKs to discord_members cascade (registrations, links, gate requests,
// event replies); those rows are history / pending work and must survive a role change.
const DELETE_ORPHAN_WHERE = `not exists (select 1 from registrations r where r.member_id = m.id)
 and not exists (select 1 from event_replies e where e.member_id = m.id)
 and not exists (select 1 from gate_requests g where g.member_id = m.id)
 and not exists (select 1 from character_links c where c.member_id = m.id)
 and not exists (select 1 from attendance_entries a where a.member_id = m.id)`;

async function removeOrphan(guildId, discordId) {
  const rows = await db.q(
    `delete from discord_members m where m.guild_id = $1 and m.discord_id = $2 and ${DELETE_ORPHAN_WHERE} returning m.id`,
    [guildId, discordId]
  );
  return rows.length;
}

async function removeOrphans(guildId, discordIds) {
  const ids = [...new Set((discordIds || []).filter(Boolean))];
  if (!ids.length) return 0;
  const rows = await db.q(
    `delete from discord_members m where m.guild_id = $1 and m.discord_id = any($2::text[]) and ${DELETE_ORPHAN_WHERE} returning m.id`,
    [guildId, ids]
  );
  return rows.length;
}

// Syncs the whole guild from plain member infos (rosterService.memberInfo). -> { added, updated, removed, tracked, skipped? }
async function syncInfos(guildId, infos, config) {
  const trackedRoles = trackedRolesOf(config);
  if (!trackedRoles.length) return { added: 0, updated: 0, removed: 0, tracked: 0, skipped: true };
  const wanted = new Map();
  for (const info of infos || []) if (isTrackedMember(info, config, trackedRoles)) wanted.set(info.id, info);

  return db.tx(async () => {
    const existing = await db.q('select discord_id as "discordId", display_name as "displayName" from discord_members where guild_id = $1', [guildId]);
    const have = new Map(existing.map((r) => [r.discordId, r.displayName]));
    let added = 0;
    let updated = 0;
    for (const [id, info] of wanted) {
      const name = DISPLAY_NAME(info);
      if (!have.has(id)) {
        await db.q('insert into discord_members (guild_id, discord_id, display_name) values ($1, $2, $3) on conflict (guild_id, discord_id) do nothing', [guildId, id, name]);
        added += 1;
      } else if (name && name !== have.get(id)) {
        await db.q('update discord_members set display_name = $3 where guild_id = $1 and discord_id = $2', [guildId, id, name]);
        updated += 1;
      }
    }
    const gone = existing.map((r) => r.discordId).filter((id) => !wanted.has(id));
    const removed = await removeOrphans(guildId, gone);
    return { added, updated, removed, tracked: wanted.size };
  });
}

// Syncs one member after a role change (empty/invalid infos leave the row alone unless they are clearly not a member).
async function syncMember(guildId, member, config) {
  if (!member || (member.user && member.user.bot)) return { skipped: true };
  const trackedRoles = trackedRolesOf(config);
  if (!trackedRoles.length) return { skipped: true };
  const info = memberInfo(member);
  if (isTrackedMember(info, config, trackedRoles)) {
    await upsertRow(guildId, info);
    return { added: true };
  }
  return { removed: (await removeOrphan(guildId, info.id)) > 0 };
}

// A person who left the server: remove their row only when no history references it.
async function removeMember(guildId, discordId) {
  return { removed: (await removeOrphan(guildId, discordId)) > 0 };
}

// Startup / config change: fetch the member list when needed, then sync every holder. Returns null without a complete list.
async function syncGuild(guild, config = null) {
  if (!guild || !guild.id) return null;
  try {
    const cfg = config || (await require('./guildConfigService').getOrCreateConfig(guild.id));
    if (!trackedRolesOf(cfg).length) return { added: 0, updated: 0, removed: 0, tracked: 0, skipped: true };
    if (!guild.members || typeof guild.members.fetch !== 'function') return null;
    const { ensureMembers } = require('../bot/memberCache');
    const { complete, members } = await ensureMembers(guild);
    if (!complete) return null;
    const infos = [...members.values()].map(memberInfo);
    return await syncInfos(guild.id, infos, cfg);
  } catch (err) {
    console.error('[members] sync:', err.message);
    return null;
  }
}

module.exports = { isTrackedMember, syncInfos, syncMember, removeMember, removeOrphans, syncGuild };
