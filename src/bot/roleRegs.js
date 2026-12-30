// Losing a role that allows registration (warRoleIds / branchRoleIds / scrimRoleIds) takes a member out of that kind's open or locked
// events: the registration would otherwise keep a place though they can no longer join. A change of the tracked roles (which
// drives the "chưa đăng ký" numbers) or a gain of an eligible role just repaints the posted messages and syncs discord_members. Other roles are ignored.
const warService = require('../services/warService');
const guildConfigService = require('../services/guildConfigService');
const memberSync = require('../services/memberSync');
const memberCache = require('./memberCache');
const leaverRegs = require('./leaverRegs');
const { capacityOf } = require('../services/teamService');
const { scheduleRefresh, schedulePanelRefresh } = require('./refresher');

function roleIdsOf(member) {
  const cache = member && member.roles && member.roles.cache;
  return cache ? new Set(cache.keys()) : null;
}

function changedAny(before, after) {
  if (before.size !== after.size) return true;
  for (const id of before) if (!after.has(id)) return true;
  return false;
}

// Roles whose gain / loss can change the war / scrim tables, its numbers, or the discord_members rows.
function relevantIds(config) {
  return new Set(warService.trackedRoleIdsOf(config));
}

async function onMemberRolesChange(oldMember, newMember) {
  try {
    if (!newMember || !newMember.guild || newMember.partial) return;
    if (newMember.user && newMember.user.bot) return;
    if (!oldMember || oldMember.partial) return; // no roles on the old state: cannot tell what changed
    const before = roleIdsOf(oldMember);
    const after = roleIdsOf(newMember);
    if (!before || !after || !changedAny(before, after)) return;
    const config = await guildConfigService.getOrCreateConfig(newMember.guild.id);
    // Any role change can change the member's class role (Discord is the source of truth), so sync discord_members
    // before the war / scrim role check below; only the tracked roles affect registrations and repaints.
    try {
      await memberSync.syncMember(newMember.guild.id, newMember, config);
    } catch (err) {
      console.error('[members] role sync:', err.message);
    }
    const relevant = relevantIds(config);
    if (![...before, ...after].some((id) => before.has(id) !== after.has(id) && relevant.has(id))) return;
    const client = newMember.client || newMember.guild.client || null;
    await leaverRegs.dropFromActiveWars(client, newMember.guild.id, (regs, event) => {
      if (!regs.some((r) => r.discordId === newMember.id)) return [];
      return warService.memberEligible(config, [...after], event) ? [] : [newMember.id];
    }, 'role_lost', { capacity: capacityOf(config) });
    if (!client) return;
    for (const event of await warService.listActiveEvents(newMember.guild.id)) if (event.messageId) scheduleRefresh(client, event._id);
    schedulePanelRefresh(client, newMember.guild.id);
  } catch (err) {
    console.error('[war] role change:', err.message);
  }
}

// Startup: registrations left behind when the role was lost while the bot was down or before this handler existed. Runs after
// the member cache warm-up; without a complete cache a half-loaded member would look role-less, so it does nothing.
async function pruneIneligible(client, guild) {
  const { complete, members } = await memberCache.ensureMembers(guild);
  if (!complete) return [];
  const config = await guildConfigService.getOrCreateConfig(guild.id);
  return leaverRegs.dropFromActiveWars(client, guild.id, (regs, event) => {
    return regs.map((r) => r.discordId).filter((id) => {
      const member = members.get(id);
      if (!member) return false; // left the server: pruneLeavers takes care of them
      const roles = member.roles && member.roles.cache;
      return Boolean(roles) && !warService.memberEligible(config, [...roles.keys()], event);
    });
  }, 'role_prune', { capacity: capacityOf(config) });
}

module.exports = { onMemberRolesChange, pruneIneligible };
