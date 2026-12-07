// Horde — panneau latéral HoroChrome : conversation avec l'agent, espace de travail,
// réglages, arrêt d'urgence.

const $ = (id) => document.getElementById(id);
const log = $('log');
const statusEl = $('status');
const wsEl = $('ws');

const STATUS_TEXT = {
  idle: 'Prêt. Horde travaillera dans son propre groupe d’onglets, tu navigues en parallèle.',
  run: (n) => `Horde agit… (étape ${n})`,
  think: (n) => `Horde réfléchit… (étape ${n})`,
  done: 'Tâche terminée ✔',
  stopped: 'Arrêté.',
  error: 'Une erreur est survenue — voir le journal.'
};

function setStatus(status, step) {
  statusEl.className = 'status ' + status;
  const t = STATUS_TEXT[status];
  statusEl.textContent = typeof t === 'function' ? t(step || 1) : (t || '');
  $('btn-stop').classList.toggle('hidden', status === 'idle' || status === 'done' || status === 'error' || status === 'stopped');
  $('btn-send').classList.toggle('hidden', !(status === 'idle' || status === 'done' || status === 'error' || status === 'stopped'));
}

function addMsg(kind, text) {
  const d = document.createElement('div');
  d.className = 'msg ' + kind;
  d.textContent = text;
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
}

function renderWorkspace(tabs) {
  wsEl.innerHTML = '';
  if (!tabs || !tabs.length) { wsEl.classList.add('hidden'); return; }
  wsEl.classList.remove('hidden');
  const label = document.createElement('span');
  label.className = 'ws-label';
  label.textContent = '🐴 Espace de Horde';
  wsEl.appendChild(label);
  for (const t of tabs) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.title = t.url || t.title;
    chip.textContent = t.title || 'onglet';
    chip.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'horo_focus', tabId: t.id }));
    wsEl.appendChild(chip);
  }
}

async function loadModels() {
  const sel = $('sel-model');
  sel.innerHTML = '<option>chargement…</option>';
  const r = await chrome.runtime.sendMessage({ type: 'horo_models' });
  sel.innerHTML = '';
  for (const m of r.models) {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = m.split('/').pop();
    sel.appendChild(o);
  }
  const r2 = await chrome.runtime.sendMessage({ type: 'horo_settings' });
  if (r2.settings.model && [...sel.options].some(o => o.value === r2.settings.model)) sel.value = r2.settings.model;
  $('in-key').placeholder = r2.settings.key === '0000000000' ? '0000000000 (anonyme)' : 'clé enregistrée';
  $('in-badges').checked = !!r2.settings.showBadges;
}

// ---------- événements ----------

$('btn-send').addEventListener('click', send);
$('in').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});

async function send() {
  const text = $('in').value.trim();
  if (!text) return;
  $('in').value = '';
  addMsg('user', text);
  const r = await chrome.runtime.sendMessage({ type: 'horo_start', text });
  if (!r.ok) addMsg('error', r.err);
}

$('btn-claim').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'horo_claim' });
  if (!r.ok) { addMsg('error', r.err); return; }
  addMsg('done', 'Onglet confié à Horde : décris ce qu\'il doit faire dessus.');
});

$('btn-stop').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'horo_stop' }));

$('btn-clear').addEventListener('click', () => { log.innerHTML = ''; setStatus('idle'); });

$('btn-settings').addEventListener('click', () => {
  $('settings').classList.toggle('hidden');
  if (!$('settings').classList.contains('hidden') && !$('sel-model').options.length) loadModels();
});

$('btn-save').addEventListener('click', async () => {
  const msg = { type: 'horo_settings', model: $('sel-model').value, showBadges: $('in-badges').checked };
  if ($('in-key').value.trim()) msg.key = $('in-key').value.trim();
  const r = await chrome.runtime.sendMessage(msg);
  if (r.ok) {
    $('in-key').value = '';
    $('in-key').placeholder = msg.key ? 'clé enregistrée' : '0000000000 (anonyme)';
    addMsg('done', 'Réglages enregistrés.');
    $('settings').classList.add('hidden');
  }
});

// ---------- mises à jour du service worker ----------

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'horo_update') return;
  if (msg.event === 'log') addMsg(msg.kind, msg.text);
  if (msg.event === 'status') setStatus(msg.status, msg.step);
  if (msg.event === 'workspace') renderWorkspace(msg.tabs);
});

loadModels();
