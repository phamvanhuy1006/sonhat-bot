// Losing a role that allows registration (warRoleIds / scrimRoleIds) takes a member out of that kind's open or locked
// events: the registration would otherwise keep a place though they can no longer join. A change of the member role (which
// drives the "chưa đăng ký" numbers) or a gain of an eligible role just repaints the posted messages. Other roles are ignored.
const warService = require('../services/warService');
const guildConfigService = require('../services/guildConfigService');
const leaverRegs = require('./leaverRegs');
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

// Roles whose gain / loss can change the war / scrim table or its numbers.
function relevantIds(config) {
  return new Set([
    ...warService.eligibleRoleIdsOf(config, 'war'),
    ...warService.eligibleRoleIdsOf(config, 'scrim'),
    config.memberRoleId,
  ].filter(Boolean));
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
    const relevant = relevantIds(config);
    if (![...before, ...after].some((id) => before.has(id) !== after.has(id) && relevant.has(id))) return;
    const client = newMember.client || newMember.guild.client || null;
    const removed = await leaverRegs.dropFromActiveWars(client, newMember.guild.id, (regs, event) => {
      if (!regs.some((r) => r.discordId === newMember.id)) return [];
      const need = warService.eligibleRoleIdsOf(config, event);
      if (!need.length) return []; // no role restriction: losing a role cannot make them ineligible
      return need.some((id) => after.has(id)) ? [] : [newMember.id];
    }, 'role_lost');
    if (removed.length || !client) return; // dropFromActiveWars already refreshed the tables and the dashboard
    for (const event of await warService.listActiveEvents(newMember.guild.id)) if (event.messageId) scheduleRefresh(client, event._id);
    schedulePanelRefresh(client, newMember.guild.id);
  } catch (err) {
    console.error('[war] role change:', err.message);
  }
}

module.exports = { onMemberRolesChange };
