'use strict';

const banService = require('../services/banService');
const logger = require('../utils/logger');

/** Banns direkt über Discord (nicht über den Bot) in den Ban-Verlauf übernehmen. */
module.exports = {
  name: 'guildBanAdd',
  async execute(ban) {
    await banService.onGuildBanAdd(ban).catch((err) => logger.error('[guildBanAdd]', err.message));
  },
};
