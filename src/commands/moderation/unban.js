'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const moduleSettings = require('../../database/models/moduleSettings');
const modBans = require('../../database/models/modBans');
const banService = require('../../services/banService');
const { L } = require('../../utils/i18n');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('unban')
    .setDescription('Hebt den Bann eines Nutzers auf.')
    .setDMPermission(false)
    .addStringOption((o) => o.setName('nutzer').setDescription('Gebannter Nutzer (Name oder User-ID)').setRequired(true).setAutocomplete(true).setMaxLength(40))
    .addStringOption((o) => o.setName('grund').setDescription('Grund').setMaxLength(400)),

  /** Vorschläge aus der Ban-Liste (Name, ID oder Grund). */
  async autocomplete(interaction) {
    const q = String(interaction.options.getFocused() || '').trim();
    const rows = modBans.listActive(interaction.guildId, { q, limit: 25 });
    await interaction.respond(rows.map((r) => ({
      name: `${r.user_tag || r.user_id} (${r.user_id})${r.reason ? ` – ${r.reason}` : ''}`.slice(0, 100),
      value: r.user_id,
    }))).catch(() => null);
  },

  async execute(interaction) {
    const cfg = moduleSettings.get(interaction.guildId, 'moderation');
    const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!cfg.enabled) return reply(L('Das Moderations-Modul ist auf diesem Server nicht aktiviert.', 'The moderation module is not enabled on this server.'));
    if (!banService.canUnban(interaction.member, cfg)) return reply(L('Dafür hast du keine Berechtigung.', 'You do not have permission to do that.'));
    const raw = interaction.options.getString('nutzer').trim();
    const userId = (raw.match(/\d{5,25}/) || [])[0];
    if (!userId) return reply(L('Bitte einen gebannten Nutzer aus der Liste wählen oder eine User-ID angeben.', 'Please pick a banned user from the list or enter a user ID.'));
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const r = await banService.unban(interaction.guild, {
        userId,
        reason: interaction.options.getString('grund') || '',
        actor: { id: interaction.user.id, tag: interaction.user.tag },
        source: 'command',
      });
      return interaction.editReply(`🔓 ${r.summary}`);
    } catch (err) {
      return interaction.editReply(`❌ ${err.message}`);
    }
  },
};
