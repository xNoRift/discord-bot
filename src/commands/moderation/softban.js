'use strict';

const { makeModCommand, withReason } = require('../../utils/modCommand');
const banService = require('../../services/banService');

module.exports = makeModCommand({
  name: 'softban',
  description: 'Entfernt ein Mitglied und löscht seine Nachrichten (bannen + sofort entbannen).',
  needs: 'ban',
  extra: withReason,
  async run({ interaction, user, reason }) {
    const r = await banService.ban(interaction.guild, {
      userId: user.id,
      reason,
      soft: true,
      actor: { id: interaction.user.id, tag: interaction.user.tag, member: interaction.member },
      source: 'command',
    });
    return `👢 ${r.summary}`;
  },
});
