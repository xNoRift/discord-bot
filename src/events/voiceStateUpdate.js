'use strict';

const tempVoiceService = require('../services/tempVoiceService');
const musicService = require('../services/musicService');
const levelService = require('../services/levelService');
const voiceSupportService = require('../services/voiceSupportService');
const logger = require('../utils/logger');
const { L } = require('../utils/i18n');

module.exports = {
  name: 'voiceStateUpdate',
  async execute(oldState, newState, client) {
    // Musik: Der Bot selbst wurde aus dem Kanal entfernt (gekickt) oder in einen anderen
    // Kanal verschoben -> NICHT folgen/wieder verbinden, sondern komplett verlassen.
    try {
      if (newState.id === client.user.id) {
        const guild = newState.guild || oldState.guild;
        const session = musicService.getSession(guild.id);
        if (session) {
          if (!newState.channelId) {
            session.destroy(L('🚪 Ich wurde aus dem Sprachkanal entfernt.', '🚪 I was removed from the voice channel.'));
          } else if (oldState.channelId && newState.channelId !== oldState.channelId && newState.channelId !== session.voiceChannelId) {
            // (Wechsel per /play oder /join in einen anderen Kanal ist gewollt – da steht der neue Kanal schon in der Session)
            session.destroy(L('🚪 Ich wurde in einen anderen Kanal verschoben – ich verlasse ihn wieder.', '🚪 I was moved to another channel – leaving it again.'));
          }
        }
      }
    } catch (err) {
      logger.warn('[voiceStateUpdate] Musik (Kick/Move):', err.message);
    }

    try {
      await tempVoiceService.onVoiceUpdate(oldState, newState);
    } catch (err) {
      logger.error('[voiceStateUpdate] Temp-Voice:', err.message);
    }

    try {
      await voiceSupportService.onVoice(oldState, newState);
    } catch (err) {
      logger.warn('[voiceStateUpdate] Voice-Support:', err.message);
    }

    try {
      await levelService.onVoice(oldState, newState);
    } catch (err) {
      logger.warn('[voiceStateUpdate] Level:', err.message);
    }

    // Musik: wenn der Bot mit niemandem mehr im Sprachkanal ist -> verlassen.
    try {
      const guild = newState.guild || oldState.guild;
      const session = musicService.getSession(guild.id);
      if (session && session.voiceChannelId) {
        const vc = guild.channels.cache.get(session.voiceChannelId);
        const humans = vc ? vc.members.filter((m) => !m.user.bot).size : 0;
        if (humans === 0) {
          setTimeout(() => {
            const s = musicService.getSession(guild.id);
            const c = s && guild.channels.cache.get(s.voiceChannelId);
            if (s && (!c || c.members.filter((m) => !m.user.bot).size === 0)) {
              s.destroy(L('👋 Niemand mehr im Sprachkanal – ich verlasse ihn.', '👋 Nobody left in the voice channel – leaving.'));
            }
          }, 20000);
        }
      }
    } catch (err) {
      logger.warn('[voiceStateUpdate] Musik:', err.message);
    }
  },
};
