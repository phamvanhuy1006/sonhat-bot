// The "registration is open" role ping: when the scheduler auto-posts a war message and the guild turned schedule.openPing on, ONE extra short
// message tags the member role (config.memberRoleId) so people tick their registration. Only that role is allowed to be mentioned; nothing
// here may fail the war post (the caller also catches). At most once per war: warService.claimOpenPing takes the right first.
const warService = require('../services/warService');
const { discordTs } = require('../utils/time');
const { logEvent } = require('../eventLog');

// -> the message payload. `roleIds` = the roles to tag (a single id is accepted too).
function buildOpenPing(event, roleIds) {
  const ids = [].concat(roleIds);
  const link = warService.messageLink(event);
  const title = String(event.title || '').replace(/[*_`~|>]/g, '').slice(0, 100);
  const content = `${ids.map((id) => `<@&${id}>`).join(' ')} 📢 Mở báo danh **${title}**\nBấm ✅ Tham gia hoặc ❌ Vắng ở bài trên, chốt ${discordTs(new Date(event.deadlineAt), 'R')}.${link ? `\n${link}` : ''}`;
  return { content, allowedMentions: { roles: ids } };
}

// The roles to tag: the ones allowed to register for this kind, else the member role.
function openPingRoleIds(config, event) {
  const eligible = warService.eligibleRoleIdsOf(config, event);
  if (eligible.length) return eligible;
  return config && config.memberRoleId ? [config.memberRoleId] : [];
}

// -> true when the ping went out. `event` = the posted war (channelId / messageId set).
async function sendOpenPing(client, config, event) {
  const roleIds = openPingRoleIds(config, event);
  if (!config || !config.schedule || !config.schedule.openPing || !roleIds.length || !event) return false;
  try {
    if (!(await warService.claimOpenPing(event._id))) return false; // already pinged (a retry / restart)
    const channel = await client.channels.fetch(event.channelId || warService.announceChannelOf(config, event));
    await channel.send(buildOpenPing(event, roleIds));
    logEvent('sched', 'open_ping', { result: 'sent', eid: String(event._id), guild: event.guildId });
    return true;
  } catch (err) {
    console.error(`[scheduler] open ping of ${event._id} failed:`, err && err.message);
    logEvent('sched', 'open_ping', { result: 'failed', eid: String(event._id), guild: event.guildId, err });
    return false;
  }
}

module.exports = { buildOpenPing, sendOpenPing };
