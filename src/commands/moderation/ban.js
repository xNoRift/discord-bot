'use strict';

const { makeModCommand, withReason } = require('../../utils/modCommand');
const banService = require('../../services/banService');
const { L } = require('../../utils/i18n');

const DELETE_CHOICES = [
  ['Nichts löschen', 0],
  ['Letzte Stunde', 3600],
  ['Letzte 6 Stunden', 21600],
  ['Letzte 12 Stunden', 43200],
  ['Letzte 24 Stunden', 86400],
  ['Letzte 3 Tage', 259200],
  ['Letzte 7 Tage', 604800],
];
const DELETE_EN = ['Delete nothing', 'Last hour', 'Last 6 hours', 'Last 12 hours', 'Last 24 hours', 'Last 3 days', 'Last 7 days'];

module.exports = makeModCommand({
  name: 'ban',
  description: 'Bannt ein Mitglied vom Server – dauerhaft oder auf Zeit.',
  needs: 'ban',
  extra: (b) => withReason(b)
    .addStringOption((o) => o.setName('dauer').setDescription('Dauer, z. B. 30m, 12h, 7d, 2w – leer = dauerhaft').setMaxLength(20))
    .addIntegerOption((o) => o
      .setName('nachrichten')
      .setDescription('Nachrichten des Nutzers löschen')
      .addChoices(...DELETE_CHOICES.map(([name, value], i) => ({ name: DELETE_EN[i], name_localizations: { de: name }, value })))),
  async run({ interaction, user, reason }) {
    const r = await banService.ban(interaction.guild, {
      userId: user.id,
      reason,
      duration: interaction.options.getString('dauer') ?? undefined,
      deleteSeconds: interaction.options.getInteger('nachrichten') ?? undefined,
      actor: { id: interaction.user.id, tag: interaction.user.tag, member: interaction.member },
      source: 'command',
    });
    const dm = r.dmSent ? '' : `\n-# ${L('Keine DM zugestellt (DMs aus oder nicht auf dem Server).', 'No DM delivered (DMs closed or not on the server).')}`;
    return `🔨 ${r.summary}${r.ban ? ` · Case #${r.ban.id}` : ''}${dm}`;
  },
});
