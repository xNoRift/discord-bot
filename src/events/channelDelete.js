'use strict';

const ticketsModel = require('../database/models/tickets');
const tempVoice = require('../database/models/tempVoice');
const ticketService = require('../services/ticketService');
const logger = require('../utils/logger');

/** Kanal wurde in Discord gelöscht: zugehöriges Ticket bzw. Temp-Voice-Eintrag abschließen. */
module.exports = {
  name: 'channelDelete',
  async execute(channel) {
    if (!channel.guild) return;
    try {
      if (tempVoice.isTemp(channel.id)) tempVoice.remove(channel.id);
      const ticket = ticketsModel.getByChannel(channel.id);
      if (ticket) await ticketService.handleChannelGone(channel.guild, ticket);
    } catch (err) {
      logger.error('[channelDelete]', err.message);
    }
  },
};
