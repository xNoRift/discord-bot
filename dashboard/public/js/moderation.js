/* global document, Dash */
'use strict';

const { apiFor, readForm, toast, escapeHtml, fmtDate, fmtRelative, icon } = Dash;

Dash.moduleForm('moderation', document.getElementById('modCfg'), {
  on: 'Das Moderations-Modul ist aktiv. Die Slash-Befehle /warn, /mute, /kick, /ban, /softban, /unban und /bans funktionieren.',
  off: 'Das Moderations-Modul ist deaktiviert. Die Slash-Befehle sind gesperrt, das Dashboard funktioniert weiter.',
})
  .catch((e) => toast(e.message, 'error'));

/* ---------------- Aktion gegen einen Nutzer ---------------- */

const actForm = document.getElementById('modActionForm');
const actStatus = document.getElementById('modActionStatus');
let pendingAct = 'timeout';

actForm.querySelectorAll('button[data-act]').forEach((b) => {
  b.addEventListener('click', () => { pendingAct = b.dataset.act; });
});

actForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const a = readForm(actForm);
  if (!a.userId) return toast('Bitte eine User-ID angeben.', 'error');

  if (pendingAct === 'kick' && !(await Dash.confirmModal(`Nutzer ${a.userId} wirklich kicken?`, { danger: true }))) return;

  actStatus.textContent = 'Wird ausgeführt…';
  try {
    const r = await apiFor('POST', '/moderation/action', {
      action: pendingAct,
      userId: a.userId,
      reason: a.reason,
      minutes: a.minutes,
    });
    toast(r.summary, 'success');
    actStatus.textContent = '✓ ' + r.summary;
  } catch (err) {
    toast(err.message, 'error');
    actStatus.textContent = err.message;
  }
});

/* ---------------- Banns ---------------- */

const banForm = document.getElementById('banForm');
const banStatus = document.getElementById('banStatus');
const banListEl = document.getElementById('banList');
const banSearch = document.getElementById('banSearch');
let banTab = 'active';
let pendingBan = 'ban';

const SOURCE = { command: 'Slash-Befehl', dashboard: 'Dashboard', warnlimit: 'Warnlimit', external: 'Über Discord', import: 'Importiert' };

function banBadge(b) {
  if (b.soft) return '<span class="badge badge--amber">Softban</span>';
  if (b.active) return b.expires_at ? '<span class="badge badge--amber">Zeitbann</span>' : '<span class="badge badge--red">Dauerhaft</span>';
  if (b.revoked_by === 'expired') return '<span class="badge badge--green">Abgelaufen</span>';
  return '<span class="badge badge--green">Aufgehoben</span>';
}

function banRow(b) {
  const who = b.moderator_tag || (b.moderator_id ? b.moderator_id : null);
  const meta = [
    `${icon('clock', 'icon--sm')} ${escapeHtml(fmtDate(b.created_at))}`,
    b.active && b.expires_at ? `⏳ endet ${escapeHtml(fmtRelative(b.expires_at))}` : '',
    !b.active && !b.soft && b.revoked_at ? `🔓 ${escapeHtml(fmtDate(b.revoked_at))}${b.revoked_by && !['expired', 'external', 'softban'].includes(b.revoked_by) ? ' von ' + escapeHtml(b.revoked_by) : ''}` : '',
    who ? `${icon('users', 'icon--sm')} ${escapeHtml(who)}` : '',
    escapeHtml(SOURCE[b.source] || b.source || ''),
  ].filter(Boolean);
  const actions = b.active
    ? `<button class="btn btn--sm" data-a="unban" data-id="${escapeHtml(b.user_id)}" data-tag="${escapeHtml(b.user_tag || b.user_id)}">Entbannen</button>
       <button class="btn btn--ghost btn--sm" data-a="edit" data-id="${escapeHtml(b.user_id)}">${icon('edit', 'icon--sm')} Dauer ändern</button>`
    : '';
  return `
  <div class="list-row">
    <div class="list-row__head">
      <span class="list-row__title">${escapeHtml(b.user_tag || 'Unbekannt')} <span class="muted">${escapeHtml(b.user_id)}</span></span>
      ${banBadge(b)}
      <span class="muted">#${b.id}</span>
    </div>
    <div class="list-row__meta"><span>${escapeHtml(b.reason || 'Kein Grund angegeben')}</span></div>
    <div class="list-row__meta">${meta.map((m) => `<span>${m}</span>`).join('')}</div>
    ${actions ? `<div class="list-row__actions">${actions}</div>` : ''}
  </div>`;
}

async function loadBans() {
  try {
    const r = await apiFor('GET', `/moderation/bans?status=${banTab}&q=${encodeURIComponent(banSearch.value.trim())}`);
    document.getElementById('banCount').textContent = `(${r.active})`;
    banListEl.innerHTML = r.list.length
      ? r.list.map(banRow).join('')
      : `<div class="empty">${icon('lock')}<b>${banTab === 'active' ? 'Keine aktiven Banns' : 'Noch kein Verlauf'}</b>${banSearch.value ? 'Nichts passt zur Suche.' : banTab === 'active' ? 'Bestehende Discord-Banns kannst du über „Mit Discord abgleichen“ übernehmen.' : ''}</div>`;
  } catch (e) {
    banListEl.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`;
  }
}

document.querySelectorAll('#banTabs .tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('#banTabs .tab').forEach((x) => x.classList.toggle('is-active', x === t));
  banTab = t.dataset.status;
  loadBans();
}));

let searchTimer = null;
banSearch.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadBans, 250);
});

banForm.querySelectorAll('button[data-act]').forEach((b) => b.addEventListener('click', () => { pendingBan = b.dataset.act; }));

banForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const a = readForm(banForm);
  const userId = String(a.userId || '').trim();
  if (!/^\d{5,25}$/.test(userId)) return toast('Bitte eine gültige User-ID angeben.', 'error');
  const soft = pendingBan === 'soft';
  const what = soft ? 'softbannen' : a.duration ? `für ${a.duration} bannen` : 'dauerhaft bannen';
  if (!(await Dash.confirmModal(`Nutzer ${userId} wirklich ${what}?`, { danger: true, confirmLabel: soft ? 'Softban' : 'Bannen' }))) return;
  banStatus.textContent = 'Wird ausgeführt…';
  try {
    const r = await apiFor('POST', '/moderation/bans', {
      userId, reason: a.reason, duration: a.duration || '', soft,
      deleteSeconds: a.deleteSeconds === '' || a.deleteSeconds == null ? undefined : a.deleteSeconds,
    });
    toast(r.summary, 'success');
    banStatus.textContent = '✓ ' + r.summary;
    banForm.querySelector('[name="userId"]').value = '';
    banForm.querySelector('[name="reason"]').value = '';
    loadBans();
  } catch (err) {
    toast(err.message, 'error');
    banStatus.textContent = err.message;
  }
});

banListEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-a]');
  if (!btn) return;
  const userId = btn.dataset.id;
  if (btn.dataset.a === 'unban') {
    const reason = await Dash.promptModal(`Grund für die Entbannung von ${btn.dataset.tag}`, { title: 'Entbannen', required: false, maxLength: 400, confirmLabel: 'Entbannen', placeholder: 'optional' });
    if (reason === null) return;
    try {
      const r = await apiFor('DELETE', `/moderation/bans/${userId}`, { reason });
      toast(r.summary, 'success');
    } catch (err) { toast(err.message, 'error'); }
    loadBans();
  } else if (btn.dataset.a === 'edit') {
    const duration = await Dash.promptModal('Neue Dauer ab jetzt', {
      title: 'Bann-Dauer ändern', required: false, maxLength: 20, confirmLabel: 'Speichern',
      placeholder: 'z. B. 3d – leer = dauerhaft', hint: 'Grund und Moderator bleiben erhalten.',
    });
    if (duration === null) return;
    try {
      const r = await apiFor('PATCH', `/moderation/bans/${userId}`, { duration });
      toast(r.summary, 'success');
    } catch (err) { toast(err.message, 'error'); }
    loadBans();
  }
});

document.getElementById('banSync').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const r = await apiFor('POST', '/moderation/bans/sync');
    toast(`Abgeglichen: ${r.total} Banns in Discord · ${r.imported} übernommen · ${r.closed} geschlossen`, 'success');
    loadBans();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

loadBans();

/* ---------------- Purge ---------------- */

const purgeForm = document.getElementById('modPurgeForm');
const purgeStatus = document.getElementById('modPurgeStatus');

purgeForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const a = readForm(purgeForm);
  if (!a.channelId) return toast('Bitte einen Kanal wählen.', 'error');
  if (!(await Dash.confirmModal(`Die letzten ${a.count || 10} Nachrichten löschen?`, { danger: true }))) return;

  purgeStatus.textContent = 'Wird gelöscht…';
  try {
    const r = await apiFor('POST', '/moderation/purge', { channelId: a.channelId, count: a.count, userId: a.userId });
    toast(`${r.deleted} Nachricht(en) gelöscht.`, 'success');
    purgeStatus.textContent = `✓ ${r.deleted} gelöscht`;
  } catch (err) {
    toast(err.message, 'error');
    purgeStatus.textContent = err.message;
  }
});
