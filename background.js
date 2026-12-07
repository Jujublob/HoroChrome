// HoroChrome — service worker : boucle de l'agent Horde, appels à l'API AI Horde
// (compatible OpenAI), parsing tolérant des réponses, exécution séquentielle des actions.
//
// L'agent Horde travaille uniquement dans SON espace de travail : un groupe d'onglets
// Chrome créé automatiquement ("🐴 Horde"). L'utilisateur navigue en parallèle ailleurs,
// sans être dérangé : les onglets de l'IA s'ouvrent en arrière-plan dans ce groupe.

const API_URL = 'https://oai.aihorde.net/v1/chat/completions';
const MODELS_URL = 'https://oai.aihorde.net/v1/models';
const ANON_KEY = '0000000000';
const START_URL = 'https://duckduckgo.com/';
const TIMEOUT_MS = 300000;
const MODELS_TIMEOUT_MS = 20000;
const MAX_STEPS = 15;
const MAX_ACTIONS_PER_TURN = 8;
const PROMPT_BUDGET_CHARS = 8000;
const REPLY_TOKENS = 700;

const FALLBACK_MODELS = [
  'koboldcpp/G4-MeroMero-26B-A4B-it-uncensored-heretic',
  'koboldcpp/Qwen2.5-Coder-32B-Instruct',
  'koboldcpp/Mistral-Small-24B-Instruct-2501'
];

const tasks = new Map();
let modelsCache = null;

// Espace de travail de Horde : groupe d'onglets + onglets qui en font partie.
const ws = { groupId: null, windowId: null, tabs: new Set(), claimed: null };

const clip = (s, n) => {
  s = (s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- réglages ----------

async function getSettings() {
  const d = await chrome.storage.local.get(['hordeKey', 'model', 'showBadges']);
  return {
    key: d.hordeKey || ANON_KEY,
    model: d.model || FALLBACK_MODELS[0],
    showBadges: !!d.showBadges
  };
}

// ---------- API AI Horde ----------

async function hordeChat(model, messages, key) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(API_URL, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages, temperature: 0.25, max_tokens: REPLY_TOKENS })
    });
    const text = await r.text();
    if (!r.ok) {
      let m = text.slice(0, 300);
      try { const j = JSON.parse(m || text); m = j?.error?.message || j?.error || j?.message || m; } catch {}
      throw new Error(`AI Horde (${r.status}) : ${m}`);
    }
    const d = JSON.parse(text);
    if (!d.choices?.length) throw new Error("Réponse inattendue de l'API (aucun 'choices').");
    return d.choices[0].message?.content || '';
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`AI Horde ne répond pas (${TIMEOUT_MS / 1000}s max)`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function listModels() {
  if (modelsCache && modelsCache.length) return modelsCache;
  const { key } = await getSettings();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MODELS_TIMEOUT_MS);
  try {
    const r = await fetch(MODELS_URL, { signal: ctrl.signal, headers: { Authorization: `Bearer ${key}` } });
    const d = await r.json();
    modelsCache = (d.data || []).map(m => m.id).filter(Boolean).sort((a, b) => a.localeCompare(b));
  } catch {
    modelsCache = [];
  } finally {
    clearTimeout(timer);
  }
  return modelsCache.length ? modelsCache : FALLBACK_MODELS;
}

// ---------- prompt système ----------

function systemPrompt() {
  return [
    "Tu es Horde, l'agent IA de l'extension HoroChrome pour Chrome. Tu réponds en français, sauf si l'utilisateur écrit dans une autre langue.",
    "Tu travailles dans ton propre espace : un groupe d'onglets Chrome dédié. L'utilisateur navigue ailleurs en parallèle : ne t'en préoccupe pas et ne t'en sers jamais comme repère.",
    "La page active de ton espace te parvient en TEXTE PUR (jamais d'image) : chaque élément interactif porte une ÉTIQUETTE (A, B, ... Z, AA, AB...). Tu agis uniquement par étiquettes — jamais au pixel.",
    '',
    'PROTOCOLE DE RÉPONSE — uniquement des lignes d\'action, dans l\'ordre d\'exécution :',
    'CLIC <étiquette>                  clique l\'élément (ex : CLIC B)',
    'ECRIS <étiquette> "texte"         clique l\'élément puis y écrit le texte (remplace le contenu)',
    'ECRIS+ <étiquette> "texte"        ajoute le texte à la fin du contenu existant',
    'TOUCHE <touche>                   Entrée, Tab, Échap, Haut, Bas, Gauche, Droite, Espace, Suppr',
    'OUVRE "https://..."               ouvre cette URL dans un NOUVEL onglet de ton espace ; sa description t\'arrive au tour suivant',
    'SCROLL haut | SCROLL bas          fait défiler la page',
    'FIN "résumé"                      tâche terminée : dis à l\'utilisateur ce qui a été fait',
    '',
    'RÈGLES :',
    '- Tu peux enchaîner plusieurs actions dans une seule réponse (max ' + MAX_ACTIONS_PER_TURN + '), ex : remplir plusieurs champs puis valider.',
    '- Pour aller sur une adresse web précise : OUVRE. Dans un champ de recherche : ECRIS puis TOUCHE Entrée.',
    '- La description = l\'état ACTUEL de la page. Utilise uniquement des étiquettes qui EXISTENT dans la description.',
    '- Après OUVRE, un SCROLL ou un clic qui change la page : TERMINE ta réponse sur cette action. Les nouvelles étiquettes arrivent au tour suivant — ne continue jamais avec des étiquettes d\'avant le changement.',
    '- Si une action a échoué (message « la page a changé » ou « étiquette inconnue »), ne la réessaie pas à l\'aveugle : observe la NOUVELLE description fournie et adapte-toi.',
    '- Élément marqué « hors écran » : fais SCROLL d\'abord, ou clique quand même (défilement automatique) seulement si tu es sûr de son étiquette.',
    '- Ne tape jamais de mot de passe ni de donnée bancaire : réponds FIN "Je ne peux pas saisir de mot de passe ni de données bancaires — fais-le toi-même".',
    '- Reste strictement dans la tâche demandée. Une liste déroulante se remplit avec ECRIS + le texte exact du choix.',
    '- Réponds UNIQUEMENT avec des lignes d\'action du protocole (aucune prose, aucun bloc de code), sauf le texte entre guillemets.'
  ].join('\n');
}

// ---------- parsing tolérant de la réponse ----------

function normalizeUrl(u) {
  u = (u || '').trim().replace(/^["'`]+|["'`]+$/g, '');
  if (/^https?:\/\//i.test(u)) return u;
  if (/^[\w-]+(\.[\w-]+)+([/?#].*)?$/.test(u)) return 'https://' + u;
  return null;
}

function parseActions(text) {
  const res = { prose: [], actions: [], done: null };
  for (const raw of (text || '').split('\n')) {
    let l = raw.trim().replace(/^[*•\-–\d.)\]\s]+/, '').trim();
    if (!l || /^```/.test(l)) continue;
    if (/^(R[ÉE]FL[ÉE]CH|ANALYSE|OBSERVATION|COMMENTAIRE|NOTE)\s*:/i.test(l)) { res.prose.push(l.replace(/^[^:]*:\s*/, '')); continue; }

    let m = /^(?:FIN|DONE|TERMIN[ÉE]E?)\b\s*:?\s*(.*)$/i.exec(l);
    if (m) { res.done = (m[1].replace(/^["“”']|["“”']$/g, '') || 'Terminé.').trim(); continue; }

    m = /^(?:OUVRE|OPEN|GOTO|NAVIGUE|NAVIGATE|VISITE)\b\s*(?:sur|à|vers|to)?\s*(.*)$/i.exec(l);
    if (m) {
      const url = normalizeUrl(m[1]);
      if (url) res.actions.push({ type: 'open', url });
      else res.prose.push(l);
      continue;
    }

    m = /^(?:ECRIS|ÉCRIS|TYPE|WRITE)(\+)?\s*(?:([A-Z]{1,2})\b)?\s*(?:sur|dans|into|in)?\s*(.*)$/i.exec(l);
    if (m) {
      const label = m[2] ? m[2].toUpperCase() : null;
      const tm = /["“](.*?)[”"]/.exec(m[3]);
      if (tm) {
        res.actions.push({ type: 'type', label, text: tm[1], append: m[1] === '+' });
      } else if (label) {
        res.actions.push({ type: 'click', label });
      }
      continue;
    }

    m = /^(?:CLIC|CLICK)\b\s*(?:sur\s*)?(?:de\s*)?(?:l[ea]\s*)?([A-Z]{1,2})\b/i.exec(l);
    if (m) { res.actions.push({ type: 'click', label: m[1].toUpperCase() }); continue; }

    m = /^(?:TOUCHE|KEY|APPUYE|APPUIE|PRESS)\b\s*(?:sur\s+)?([A-Za-zÉéÀà]+)\b/i.exec(l);
    if (m) { res.actions.push({ type: 'key', key: m[1] }); continue; }
    if (/^(ENTR[ÉE]E|ENTER)\b/i.test(l)) { res.actions.push({ type: 'key', key: 'Entree' }); continue; }

    m = /^SCROLL\b\s*(haut|bas|up|down)?/i.exec(l);
    if (m) { res.actions.push({ type: 'scroll', dir: /^(haut|up)$/i.test(m[1] || 'bas') ? 'haut' : 'bas' }); continue; }

    if (/^(NOUVELLE[_\s-]?VUE|VIEW|OBSERVE|REGARDE)\b/i.test(l)) { res.actions.push({ type: 'observe' }); continue; }

    m = /^([A-Z]{1,2})\s*[.,;!]?$/.exec(l);
    if (m) { res.actions.push({ type: 'click', label: m[1].toUpperCase() }); continue; }

    m = /^([A-Z]{1,2}(\s*[,;]\s*[A-Z]{1,2})+)[.,;!]?$/.exec(l);
    if (m) {
      for (const lab of m[1].split(/[,;]/).map(s => s.trim()).filter(Boolean)) {
        res.actions.push({ type: 'click', label: lab.toUpperCase() });
      }
      continue;
    }

    res.prose.push(l);
  }
  return res;
}

// ---------- historique ----------

function fitHistory(history) {
  let used = systemPrompt().length;
  const kept = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const m = { ...history[i] };
    const budget = PROMPT_BUDGET_CHARS - used;
    if (budget < 300) break;
    if (m.content.length > budget) {
      m.content = m.role === 'user'
        ? m.content.slice(0, budget)
        : m.content.slice(0, Math.floor(budget / 2) - 20) + '\n...[coupé]...\n' + m.content.slice(-Math.floor(budget / 2));
    }
    used += m.content.length;
    kept.unshift(m);
  }
  return kept;
}

// ---------- messagerie avec le panneau ----------

function push(payload) {
  chrome.runtime.sendMessage({ type: 'horo_update', ...payload }).catch(() => {});
}

function logLine(task, kind, text) {
  task.log.push({ kind, text, step: task.step });
  push({ tabId: task.tabId, event: 'log', kind, text, step: task.step });
}

async function pushWorkspace() {
  if (!ws.groupId) return;
  try {
    const tabs = await chrome.tabs.query({ groupId: ws.groupId });
    push({ event: 'workspace', tabs: tabs.map(t => ({ id: t.id, title: clip(t.title, 42), url: (t.url || '').slice(0, 60) })) });
  } catch {}
}

// ---------- espace de travail de Horde (groupe d'onglets) ----------

async function ensureWorkspace() {
  if (ws.groupId) {
    try { await chrome.tabGroups.get(ws.groupId); return ws.groupId; } catch { ws.groupId = null; }
  }
  const win = await chrome.windows.getLastFocused();
  ws.windowId = win.id;
  ws.groupId = await chrome.tabs.group({ createProperties: { windowId: ws.windowId } });
  await chrome.tabGroups.update(ws.groupId, { title: '🐴 Horde', color: 'purple', collapsed: false });
  return ws.groupId;
}

async function waitForLoad(tabId, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete' && tab.url && !tab.url.startsWith('about:')) return true;
    } catch { return false; }
    await sleep(300);
  }
  return false;
}

// Onglet de travail : réutilise le dernier onglet Horde inactif, sinon en crée un dans le groupe.
async function workspaceTab(url) {
  const groupId = await ensureWorkspace();
  let tabId = null;
  for (const id of [...ws.tabs].reverse()) {
    const t = tasks.get(id);
    if (t && t.running) continue;
    try { await chrome.tabs.get(id); tabId = id; break; } catch { ws.tabs.delete(id); }
  }
  if (tabId === null) {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false, windowId: ws.windowId });
    tabId = tab.id;
    ws.tabs.add(tabId);
    await chrome.tabs.group({ tabIds: tabId, groupId });
  }
  await chrome.tabs.update(tabId, { url, active: false });
  await waitForLoad(tabId);
  await pushWorkspace();
  return tabId;
}

// Nouvel onglet dans l'espace (action OUVRE ou lien ouvert par la page de Horde).
async function openInWorkspace(url) {
  const groupId = await ensureWorkspace();
  const tab = await chrome.tabs.create({ url, active: false, windowId: ws.windowId });
  ws.tabs.add(tab.id);
  await chrome.tabs.group({ tabIds: tab.id, groupId });
  await waitForLoad(tab.id);
  await pushWorkspace();
  return tab.id;
}

// Un clic dans un onglet de Horde qui ouvre un nouveau (target=_blank) rejoint l'espace,
// et l'agent le suit automatiquement.
chrome.tabs.onCreated.addListener(tab => {
  if (!tab.openerTabId || !ws.tabs.has(tab.openerTabId)) return;
  ws.tabs.add(tab.id);
  (async () => {
    try {
      const gid = await ensureWorkspace();
      await chrome.tabs.group({ tabIds: tab.id, groupId: gid });
    } catch {}
    for (const t of tasks.values()) {
      if (t.running && t.tabId === tab.openerTabId) t.rebindTo = tab.id;
    }
    await pushWorkspace();
  })();
});

chrome.tabs.onRemoved.addListener(tabId => {
  tasks.delete(tabId);
  if (ws.tabs.delete(tabId)) pushWorkspace();
  if (ws.claimed === tabId) ws.claimed = null;
});

// ---------- boucle de l'agent ----------

async function ensureContentScript(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: 'horo_ping' });
    if (pong && pong.ok) return true;
  } catch {}
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tabId, { type: 'horo_ping' });
    return true;
  } catch {
    return false;
  }
}

async function tabSend(tabId, msg) {
  return chrome.tabs.sendMessage(tabId, msg);
}

async function runLoop(task) {
  const { key, model } = await getSettings();
  task.running = true;
  push({ tabId: task.tabId, event: 'status', status: 'run', step: task.step });

  await tabSend(task.tabId, { type: 'horo_badges', on: task.showBadges }).catch(() => {});

  while (task.running && task.step < MAX_STEPS) {
    task.step++;
    push({ tabId: task.tabId, event: 'status', status: 'run', step: task.step });

    if (!(await ensureContentScript(task.tabId))) {
      logLine(task, 'error', "Impossible d'accéder à l'onglet de Horde (fermé, ou page interne Chrome).");
      return finish(task, 'error');
    }

    let snap;
    try {
      snap = await tabSend(task.tabId, { type: 'horo_snapshot' });
    } catch (e) {
      logLine(task, 'error', "L'onglet de Horde a été fermé ou n'est plus accessible.");
      return finish(task, 'error');
    }

    if (task.pending) {
      task.history.push({ role: 'user', content: task.pending + '\n\nNOUVELLE DESCRIPTION DE LA PAGE :\n' + snap.text });
      task.pending = '';
    } else {
      task.history.push({ role: 'user', content: task.goal + '\n\nDESCRIPTION DE LA PAGE :\n' + snap.text });
    }

    let text;
    try {
      push({ tabId: task.tabId, event: 'status', status: 'think', step: task.step });
      text = await hordeChat(model, [{ role: 'system', content: systemPrompt() }, ...fitHistory(task.history)], key);
    } catch (e) {
      logLine(task, 'error', `Erreur IA : ${e.message}`);
      return finish(task, 'error');
    }
    if (!task.running) return finish(task, 'stopped');

    task.history.push({ role: 'assistant', content: text });
    const parsed = parseActions(text);
    for (const p of parsed.prose) logLine(task, 'ai', p);

    if (parsed.done) {
      logLine(task, 'done', parsed.done);
      return finish(task, 'done');
    }
    if (!parsed.actions.length) {
      task.pending = "Ta réponse ne contenait aucune action comprise. Réponds UNIQUEMENT avec des lignes du protocole (CLIC, ECRIS, TOUCHE, OUVRE, SCROLL, FIN).";
      logLine(task, 'warn', 'Aucune action comprise dans la réponse, nouvelle demande envoyée à l\'IA.');
      continue;
    }

    const results = [];
    let aborted = false;
    for (const a of parsed.actions.slice(0, MAX_ACTIONS_PER_TURN)) {
      if (!task.running) { aborted = true; break; }

      if (a.type === 'open') {
        try {
          const newId = await openInWorkspace(a.url);
          task.rebindTo = newId;
          results.push(`OK : page ouverte dans un nouvel onglet : ${a.url}`);
          logLine(task, 'act', `Onglet ouvert : ${a.url}`);
        } catch (e) {
          results.push(`ÉCHEC : ouverture impossible (${e.message})`);
          logLine(task, 'warn', `Ouverture impossible : ${e.message}`);
          aborted = true;
        }
        break;
      }
      if (a.observe) { results.push('Nouvelle description fournie ci-dessous.'); break; }

      let r;
      try {
        r = await tabSend(task.tabId, { type: 'horo_act', action: { ...a, gen: snap.gen } });
      } catch (e) {
        r = { ok: false, err: "l'onglet ne répond plus" };
      }
      if (r && r.ok) {
        results.push(`OK : ${r.msg}`);
        logLine(task, 'act', r.msg);
        if (r.scrolled) { results.push('Page défilée : utilise les nouvelles étiquettes au tour suivant.'); break; }
      } else {
        const err = (r && (r.err || r.msg)) || 'échec';
        results.push(`ÉCHEC : ${err}`);
        logLine(task, 'warn', err);
        results.push('La page a probablement changé : utilise la NOUVELLE description ci-dessous.');
        aborted = true;
        break;
      }
    }

    if (task.rebindTo) {
      const ok = await waitForLoad(task.rebindTo, 10000);
      if (ok) {
        task.tabId = task.rebindTo;
        results.push('Tu es maintenant sur le nouvel onglet : sa description arrive ci-dessous.');
      } else {
        logLine(task, 'warn', "Le nouvel onglet n'a pas fini de charger, nouvelle tentative au prochain tour.");
      }
      task.rebindTo = null;
    }

    task.pending = 'RÉSULTAT DE TES ACTIONS :\n' + results.join('\n') + (aborted ? '\n(les actions suivantes ont été annulées)' : '');
  }

  if (task.running) {
    logLine(task, 'warn', `Limite de ${MAX_STEPS} étapes atteinte. Relance une tâche pour continuer.`);
    finish(task, 'stopped');
  }
}

function finish(task, status) {
  task.running = false;
  tabSend(task.tabId, { type: 'horo_cursor_off' }).catch(() => {});
  tabSend(task.tabId, { type: 'horo_badges', on: false }).catch(() => {});
  push({ tabId: task.tabId, event: 'status', status, step: task.step });
  pushWorkspace();
}

function startTask(tabId, goal) {
  const old = tasks.get(tabId);
  if (old && old.running) old.running = false;
  const task = {
    tabId,
    goal,
    history: [],
    pending: '',
    step: 0,
    running: false,
    log: [],
    showBadges: false,
    rebindTo: null
  };
  tasks.set(tabId, task);
  getSettings().then(s => {
    task.showBadges = s.showBadges;
    runLoop(task).catch(e => {
      logLine(task, 'error', `Erreur interne : ${e.message}`);
      finish(task, 'error');
    });
  });
  return task;
}

function stopTask(tabId) {
  const t = tasks.get(tabId);
  if (t && t.running) {
    t.running = false;
    logLine(t, 'warn', 'Arrêt demandé par l\'utilisateur.');
  }
}

function stopAll() {
  for (const t of tasks.values()) {
    if (t.running) {
      t.running = false;
      logLine(t, 'warn', 'Arrêt demandé par l\'utilisateur.');
    }
  }
}

// Démarrage d'une tâche : URL dans la demande ? onglet confié ? sinon page de départ.
function extractUrl(text) {
  const m = /https?:\/\/[^\s"'<>]+/i.exec(text || '');
  return m ? m[0] : null;
}

async function handleStart(goal) {
  if (ws.claimed) {
    try {
      await chrome.tabs.get(ws.claimed);
      const tabId = ws.claimed;
      ws.claimed = null;
      await ensureWorkspace();
      ws.tabs.add(tabId);
      await pushWorkspace();
      return { ok: true, tabId, task: startTask(tabId, goal) };
    } catch { ws.claimed = null; }
  }
  const url = extractUrl(goal) || START_URL;
  const tabId = await workspaceTab(url);
  return { ok: true, tabId, task: startTask(tabId, goal) };
}

// ---------- panneau ----------

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  if (sender.tab) return false;

  switch (msg.type) {
    case 'horo_start':
      handleStart(msg.text)
        .then(r => sendResponse({ ok: true, tabId: r.tabId }))
        .catch(e => sendResponse({ ok: false, err: e.message }));
      return true;
    case 'horo_claim': {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(async tabs => {
        const tab = tabs[0];
        if (!tab || !/^https?:/i.test(tab.url || '')) {
          sendResponse({ ok: false, err: "L'onglet affiché n'est pas une page web (http/https)." });
          return;
        }
        try {
          const gid = await ensureWorkspace();
          await chrome.tabs.group({ tabIds: tab.id, groupId: gid });
          ws.tabs.add(tab.id);
          ws.claimed = tab.id;
          await pushWorkspace();
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, err: e.message });
        }
      });
      return true;
    }
    case 'horo_focus':
      chrome.tabs.update(msg.tabId, { active: true }).then(tab => chrome.windows.update(tab.windowId, { focused: true })).catch(() => {});
      sendResponse({ ok: true });
      return false;
    case 'horo_stop':
      stopAll();
      sendResponse({ ok: true });
      return false;
    case 'horo_models':
      listModels().then(m => sendResponse({ ok: true, models: m })).catch(() => sendResponse({ ok: true, models: FALLBACK_MODELS }));
      return true;
    case 'horo_settings':
      getSettings().then(s => {
        if (msg.key !== undefined) chrome.storage.local.set({ hordeKey: msg.key });
        if (msg.model !== undefined) { chrome.storage.local.set({ model: msg.model }); modelsCache = null; }
        if (msg.showBadges !== undefined) chrome.storage.local.set({ showBadges: !!msg.showBadges });
        sendResponse({ ok: true, settings: { ...s, ...(msg.key !== undefined ? { key: msg.key } : {}), ...(msg.model !== undefined ? { model: msg.model } : {}), ...(msg.showBadges !== undefined ? { showBadges: !!msg.showBadges } : {}) } });
      });
      return true;
  }
  return false;
});
