// Keeps discord_members in step with the guild's member role lists (Bang chiến / Bang nhánh / scrim).
// A role holder without a row gets one, a holder whose Discord name changed is updated, and a row whose person no longer
// holds any listed role is deleted — unless history depends on it (registrations, links, events, attendance, gate requests),
// where deleting would cascade away data the guild still needs to see. With no role list configured nothing is deleted.
const db = require('../db');
const warService = require('./warService');
const { memberInfo, isStranger } = require('./rosterService');
const { classFromRoles, sameClass } = require('./registrationService');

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
// The class role is the source of truth: exactly one configured class role names the member's class (null without one).
const CLASS_OF = (info, config) => classFromRoles((info && info.roleNames) || [], (config && config.classes) || []);

// Discord is the source of truth for name and class: a stored class written by hand survives while the member has no class role.
// Class changes also reach the registrations of every war that is not done yet, so lineups read the same class as Discord.
async function propagateClass(guildId, discordId, className) {
  await db.q(
    `update registrations r set class_name = $3
       from war_events w, discord_members m
      where w.id = r.war_id and w.guild_id = $1 and w.status <> 'done'
        and m.guild_id = $1 and m.discord_id = $2 and r.member_id = m.id
        and r.status <> 'absent' and r.class_name is distinct from $3`,
    [guildId, discordId, className]
  );
}

async function upsertRow(guildId, info, roleClass = null) {
  return db.q(
    `insert into discord_members (guild_id, discord_id, display_name, class_name) values ($1, $2, $3, $4)
     on conflict (guild_id, discord_id) do update set
       display_name = case when excluded.display_name <> '' then excluded.display_name else discord_members.display_name end,
       class_name = coalesce(excluded.class_name, discord_members.class_name)
     where (excluded.display_name <> '' and discord_members.display_name is distinct from excluded.display_name)
        or (excluded.class_name is not null and discord_members.class_name is distinct from excluded.class_name)
     returning id`,
    [guildId, info.id, DISPLAY_NAME(info), roleClass]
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
    const existing = await db.q(
      'select discord_id as "discordId", display_name as "displayName", class_name as "className" from discord_members where guild_id = $1',
      [guildId]
    );
    const have = new Map(existing.map((r) => [r.discordId, r]));
    let added = 0;
    let updated = 0;
    for (const [id, info] of wanted) {
      const name = DISPLAY_NAME(info);
      const roleClass = CLASS_OF(info, config);
      const haveRow = have.get(id);
      if (!haveRow) {
        await db.q(
          'insert into discord_members (guild_id, discord_id, display_name, class_name) values ($1, $2, $3, $4) on conflict (guild_id, discord_id) do nothing',
          [guildId, id, name, roleClass]
        );
        added += 1;
      } else {
        const nameChanged = Boolean(name && name !== haveRow.displayName);
        const classChanged = Boolean(roleClass && (!haveRow.className || !sameClass(roleClass, haveRow.className)));
        if (nameChanged || classChanged) {
          await db.q(
            'update discord_members set display_name = coalesce($3, display_name), class_name = coalesce($4, class_name) where guild_id = $1 and discord_id = $2',
            [guildId, id, nameChanged ? name : null, classChanged ? roleClass : null]
          );
          updated += 1;
          if (classChanged) await propagateClass(guildId, id, roleClass);
        }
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
    const roleClass = CLASS_OF(info, config);
    await upsertRow(guildId, info, roleClass);
    if (roleClass) await propagateClass(guildId, info.id, roleClass);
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
