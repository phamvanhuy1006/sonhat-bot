// The "registration is open" role ping: when the scheduler auto-posts a war message and the guild turned schedule.openPing on, ONE extra short
// message tags the roles allowed to register for the event so people tick their registration. Only those roles are allowed to be mentioned; nothing
// here may fail the war post (the caller also catches). At most once per war: warService.claimOpenPing takes the right first.
const warService = require('../services/warService');
const { discordTs } = require('../utils/time');
const { ensureMembers } = require('./memberCache');
const { logEvent } = require('../eventLog');

const MAX_CONTENT = 1900; // safe under Discord's 2000-char content limit

// -> the message payload. `roleIds` = the roles to tag (a single id is accepted too).
function buildOpenPing(event, roleIds) {
  const ids = [].concat(roleIds);
  const link = warService.messageLink(event);
  const title = String(event.title || '').replace(/[*_`~|>]/g, '').slice(0, 100);
  const content = `${ids.map((id) => `<@&${id}>`).join(' ')} 📢 Mở báo danh **${title}**\nBấm ✅ Tham gia hoặc ❌ Vắng ở bài trên, chốt ${discordTs(new Date(event.deadlineAt), 'R')}.${link ? `\n${link}` : ''}`;
  return { content, allowedMentions: { roles: ids } };
}

// -> one or more payloads tagging each user individually, split so no content goes over Discord's limit.
function buildUserOpenPing(event, userIds) {
  const link = warService.messageLink(event);
  const title = String(event.title || '').replace(/[*_`~|>]/g, '').slice(0, 100);
  const tail = `\nBấm ✅ Tham gia hoặc ❌ Vắng ở bài trên, chốt ${discordTs(new Date(event.deadlineAt), 'R')}.${link ? `\n${link}` : ''}`;
  const chunks = [];
  let current = [];
  let currentText = '';
  for (const id of userIds) {
    const mention = `<@${id}>`;
    const next = current.length ? `${currentText} ${mention}` : mention;
    if (current.length && next.length + tail.length + 80 > MAX_CONTENT) {
      chunks.push(current);
      current = [id];
      currentText = mention;
    } else {
      current.push(id);
      currentText = next;
    }
  }
  if (current.length) chunks.push(current);
  return chunks.map((chunk, i) => ({
    content: `${chunk.map((id) => `<@${id}>`).join(' ')} 📢 Mở báo danh **${title}**${i ? ' (tiếp)' : ''}${tail}`,
    allowedMentions: { users: chunk },
  }));
}

// Main-guild members to tag individually (holders of the main-war list roles, branch-list holders excluded, never bots).
// -> ids, or null when the member list cannot be fetched / is not complete.
async function openPingUserIds(client, config, event) {
  if (!client || !client.guilds) return null;
  try {
    const guild = await client.guilds.fetch(event.guildId);
    const { complete, members, error } = await ensureMembers(guild);
    if (!complete) throw error;
    return members
      .filter((m) => {
        if (m.user && m.user.bot) return false;
        const roleIds = m.roles && m.roles.cache ? [...m.roles.cache.keys()] : [];
        return warService.memberEligible(config, roleIds, event);
      })
      .map((m) => m.id);
  } catch (err) {
    console.warn(`[scheduler] open ping of ${event._id}: cannot fetch members:`, err.message);
    return null;
  }
}

// The roles to tag: the ones allowed to register for this kind, else the matching member list (scrims are open to all
// guild members, so they fall back to the tracked union; main/branch wars never tag the other side's roles).
function openPingRoleIds(config, event) {
  const eligible = warService.eligibleRoleIdsOf(config, event);
  if (eligible.length) return eligible;
  if (warService.kindOf(event) === 'scrim') return warService.trackedRoleIdsOf(config);
  if (warService.sideOf(event) === 'branch') return warService.branchRoleIdsOf(config);
  return warService.warRoleIdsOf(config);
}

// -> true when the ping went out. `event` = the posted war (channelId / messageId set).
async function sendOpenPing(client, config, event) {
  if (!config || !config.schedule || !config.schedule.openPing || !event) return false;
  const roleIds = openPingRoleIds(config, event);
  const perUser = warService.isBranchMode(config) && warService.kindOf(event) === 'war' && warService.sideOf(event) === 'main';
  let userIds = null;
  if (perUser) {
    userIds = await openPingUserIds(client, config, event);
  }
  const useUsers = perUser && Array.isArray(userIds) && userIds.length > 0;
  if (!useUsers && !roleIds.length) return false;
  try {
    if (!(await warService.claimOpenPing(event._id))) return false; // already pinged (a retry / restart)
    const channel = await client.channels.fetch(event.channelId || warService.announceChannelOf(config, event));
    if (useUsers) {
      const payloads = buildUserOpenPing(event, userIds);
      for (const payload of payloads) await channel.send(payload);
      logEvent('sched', 'open_ping', { result: 'sent', eid: String(event._id), guild: event.guildId, users: userIds.length, messages: payloads.length });
    } else {
      await channel.send(buildOpenPing(event, roleIds));
      logEvent('sched', 'open_ping', { result: 'sent', eid: String(event._id), guild: event.guildId });
    }
    return true;
  } catch (err) {
    console.error(`[scheduler] open ping of ${event._id} failed:`, err && err.message);
    logEvent('sched', 'open_ping', { result: 'failed', eid: String(event._id), guild: event.guildId, err });
    return false;
  }
}

module.exports = { buildOpenPing, buildUserOpenPing, sendOpenPing };
