'use strict';

const { SlashCommandBuilder, MessageFlags, EmbedBuilder } = require('discord.js');
const config = require('../../../config/config');
const moduleSettings = require('../../database/models/moduleSettings');
const modBans = require('../../database/models/modBans');
const moderationService = require('../../services/moderationService');
const banService = require('../../services/banService');
const { L } = require('../../utils/i18n');

const t = (ms, s = 'R') => `<t:${Math.floor(ms / 1000)}:${s}>`;

function line(r) {
  const until = r.expires_at ? `⏳ ${L('bis', 'until')} ${t(r.expires_at)}` : `♾️ ${L('dauerhaft', 'permanent')}`;
  return `**#${r.id}** <@${r.user_id}> \`${r.user_tag || r.user_id}\` · ${until}\n-# ${(r.reason || L('Kein Grund', 'No reason')).slice(0, 90)}`;
}

function status(r) {
  if (r.soft) return '👢 Softban';
  if (r.active) return r.expires_at ? `⏳ ${L('aktiv bis', 'active until')} ${t(r.expires_at)}` : `🔨 ${L('aktiv (dauerhaft)', 'active (permanent)')}`;
  if (r.revoked_by === 'expired') return `⌛ ${L('abgelaufen', 'expired')} ${t(r.revoked_at)}`;
  return `🔓 ${L('aufgehoben', 'lifted')} ${r.revoked_at ? t(r.revoked_at) : ''}${r.revoked_by && r.revoked_by !== 'external' ? ` (${r.revoked_by})` : ''}`;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('bans')
    .setDescription('Ban-Liste und Ban-Verlauf.')
    .setDMPermission(false)
    .addSubcommand((s) => s
      .setName('liste')
      .setDescription('Zeigt alle aktiven Banns.')
      .addStringOption((o) => o.setName('suche').setDescription('Nach Name, ID oder Grund filtern').setMaxLength(50))
      .addIntegerOption((o) => o.setName('seite').setDescription('Seite').setMinValue(1)))
    .addSubcommand((s) => s
      .setName('info')
      .setDescription('Zeigt Bann-Status und Verlauf eines Nutzers.')
      .addUserOption((o) => o.setName('nutzer').setDescription('Betroffenes Mitglied').setRequired(true))),

  async execute(interaction) {
    const cfg = moduleSettings.get(interaction.guildId, 'moderation');
    const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!cfg.enabled) return reply(L('Das Moderations-Modul ist auf diesem Server nicht aktiviert.', 'The moderation module is not enabled on this server.'));
    if (!moderationService.canUse(interaction.member, 'ban', cfg) && !banService.canUnban(interaction.member, cfg)) {
      return reply(L('Dafür hast du keine Berechtigung.', 'You do not have permission to do that.'));
    }

    const embed = new EmbedBuilder().setColor(config.branding.danger);

    if (interaction.options.getSubcommand() === 'info') {
      const user = interaction.options.getUser('nutzer');
      const { active, history } = banService.info(interaction.guildId, user.id);
      const discordBan = await interaction.guild.bans.fetch({ user: user.id, force: true }).catch(() => null);
      embed
        .setTitle(L('Bann-Info: {user}', 'Ban info: {user}', { user: user.tag }))
        .setThumbnail(user.displayAvatarURL())
        .addFields({
          name: L('Status', 'Status'),
          value: discordBan
            ? (active ? status(active) : `🔨 ${L('gebannt (nicht über den Bot)', 'banned (not via the bot)')}`)
            : `✅ ${L('nicht gebannt', 'not banned')}`,
        });
      if (active) {
        embed.addFields(
          { name: L('Grund', 'Reason'), value: (active.reason || '—').slice(0, 1024) },
          { name: L('Von', 'From'), value: active.moderator_id ? `<@${active.moderator_id}>` : active.moderator_tag || '—', inline: true },
          { name: L('Seit', 'Since'), value: t(active.created_at, 'f'), inline: true },
          { name: 'Case', value: `#${active.id}`, inline: true },
        );
      }
      if (history.length) {
        embed.addFields({
          name: L('Verlauf ({n})', 'History ({n})', { n: history.length }),
          value: history.slice(0, 10).map((r) => `**#${r.id}** ${t(r.created_at, 'd')} · ${status(r)}\n-# ${(r.reason || '—').slice(0, 80)}`).join('\n').slice(0, 1024),
        });
      }
      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    const rows = modBans.listActive(interaction.guildId, { q: interaction.options.getString('suche') || '', limit: 5000 });
    const per = 10;
    const pages = Math.max(1, Math.ceil(rows.length / per));
    const page = Math.min(pages, interaction.options.getInteger('seite') || 1);
    const slice = rows.slice((page - 1) * per, page * per);
    embed
      .setTitle(L('🔨 Aktive Banns ({n})', '🔨 Active bans ({n})', { n: rows.length }))
      .setDescription(slice.length ? slice.map(line).join('\n') : L('Keine aktiven Banns gefunden.', 'No active bans found.'))
      .setFooter({ text: `${L('Seite', 'Page')} ${page}/${pages}` });
    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
