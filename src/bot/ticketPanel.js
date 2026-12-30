// The persistent public ticket panel "🎁 Kênh hỗ trợ & nhận thưởng" (see persistentPanel.js). Its ids live in GuildConfig
// (ticketPanelChannelId / ticketPanelMessageId); without ticketChannelId it is posted in the announce channel.
const { buildTicketBoard } = require('./ui/tickets');
const { postOrUpdatePanel } = require('./persistentPanel');

// -> { action: 'edited' | 'posted', channelId, messageId }. Throws when the chosen channel cannot be used.
const postOrUpdateTicketPanel = (client, config) =>
  postOrUpdatePanel(client, config, {
    tag: 'ticket',
    channelId: config.ticketChannelId || config.announceChannelId || null,
    channelKey: 'ticketPanelChannelId',
    messageKey: 'ticketPanelMessageId',
    build: () => buildTicketBoard(),
  });

module.exports = { postOrUpdateTicketPanel };
