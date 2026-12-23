'use strict';

const autoRoleService = require('../services/autoRoleService');
const welcomeService = require('../services/welcomeService');
const protectionService = require('../services/protectionService');
const twitchSubService = require('../services/twitchSubService');
const logger = require('../utils/logger');

module.exports = {
  name: 'guildMemberAdd',
  async execute(member) {
    try {
      if (await protectionService.onMemberJoin(member)) return; // gekickt -> keine Rollen, keine Begrüßung
    } catch (err) {
      logger.error('[guildMemberAdd] Guild Protection:', err.message);
    }

    try {
      await autoRoleService.applyOnJoin(member);
    } catch (err) {
      logger.error('[guildMemberAdd] Auto-Rolle:', err.message);
    }

    twitchSubService.onMemberJoin(member).catch((err) => logger.error('[guildMemberAdd] Twitch-Sub-Rollen:', err.message));

    // Bei aktivem Membership-Screening ist das Mitglied noch "pending" –
    // dann übernimmt guildMemberUpdate die Willkommensnachricht.
    if (member.pending) return;
    try {
      await welcomeService.sendJoin(member);
    } catch (err) {
      logger.error('[guildMemberAdd] Willkommen:', err.message);
    }
  },
};
