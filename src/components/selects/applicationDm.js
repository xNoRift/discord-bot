'use strict';

const { MessageFlags } = require('discord.js');
const embeds = require('../../utils/embeds');
const appModel = require('../../database/models/applications');
const flow = require('../../services/applicationFlowService');
const { L, runFor } = require('../../utils/i18n');

/** Auswahlmenü "app:dmsel:<sessionId>:<step>" in der DM – Antwort auf eine Auswahl-Frage. */
module.exports = {
  prefix: 'app:dmsel',
  async execute(interaction) {
    const [, , sessionId, step] = interaction.customId.split(':');
    const session = appModel.getSession(Number.parseInt(sessionId, 10));
    if (!session || session.user_id !== interaction.user.id || session.step !== Number.parseInt(step, 10)) {
      return interaction.reply({ embeds: [embeds.warning(undefined, L('Diese Frage ist nicht mehr aktuell.', 'This question is no longer current.'))], flags: MessageFlags.Ephemeral });
    }
    await runFor(session.guild_id, () => this.answer(interaction, session)); // DM: Sprache des Servers
  },

  async answer(interaction, session) {
    const q = appModel.listQuestions(session.type_id)[session.step];
    const value = q?.options[Number.parseInt(interaction.values[0], 10)];
    if (!value) return interaction.reply({ embeds: [embeds.error(undefined, L('Ungültige Auswahl.', 'Invalid choice.'))], flags: MessageFlags.Ephemeral });

    await interaction.update({ components: [] }); // Menü sperren
    await flow.acceptAnswer(interaction.user, session, value);
  },
};
