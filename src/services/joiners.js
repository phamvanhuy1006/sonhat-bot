// Who signed up for a war, and the Tuyến Khiên groups among them. Read-only on the main database; the 📋 Dữ liệu đăng ký
// file (bot/interactions/regExport) is the only caller.
const db = require('../db');
const linkService = require('./linkService');
const { classFromRoles } = require('./registrationService');
const { memberInfo } = require('./rosterService');

// THE joiner list of a war (everything the board shows about a person): the 'join' and 'reserve' registrations in
// sign-up order -> [{ id (Discord id), name (current Discord display name, else in-game name, else the id),
// discordName, linked, gameClass, className (the member's class — Discord role / saved class synced on
// discord_members — else the class chosen at registration), rolePref, links (declared Tuyến Khiên partners),
// reserve (true for the 🪑 Dự bị list), createdAt }].
async function listJoiners(warId) {
  if (!db.isId(String(warId))) return [];
  const rows = await db.q(
    `select m.discord_id as id, m.display_name as "discordName", coalesce(m.class_name, r.class_name) as "className", m.mission_pref as "rolePref", r.created_at as "createdAt",
            m.tk_partners as links, g.name as "gameName", g.class_name as "gameClass", r.status
       from registrations r join discord_members m on m.id = r.member_id
       left join character_links l on l.member_id = m.id
       left join game_characters g on g.id = l.character_id
      where r.war_id = $1 and r.status in ('join', 'reserve') order by r.created_at, m.discord_id`,
    [String(warId)]
  );
  return rows.map(({ status, ...r }) => ({
    ...r,
    name: r.discordName || r.gameName || r.id,
    discordName: r.discordName || '',
    linked: Boolean(r.gameName),
    links: r.links || [],
    reserve: status === 'reserve',
  }));
}

// The export follows the CURRENT Discord profile: for a member still in the cache, their live display name and current
// class role win over the stored copies (which only catch up on the next sync).
function withLiveDiscord(joiners, guild, config) {
  const cache = guild && guild.members && guild.members.cache;
  if (!cache || typeof cache.get !== 'function') return joiners;
  const classes = (config && config.classes) || [];
  return joiners.map((j) => {
    const member = cache.get(String(j.id));
    if (!member || !member.user) return j;
    const info = memberInfo(member);
    const name = info.name || '';
    const roleClass = classFromRoles(info.roleNames, classes);
    return { ...j, name: name || j.name, discordName: name || j.discordName, className: roleClass || j.className };
  });
}

// Tuyến Khiên groups among these joiners: [[id]] of people linked (either one declared the link), 2 or more each.
const linkGroupsOf = (joiners) => linkService.buildGroups(joiners.map((j) => ({ discordId: j.id, links: j.links })), joiners.map((j) => j.id));

module.exports = { listJoiners, linkGroupsOf, withLiveDiscord };
