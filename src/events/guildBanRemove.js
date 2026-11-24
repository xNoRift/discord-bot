'use strict';

const banService = require('../services/banService');
const logger = require('../utils/logger');

/** Entbannungen direkt über Discord im Ban-Verlauf schließen. */
module.exports = {
  name: 'guildBanRemove',
  async execute(ban) {
    await banService.onGuildBanRemove(ban).catch((err) => logger.error('[guildBanRemove]', err.message));
  },
};
