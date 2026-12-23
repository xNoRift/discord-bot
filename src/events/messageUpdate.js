'use strict';

const protectionService = require('../services/protectionService');
const logger = require('../utils/logger');

/** Bearbeitete Nachrichten: Einladungs-/Link-Filter erneut anwenden (sonst per „Bearbeiten“ umgehbar). */
module.exports = {
  name: 'messageUpdate',
  async execute(oldMessage, newMessage) {
    if (!newMessage.guildId || !protectionService.filtersActive(newMessage.guildId)) return;
    if (!oldMessage.partial && oldMessage.content === newMessage.content) return; // nur Link-Vorschau o. Ä.
    try {
      const message = newMessage.partial ? await newMessage.fetch() : newMessage;
      if (message.author?.bot || !message.inGuild()) return;
      await protectionService.onMessage(message, { edited: true });
    } catch (err) {
      logger.warn('[messageUpdate] Guild Protection:', err.message);
    }
  },
};
