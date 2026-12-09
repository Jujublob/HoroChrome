// ==UserScript==
// @name         ChromHorde (Violentmonkey)
// @namespace    chromhorde
// @version      2.6.5
// @description  Agent IA Horde : pilote le navigateur, cible mieux Discord et conserve le contexte pour reprendre les tâches.
// @author       ChromHorde
// @match        *://*/*
// @exclude      https://oai.aihorde.net/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @connect      oai.aihorde.net
// @connect      aihorde.net
// @connect      *
// @noframes
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';
  if (window.__hordeMonkey) return;
  window.__hordeMonkey = true;

  // ---------- constantes ----------

  const API_URL = 'https://oai.aihorde.net/v1/chat/completions';
  const MODELS_URL = 'https://oai.aihorde.net/v1/models';
  const ANON_KEY = '0000000000';
  const FALLBACK_MODELS = [
    'koboldcpp/G4-MeroMero-26B-A4B-it-uncensored-heretic',
    'koboldcpp/Qwen2.5-Coder-32B-Instruct',
    'koboldcpp/Mistral-Small-24B-Instruct-2501'
  ];
  const TIMEOUT_MS = 300000;
  const MODELS_TIMEOUT_MS = 20000;
  const MAX_STEPS = 20;
  const MAX_ACTIONS_PER_TURN = 8;
  const REPLY_TOKENS = 700;
  const PROMPT_BUDGET_CHARS = 12000;
  const MAX_ELEMENTS = 90;
  const MAX_TEXT_CHARS = 7000;
  const CURSOR_MS = 650;
  const SETTLE_MS = 450;
  const TASK_KEY = 'hordeTask';
  const LOG_KEY = 'hordeLog';
  const RESUME_DELAY_MS = 1500;
  const NAV_WINDOW_MS = 20000;   // une tâche ne reprend que si la navigation date de moins de 20 s
  const MAX_FIN_REJECTS = 2;
  const ACCENT = '#5aa0e6';

  // ---------- état ----------

  const DEFAULT_SHORTCUTS = 'discord = https://discord.com/channels/@me/1424482883350958250';

  const settings = {
    key: GM_getValue('hordeKey', ANON_KEY),
    model: GM_getValue('hordeModel', FALLBACK_MODELS[0]),
    shortcuts: GM_getValue('hordeShortcuts', DEFAULT_SHORTCUTS),
    baseUrl: GM_getValue('hordeBaseUrl', ''),
    customModel: GM_getValue('hordeCustomModel', '')
  };

  let scrollWarned = '';
  let emptyWaits = 0;
  const WRITE_RE = /(?:^|[^\p{L}])(envoie|envoyer|écris|ecris|écrire|tape|taper|cherche|chercher|recherche|poste|poster|remplis|remplir|send|write|type|search)(?![\p{L}])/iu;

  // Raccourcis « nom = URL » (un par ligne) : « ouvre discord » ouvre l'URL exacte, pas la page d'accueil.
  function userShortcuts() {
    const out = {};
    for (const l of String(settings.shortcuts || '').split('\n')) {
      const m = /^\s*([^=\s][^=]*?)\s*=\s*(https?:\/\/\S+)\s*$/i.exec(l);
      if (m) out[m[1].toLowerCase()] = m[2];
    }
    return out;
  }

  function shortcutPromptLines() {
    const sc = userShortcuts();
    const keys = Object.keys(sc);
    if (!keys.length) return [];
    return ['', "RACCOURCIS DE L'UTILISATEUR (utilise ces URL EXACTES avec OUVRE, jamais la page d'accueil du site) :",
      ...keys.map(k => `${k} → ${sc[k]}`), ''];
  }

  // Logo officiel d'AI Horde pour le bouton rond : téléchargé une fois, puis gardé en cache (data URI).
  const LOGO_URL = 'https://aihorde.net/assets/img/logo.png';

  function loadLogo(cb) {
    const cached = GM_getValue('hordeLogo', '');
    if (cached) { cb(cached); return; }
    try {
      GM_xmlhttpRequest({
        method: 'GET', url: LOGO_URL, responseType: 'arraybuffer', timeout: 15000,
        onload: (r) => {
          try {
            if (r.status < 200 || r.status >= 300 || !r.response) return;
            const bytes = new Uint8Array(r.response);
            let bin = '';
            for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
            const uri = 'data:image/png;base64,' + btoa(bin);
            if (uri.length < 600000) GM_setValue('hordeLogo', uri);
            cb(uri);
          } catch {}
        },
        onerror: () => {}, ontimeout: () => {}
      });
    } catch {}
  }

  let modelsCache = null;
  let task = null;
  let navigating = false;
  let resumed = false;
  let panelW = Math.max(300, Number(GM_getValue('hordeWidth', 400)) || 400);
  let isOpen = false;
  let ui = null;
  let logStore = [];

  const state = { gen: 0, labels: new Map(), cursor: null, cursorLabel: null, cursorTimer: 0 };

  const clip = (s, n) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
    return e;
  }

  // Largeur réellement disponible pour la page (le panneau en mange une partie).
  const vw = () => innerWidth - (isOpen ? panelW : 0);

  // ---------- persistance ----------

  function saveTask(nav) {
    if (!task) { GM_deleteValue(TASK_KEY); return; }
    GM_setValue(TASK_KEY, {
      active: task.running,
      goal: task.goal,
      history: task.history.slice(-8),
      pending: task.pending,
      step: task.step,
      actions: task.actions,
      finRejects: task.finRejects,
      autoClicks: task.autoClicks || 0,
      typed: task.typed || 0,
      paused: !!task.paused,
      resumeAt: task.resumeAt || 0,
      pauseReason: task.pauseReason || '',
      completed: !!task.completed,
      nav: nav || 0
    });
  }

  let resumeTimer = 0;

  function clearTask() {
    task = null;
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = 0;
    GM_deleteValue(TASK_KEY);
  }

  // ---------- API AI Horde ----------

  function gmFetchJson(url, options) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: options.method || 'GET',
        url,
        headers: options.headers || {},
        data: options.body || undefined,
        timeout: options.timeout || TIMEOUT_MS,
        responseType: 'text',
        onload: (r) => resolve({ status: r.status, text: r.responseText, headers: r.responseHeaders || '' }),
        onerror: () => reject(new Error('erreur réseau')),
        ontimeout: () => reject(new Error('délai dépassé'))
      });
    });
  }

  function retryAfterFromHeaders(headers) {
    const raw = String(headers || '').match(/^retry-after:\s*(.+)$/im)?.[1]?.trim();
    if (!raw) return 0;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 7 * 24 * 60 * 60 * 1000);
    const date = Date.parse(raw);
    return Number.isFinite(date) ? Math.max(0, Math.min(date - Date.now(), 7 * 24 * 60 * 60 * 1000)) : 0;
  }

  async function hordeChatOnce(model, messages, key) {
    // API personnalisée (compatible OpenAI) si renseignée dans les Réglages, sinon AI Horde.
    const base = String(settings.baseUrl || '').trim().replace(/\/+$/, '');
    const url = base ? base + '/chat/completions' : API_URL;
    const custom = String(settings.customModel || '').trim();
    const r = await gmFetchJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: base && custom ? custom : model, messages, temperature: 0.2, max_tokens: REPLY_TOKENS })
    });
    if (r.status < 200 || r.status >= 300) {
      let m = (r.text || '').slice(0, 300);
      try { const j = JSON.parse(r.text); m = j?.error?.message || j?.error || j?.message || m; } catch {}
      const err = new Error(`(${r.status}) ${m}`);
      err.status = r.status;
      err.retryAfterMs = retryAfterFromHeaders(r.headers);
      err.retry = r.status >= 500 || r.status === 429;
      throw err;
    }
    const d = JSON.parse(r.text);
    if (!d.choices?.length) throw new Error("réponse inattendue de l'API (aucun 'choices')");
    return d.choices[0].message?.content || '';
  }

  async function hordeChat(model, messages, key) {
    let lastErr;
    for (let i = 0; i < 3; i++) {
      try {
        return await hordeChatOnce(model, messages, key);
      } catch (e) {
        lastErr = e;
        // Un 429 peut représenter un vrai quota : ne pas le marteler avec des retries courts.
        if (e.status === 429 || e.retryAfterMs > 0) break;
        const transient = e.retry || /réseau|délai/.test(e.message);
        if (!transient || !task || !task.running) break;
        await sleep(2500 * (i + 1));
      }
    }
    throw new Error(`AI Horde : ${lastErr.message}`);
  }

  async function listModels() {
    if (modelsCache && modelsCache.length) return modelsCache;
    const base = String(settings.baseUrl || '').trim().replace(/\/+$/, '');
    try {
      const r = await gmFetchJson(base ? base + '/models' : MODELS_URL, {
        headers: { Authorization: `Bearer ${settings.key}` },
        timeout: MODELS_TIMEOUT_MS
      });
      const d = JSON.parse(r.text);
      modelsCache = (d.data || []).map(m => m.id).filter(Boolean).sort((a, b) => a.localeCompare(b));
    } catch {
      modelsCache = [];
    }
    return modelsCache.length ? modelsCache : FALLBACK_MODELS;
  }

  // ---------- sites connus (OUVRE Discord → vraie URL) ----------

  const SITES = {
    discord: 'https://discord.com/channels/@me',
    youtube: 'https://www.youtube.com',
    google: 'https://www.google.com',
    github: 'https://github.com',
    gmail: 'https://mail.google.com',
    twitter: 'https://x.com',
    x: 'https://x.com',
    reddit: 'https://www.reddit.com',
    wikipedia: 'https://fr.wikipedia.org',
    twitch: 'https://www.twitch.tv',
    netflix: 'https://www.netflix.com',
    amazon: 'https://www.amazon.fr',
    facebook: 'https://www.facebook.com',
    instagram: 'https://www.instagram.com',
    deepl: 'https://www.deepl.com/fr/translator',
    whatsapp: 'https://web.whatsapp.com',
    telegram: 'https://web.telegram.org',
    chatgpt: 'https://chatgpt.com'
  };

  function normalizeUrl(u) {
    u = (u || '').trim().replace(/^["'`]+|["'`]+$/g, '');
    if (/^https?:\/\//i.test(u)) return u;
    if (/^[\w-]+(\.[\w-]+)+([/?#].*)?$/.test(u)) return 'https://' + u;
    return null;
  }

  const baseName = (host) => host.toLowerCase().replace(/^www\./, '').replace(/\.(com|fr|net|org|io|gg|tv)$/, '');

  function resolveSite(s) {
    const raw = (s || '').trim().replace(/^["'`]+|["'`.,;:!?]+$/g, '').trim();
    if (!raw) return null;
    const sc = userShortcuts();
    if (/^https?:\/\//i.test(raw)) {
      // la page d'accueil nue d'un site qui a un raccourci → on prend le raccourci
      try {
        const u = new URL(raw);
        if ((u.pathname === '/' || u.pathname === '') && !u.search && sc[baseName(u.hostname)]) return sc[baseName(u.hostname)];
      } catch {}
      return raw;
    }
    const low = raw.toLowerCase();
    const base = baseName(low);
    if (sc[low] || sc[base]) return sc[low] || sc[base];
    const url = normalizeUrl(raw);
    if (url) return url;
    return SITES[low] || SITES[base] || null;
  }

  // Les URLs « non pages » (API, webhooks…) ne doivent jamais servir de destination
  // directe : elles affichent du JSON brut et font perdre la tâche.
  function isPageLikeUrl(u) {
    try {
      const t = new URL(u);
      if (/\/api(\/|$)/i.test(t.pathname)) return false;
      if (/\/webhooks?\//i.test(t.pathname)) return false;
      return true;
    } catch { return false; }
  }

  function guessUrlFromGoal(goal) {
    goal = goal || '';
    // 1) les URLs écrites dans la tâche — on ignore les endpoints d'API/webhook et on
    //    préfère la première URL « page » (ex : le lien du salon plutôt que le webhook).
    const urls = [...goal.matchAll(/https?:\/\/[^\s"'«»<>]+/gi)].map(m => m[0].replace(/[.,;:!?)]+$/, ''));
    const pages = urls.filter(isPageLikeUrl);
    if (pages.length) return resolveSite(pages[0]);
    // 2) « ouvre <site> »
    const m = /\b(?:ouvre|ouvrir|va sur|aller sur|va à|open|go to|navigue (?:sur|vers)|rends-toi sur)\s+(?:le site\s+|la page\s+)?(\S+)/i.exec(goal);
    if (m) { const r = resolveSite(m[1]); if (r) return r; }
    // 3) un raccourci de l'utilisateur cité dans la tâche
    const sc = userShortcuts();
    for (const k of Object.keys(sc)) {
      if (new RegExp('(^|[^\\w])' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^\\w]|$)', 'i').test(goal)) return sc[k];
    }
    return null;
  }

  const alreadyThere = (url) => {
    try {
      const t = new URL(url);
      if (t.hostname.replace(/^www\./, '') !== location.hostname.replace(/^www\./, '')) return false;
      if (t.pathname === '/' || t.pathname === '') return true;
      return location.pathname.startsWith(t.pathname);
    } catch { return false; }
  };

  // ---------- prompt système ----------

  function systemPrompt() {
    return [
      "Tu es Horde, un agent qui pilote le navigateur de l'utilisateur. Tu réponds en français, sauf si l'utilisateur écrit dans une autre langue.",
      "Tu agis dans l'onglet courant. Après une navigation, ta tâche reprend automatiquement.",
      "La page te parvient en TEXTE PUR : chaque élément interactif porte une ÉTIQUETTE (A, B, ... Z, AA, AB...). Tu agis uniquement par étiquettes.",
      '',
      "PROTOCOLE DE RÉPONSE — uniquement des lignes d'action, dans l'ordre d'exécution :",
      'CLIC <étiquette>                  clique l\'élément (ex : CLIC B)',
      'ECRIS <étiquette> "texte"         clique l\'élément puis y écrit le texte (remplace le contenu)',
      'ECRIS+ <étiquette> "texte"        ajoute le texte à la fin du contenu existant',
      'TOUCHE <touche>                   Entrée, Tab, Échap, Haut, Bas, Gauche, Droite, Espace, Suppr',
      'OUVRE "https://..."               navigue vers cette URL (même onglet)',
      'SCROLL haut | SCROLL bas          fait défiler la page',
      'ATTENDS <secondes>               attend avant la prochaine vue de la page (1 à 30 s, ex : ATTENDS 3)',
      'ATTENDS-CHANGEMENT [max <s>]     attend que la page change avant de continuer (max 10 s par défaut, 30 s au plus)',
      'SI [PAS] "texte" ALORS ... FIN-SI  actions entre SI et FIN-SI exécutées SEULEMENT si le texte visible de la page correspond (casse et accents ignorés). Version courte sur une ligne : SI "réussi" ALORS CLIC G',
      'FIN "résumé"                      tâche terminée',
      '',
      'RÈGLES :',
      '- RÈGLE N°1 : n\'écris JAMAIS FIN tant que tu n\'as pas exécuté les actions demandées ET constaté leur effet dans la description suivante. FIN au premier tour est presque toujours une erreur : "ACTIONS EXÉCUTÉES JUSQU\'ICI : 0" signifie que RIEN n\'a encore été fait.',
      '- Si la tâche demande d\'ouvrir un site et que tu n\'es pas dessus (voir URL), ta première action est OUVRE.',
      '- Si la tâche contient une URL, ou un raccourci listé plus bas, OUVRE cette URL exacte en premier (jamais la page d\'accueil du site).',
      '- SCROLL est LENT et presque toujours inutile : n\'utilise PAS SCROLL si l\'élément voulu (bouton, lien, champ) figure déjà dans la liste, même s\'il n\'est pas en haut. Sur une page d\'accroche, cherche d\'abord un bouton « Continuer dans le navigateur » / « Ouvrir dans le navigateur » / « Se connecter » et CLIQUE dessus.',
      '- CONVERSATION (Gemini, ChatGPT, forums…) : lis la DERNIÈRE réponse dans [CONTENU PRINCIPAL] avant de répondre — si le début a été omis, la fin (la plus récente) est toujours conservée. Après avoir envoyé un message, fais ATTENDS-CHANGEMENT, puis réponds à la NOUVELLE réponse affichée. N\'envoie JAMAIS deux fois le même texte.',
      '- DISCORD : si la description contient [DISCORD] et un « champ de message Discord », utilise immédiatement ECRIS sur cette étiquette. Ne clique JAMAIS sur « Recherche ou lance une conversation » pour envoyer un message. Si le bon correspondant est déjà ouvert, ne reclique pas sur son nom.',
      ...shortcutPromptLines(),
      '- Tu peux enchaîner plusieurs actions dans une réponse (max ' + MAX_ACTIONS_PER_TURN + '), ex : remplir un champ puis TOUCHE Entrée.',
      '- Utilise uniquement des étiquettes qui EXISTENT dans la description actuelle.',
      '- L’historique peut contenir des tâches précédentes : suis en priorité la dernière demande et ne répète pas les actions déjà confirmées.',
      '- Après OUVRE, SCROLL, ou un clic qui change la page : TERMINE ta réponse sur cette action. Les nouvelles étiquettes arrivent au tour suivant.',
      '- Si une action a échoué, ne la réessaie pas à l\'aveugle : observe la NOUVELLE description et adapte-toi.',
      '- Élément « hors écran » : fais SCROLL d\'abord.',
      '- Page lente (chargement, animation, confirmation qui tarde) : ATTENDS-CHANGEMENT plutôt que de refaire la même action, ou ATTENDS 3 si tu sais qu\'il faut laisser le temps.',
      '- Utilise SI...ALORS pour n\'agir que si un texte précis est apparu ou a disparu (ex : SI "réussi" ALORS CLIC G). PAS inverse la condition.',
      '- Liste déroulante : ECRIS + le texte exact du choix.',
      '- Réponds UNIQUEMENT avec des lignes d\'action (aucune prose, aucun bloc de code), sauf le texte entre guillemets.',
      '',
      'EXEMPLE — tâche « ouvre youtube et cherche chats » depuis une page quelconque :',
      'tour 1 → OUVRE "https://www.youtube.com"',
      'tour 2 → ECRIS C "chats"',
      '         TOUCHE Entrée',
      'tour 3 → FIN "Recherche « chats » lancée sur YouTube."'
    ].join('\n');
  }

  // ---------- parsing tolérant de la réponse ----------

  function parseActions(text) {
    const res = { prose: [], actions: [], done: null };
    let grp = null;
    const fermerGrp = () => { if (grp) { res.actions.push(grp); grp = null; } };
    const push = (a) => (grp ? grp.actions : res.actions).push(a);

    const traiterLigne = (l) => {
      let m = /^(?:FIN|DONE|TERMIN[\u00c9E]E?)\b\s*:?\s*(.*)$/i.exec(l);
      if (m) { res.done = (m[1].replace(/^["\u201c\u201d']|["\u201c\u201d']$/g, '') || 'Termin\u00e9.').trim(); return; }

      m = /^(?:OUVRE|OPEN|GOTO|NAVIGUE|NAVIGATE|VISITE)\b\s*(?:sur|\u00e0|vers|to)?\s*(.*)$/i.exec(l);
      if (m) {
        const url = resolveSite(m[1]);
        if (url) push({ type: 'open', url });
        else res.prose.push(l);
        return;
      }

      m = /^(?:ECRIS|\u00c9CRIS|TYPE|WRITE)(\+)?\s*(?:([A-Z]{1,2})\b)?\s*(?:sur|dans|into|in)?\s*(.*)$/i.exec(l);
      if (m) {
        const label = m[2] ? m[2].toUpperCase() : null;
        const tm = /["\u201c](.*?)[\u201d"]\s*$/.exec(m[3]) || /["\u201c](.*?)[\u201d"]/.exec(m[3]);
        if (tm) push({ type: 'type', label, text: tm[1], append: m[1] === '+' });
        else if (label) push({ type: 'click', label });
        return;
      }

      m = /^(?:CLIC|CLICK)\b\s*(?:sur\s*)?(?:de\s*)?(?:l[ea]\s*)?([A-Z]{1,2})\b/i.exec(l);
      if (m) { push({ type: 'click', label: m[1].toUpperCase() }); return; }

      m = /^(?:TOUCHE|KEY|APPUYE|APPUIE|PRESS)\b\s*(?:sur\s+)?([A-Za-z\u00c9\u00e9\u00c0\u00e0]+)\b/i.exec(l);
      if (m) { push({ type: 'key', key: m[1] }); return; }
      if (/^(ENTR[\u00c9E]E|ENTER)\b/i.test(l)) { push({ type: 'key', key: 'Entree' }); return; }

      m = /^SCROLL\b\s*(haut|bas|up|down)?/i.exec(l);
      if (m) { push({ type: 'scroll', dir: /^(haut|up)$/i.test(m[1] || 'bas') ? 'haut' : 'bas' }); return; }

      if (/^(NOUVELLE[_\s-]?VUE|VIEW|OBSERVE|REGARDE)\b/i.test(l)) { push({ type: 'observe' }); return; }

      m = /^ATTENDS?[-_\s]?CHANGEMENT\b\s*(?:MAX\s*)?(\d{1,3})?\s*(?:secondes?|secs?|s)?\s*[.!]?$/i.exec(l);
      if (m) { push({ type: 'attends-changement', max: Math.min(Math.max(Number(m[1]) || 10, 1), 30) }); return; }

      m = /^(?:ATTENDS|ATTENDRE|WAIT)\b\s*(\d{1,2}(?:[.,]\d)?)?\s*(?:secondes?|secs?|s)?\s*[.!]?$/i.exec(l);
      if (m) {
        const s = m[1] ? Math.min(Math.max(parseFloat(String(m[1]).replace(',', '.')), 1), 30) : 3;
        push({ type: 'attendre', s });
        return;
      }

      m = /^([A-Z]{1,2})\s*[.,;!]?$/.exec(l);
      if (m && !/^SI\b/.test(l)) { push({ type: 'click', label: m[1].toUpperCase() }); return; }

      res.prose.push(l);
    };

    for (const raw of (text || '').split('\n')) {
      let l = raw.trim().replace(/^[*\u2022\-\u2013\d.)\]\s]+/, '').trim();
      if (!l || /^```/.test(l)) continue;
      if (/^(R[\u00c9E]FL[\u00c9E]CH|ANALYSE|OBSERVATION|COMMENTAIRE|NOTE)\s*:/i.test(l)) { res.prose.push(l.replace(/^[^:]*:\s*/, '')); continue; }

      if (/^(?:FIN|END)[-_.\s]?SI\b/i.test(l)) { fermerGrp(); continue; }

      const m = /^SI\b\s*(?:(PAS)\s+)?["\u201c](.+?)["\u201d]\s*(?:(PAS)\s+)?ALORS\b[.!:;]?\s*(.*)$/i.exec(l);
      if (m) {
        fermerGrp();
        grp = { type: 'si', texte: m[2].trim(), negate: !!(m[1] || m[3]), actions: [] };
        const suite = m[4].replace(/^[.!:;\s]+|[.!:;\s]+$/g, '');
        if (suite) { traiterLigne(suite); fermerGrp(); }
        continue;
      }

      traiterLigne(l);
    }
    fermerGrp();
    return res;
  }

  // Les anciennes descriptions de page ne servent plus : on les retire pour économiser le contexte.
  function stripOld(history) {
    return history.map((m, i) => {
      if (m.role !== 'user' || i === history.length - 1) return m;
      const k = m.content.indexOf('\n\nDESCRIPTION ACTUELLE DE LA PAGE :');
      return k < 0 ? m : { ...m, content: m.content.slice(0, k) + '\n(ancienne description de page omise)' };
    });
  }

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

  // ---------- description de la page ----------

  const INTERACTIVE = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="checkbox"]', '[role="radio"]',
    '[role="menuitem"]', '[role="combobox"]', '[role="switch"]', '[role="option"]', '[role="textbox"]',
    '[onclick]', '[contenteditable="true"]', '[contenteditable=""]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) < 0.05) return false;
    if (el.closest('[aria-hidden="true"], [hidden]')) return false;
    return true;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= vw();
  }

  const IS_DISCORD = () => /(^|\.)discord\.com$/i.test(location.hostname);

  function discordComposerLabel(el) {
    if (!el) return '';
    const values = [
      el.getAttribute('aria-label'), el.getAttribute('data-placeholder'),
      el.getAttribute('placeholder'), el.getAttribute('title'),
      el.querySelector?.('[data-placeholder]')?.getAttribute('data-placeholder'),
      el.querySelector?.('[aria-label]')?.getAttribute('aria-label')
    ].filter(Boolean);
    return clip(values.find(v => /message|envoyer|send/i.test(v)) || values[0] || 'éditeur de message', 75);
  }

  function isDiscordComposer(el) {
    if (!IS_DISCORD() || !el || !el.isContentEditable) return false;
    const attrs = [el.getAttribute('aria-label'), el.getAttribute('data-placeholder'), el.getAttribute('placeholder'), el.getAttribute('title')]
      .filter(Boolean).join(' ');
    if (/rechercher|recherche|search|lancer une conversation|start a conversation/i.test(attrs)) return false;
    return el.matches('[role="textbox"], [data-slate-editor="true"]') ||
      el.hasAttribute('data-placeholder') || /(?:envoyer|send).*message|message\s+[@#]/i.test(attrs);
  }

  function findDiscordComposer() {
    if (!IS_DISCORD()) return null;
    const candidates = [...document.querySelectorAll('[role="textbox"], [contenteditable="true"], [data-slate-editor="true"]')]
      .filter(el => isDiscordComposer(el) && visible(el));
    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (rb.bottom - ra.bottom) || (rb.width - ra.width);
    });
    return candidates[0] || null;
  }

  function normalizeMatch(s) {
    return String(s || '').normalize('NFKC').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  }

  function discordTargetFromGoal(goal) {
    const m = /(?:envoie|envoyer|écris|ecris|écrire|poste|send|write)\s+(?:un\s+message\s+)?(?:à|a|to)\s*["'“]?(@?[\p{L}\p{N}_.-]+)/iu.exec(goal || '');
    return m ? m[1].replace(/^@/, '').replace(/[.,;:!?]+$/, '') : '';
  }

  function activeComposerMatchesTarget(composer, target) {
    if (!composer || !target) return false;
    const needle = normalizeMatch(target);
    const hay = normalizeMatch(discordComposerLabel(composer) + ' ' + document.title);
    return !!needle && hay.includes(needle);
  }

  function isDiscordSearchLauncher(el) {
    if (!IS_DISCORD() || !el) return false;
    const target = el.closest?.('button, [role="button"]') || el;
    const text = [target.getAttribute('aria-label'), target.getAttribute('title'), target.textContent].filter(Boolean).join(' ');
    return /recherche|rechercher|search|lancer une conversation|start a conversation/i.test(text);
  }

  function isDiscordRecipientLink(el, target) {
    if (!IS_DISCORD() || !el || !target) return false;
    const a = el.closest?.('a[href], [role="link"]') || el;
    const text = normalizeMatch([nameOf(a), a.getAttribute?.('aria-label'), a.getAttribute?.('title')].filter(Boolean).join(' '));
    const needle = normalizeMatch(target);
    return !!needle && text.includes(needle);
  }

  function discordLinkIsCurrent(el) {
    const a = el?.closest?.('a[href]') || el;
    if (!a?.href) return false;
    try {
      const u = new URL(a.href, location.href);
      return u.origin === location.origin && u.pathname === location.pathname;
    } catch { return false; }
  }

  function roleOf(el) {
    if (isDiscordComposer(el)) return 'champ de message Discord';
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role) return role;
    if (tag === 'a') return 'lien';
    if (tag === 'button' || (tag === 'input' && ['submit', 'button', 'reset'].includes(el.type))) return 'bouton';
    if (tag === 'select') return 'liste déroulante';
    if (tag === 'textarea') return 'zone de texte';
    if (tag === 'summary') return 'résumé (dépliant)';
    if (tag === 'input') {
      const t = el.type || 'text';
      return { text: 'champ texte', email: 'champ email', search: 'champ recherche', password: 'champ mot de passe',
        checkbox: 'case à cocher', radio: 'bouton radio', number: 'champ nombre', tel: 'champ téléphone',
        date: 'champ date', file: 'champ fichier' }[t] || 'champ ' + t;
    }
    if (el.isContentEditable) return 'texte éditable';
    return tag;
  }

  function nameOf(el) {
    if (isDiscordComposer(el)) return `SAISIR UN MESSAGE — ${discordComposerLabel(el)}`;
    const ae = el.getAttribute('aria-label');
    if (ae) return clip(ae, 70);
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.labels && el.labels[0]) return clip(el.labels[0].textContent, 70);
      if (el.placeholder) return clip(el.placeholder, 70);
      if (el.title) return clip(el.title, 70);
      if (el.value && el.type !== 'password') return clip('valeur : ' + el.value, 70);
      return '';
    }
    if (el.tagName === 'SELECT') {
      const o = el.selectedOptions && el.selectedOptions[0];
      return clip((o ? o.textContent : '') || el.name, 50);
    }
    if (el.tagName === 'A') {
      const t = clip(el.textContent, 60);
      return t || clip(el.getAttribute('href') || '', 60);
    }
    const own = clip(el.textContent, 70);
    if (own) return own;
    if (el.title) return clip(el.title, 70);
    const ph = el.getAttribute('placeholder') || el.getAttribute('data-placeholder');
    if (ph) return clip(ph, 70);
    return '';
  }

  function fingerprint(el) {
    return JSON.stringify({
      t: el.tagName,
      id: el.id || '',
      cls: (el.classList && el.classList.length) ? el.classList[0] : '',
      nm: nameOf(el),
      ro: roleOf(el)
    });
  }

  function collectContextText() {
    const parts = [];
    for (const n of document.querySelectorAll('h1, h2, h3, p, li, th, caption')) {
      if (parts.length >= 150) break;
      if (!visible(n)) continue;
      if (n.closest(INTERACTIVE)) continue;
      const t = clip(n.textContent, 300);
      if (!t || t.length < 3) continue;
      const tag = n.tagName.toLowerCase();
      if (tag === 'p' || tag === 'li') { if (t.length < 25) continue; parts.push(t); }
      else parts.push((tag === 'h1' ? '# ' : tag === 'h2' ? '## ' : tag === 'h3' ? '### ' : '') + t);
    }
    return parts;
  }

  // En cas de dépassement du budget, on conserve la FIN de la liste (les messages les plus
  // récents d'une conversation) plutôt que le début.
  function garderFin(list, budget) {
    let total = 0;
    for (const t of list) total += t.length + 1;
    const out = list.slice();
    while (out.length > 1 && total > budget) total -= out.shift().length + 1;
    return out;
  }

  function labelFor(i) {
    let s = '';
    i++;
    while (i > 0) { i--; s = String.fromCharCode(65 + (i % 26)) + s; i = Math.floor(i / 26); }
    return s;
  }

  function snapshot() {
    state.gen++;
    state.labels.clear();

    const seen = new Set();
    const els = [];
    const discordComposer = findDiscordComposer();
    if (discordComposer) { seen.add(discordComposer); els.push(discordComposer); }
    for (const el of document.querySelectorAll(INTERACTIVE)) {
      if (els.length >= MAX_ELEMENTS) break;
      if (seen.has(el) || !visible(el)) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight + 200) continue;
      if (r.left >= vw()) continue;               // caché sous le panneau
      seen.add(el);
      els.push(el);
    }
    els.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (Math.floor(ra.top / 60) - Math.floor(rb.top / 60)) || (ra.left - rb.left);
    });
    // Le champ de rédaction passe avant les boutons de navigation de la barre latérale.
    if (discordComposer) {
      const composerIndex = els.indexOf(discordComposer);
      if (composerIndex > 0) els.unshift(els.splice(composerIndex, 1)[0]);
    }

    const lines = [];
    let used = 0;
    let hasOff = false;
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const label = labelFor(i);
      const name = nameOf(el);
      let desc = `${label} = ${roleOf(el)}` + (name ? ` « ${name} »` : '');
      if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) desc += el.checked ? ' [coché]' : ' [non coché]';
      if (el instanceof HTMLSelectElement) desc += ` [${el.options.length} choix]`;
      if (!inViewport(el)) { desc += ' (hors écran, défilement nécessaire)'; hasOff = true; }
      const cost = desc.length + 1;
      if (used + cost > MAX_TEXT_CHARS) break;
      used += cost;
      lines.push(desc);
      state.labels.set(label, { el, fp: fingerprint(el), gen: state.gen });
    }

    const ctx = [];
    const allCtx = collectContextText();
    let ctxUsed = Math.max(600, 7200 - used);
    let totalCtx = 0;
    for (const t of allCtx) totalCtx += t.length + 1;
    let ctxList = allCtx;
    if (totalCtx > ctxUsed && allCtx.length > 1) {
      ctxList = garderFin(allCtx, ctxUsed);
      ctx.push('(… début du contenu omis — la fin de la page, plus récente, est conservée …)');
    }
    for (const t of ctxList) {
      const cost = t.length + 1;
      if (ctxUsed - cost < 0) break;
      ctxUsed -= cost;
      ctx.push(t);
    }

    const composerLabel = discordComposer ? labelFor(els.indexOf(discordComposer)) : null;
    const text = [
      `PAGE : ${clip(document.title, 100)}`,
      `URL : ${location.href.slice(0, 200)}`,
      ...(discordComposer ? ['', `[DISCORD] Un champ de message est déjà ouvert (${composerLabel}). Écris directement dedans ; ne clique pas sur « Recherche ou lance une conversation » et ne reclique pas sur le correspondant.`] : []),
      '',
      '[CONTENU PRINCIPAL]',
      ...(ctx.length ? ctx : ['(vide)']),
      '',
      '[ÉLÉMENTS INTERACTIFS — la lettre = étiquette à utiliser dans tes actions]',
      ...(lines.length ? lines : ['(aucun élément interactif visible)'])
    ].join('\n');

    return { gen: state.gen, text, count: lines.length, hasOff, composerLabel };
  }

  // ---------- souris virtuelle ----------

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function ensureCursor() {
    if (state.cursor && state.cursor.isConnected) return state.cursor;
    const c = document.createElement('div');
    c.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;' +
      'transition:transform ' + CURSOR_MS + 'ms cubic-bezier(.25,.8,.25,1),opacity .25s;opacity:0;will-change:transform;' +
      'transform:translate(' + Math.round(vw() / 2) + 'px,' + Math.round(innerHeight / 2) + 'px);';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '24'); svg.setAttribute('height', '24'); svg.setAttribute('viewBox', '0 0 22 22');
    svg.style.cssText = 'display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.5));';
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M4 2 L4 17 L8.2 13.4 L10.8 19.4 L13.4 18.2 L10.8 12.4 L16 12 Z');
    p.setAttribute('fill', ACCENT); p.setAttribute('stroke', '#fff'); p.setAttribute('stroke-width', '1.4');
    svg.append(p);
    const lab = document.createElement('div');
    lab.style.cssText = 'position:absolute;left:16px;top:18px;background:' + ACCENT + ';color:#0b1a2b;' +
      'font:600 11px/16px system-ui,sans-serif;padding:1px 6px;border-radius:3px;white-space:nowrap;display:none;';
    c.append(svg, lab);
    document.documentElement.appendChild(c);
    state.cursor = c;
    state.cursorLabel = lab;
    c._pos = { x: Math.round(vw() / 2), y: Math.round(innerHeight / 2) };
    return c;
  }

  function setCursorText(txt) {
    ensureCursor();
    state.cursorLabel.textContent = txt || '';
    state.cursorLabel.style.display = txt ? 'block' : 'none';
  }

  async function moveCursorXY(px, py) {
    const c = ensureCursor();
    const x = Math.min(vw() - 6, Math.max(4, px));
    const y = Math.min(innerHeight - 6, Math.max(4, py));
    c.style.opacity = '1';
    c.getBoundingClientRect();              // force le calcul de style pour que la transition démarre
    c.style.transform = `translate(${x - 2}px, ${y - 2}px)`;
    c._pos = { x, y };
    await sleep(CURSOR_MS + 40);
  }

  async function moveCursorTo(el) {
    const r = el.getBoundingClientRect();
    return moveCursorXY(r.left + r.width / 2, r.top + r.height / 2);
  }

  async function cursorClickFx() {
    const c = state.cursor;
    if (!c || !c._pos) return;
    const ring = document.createElement('div');
    ring.style.cssText = `position:fixed;left:${c._pos.x}px;top:${c._pos.y}px;width:16px;height:16px;margin:-8px 0 0 -8px;` +
      `border:2px solid ${ACCENT};border-radius:50%;z-index:2147483646;pointer-events:none;`;
    document.documentElement.appendChild(ring);
    try {
      ring.animate([{ transform: 'scale(.4)', opacity: 1 }, { transform: 'scale(2.6)', opacity: 0 }], { duration: 550, easing: 'ease-out' });
    } catch {}
    setTimeout(() => ring.remove(), 600);
    await sleep(160);
  }

  // La souris reste affichée tant que Horde travaille (même pendant qu'il réfléchit).
  function showCursor(txt) {
    const c = ensureCursor();
    setCursorText(txt);
    c.style.opacity = '1';
  }

  function hideCursor() {
    if (state.cursor) state.cursor.style.opacity = '0';
  }

  // Pages d'accroche « Continuer / Ouvrir dans le navigateur » : on clique nous-mêmes, sans passer par l'IA.
  const INTERSTITIAL = /(ouvrir|continuer|poursuivre|open|continue)[^.]{0,30}(navigateur|browser)/i;

  async function autoInterstitial() {
    if (!task || (task.autoClicks || 0) >= 3) return false;
    for (const el of document.querySelectorAll('a[href], button, [role="button"]')) {
      if (!visible(el)) continue;
      const t = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 60 || !INTERSTITIAL.test(t) || /télécharg|download/i.test(t)) continue;
      task.autoClicks = (task.autoClicks || 0) + 1;
      setCursorText('auto');
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      await sleep(80);
      await moveCursorTo(el);
      await cursorClickFx();
      doClick(el);
      task.actions++;
      addMsg('act', `Auto : clic sur « ${clip(t, 40)} »`);
      saveTask();
      if (await followLinkIfStuck(el)) return true;
      await sleep(1800);
      return true;
    }
    return false;
  }

  // ---------- exécution des actions ----------

  function mouseEvents(el) {
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove',
      'pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup']) {
      try { el.dispatchEvent(type.startsWith('pointer') ? new PointerEvent(type, opts) : new MouseEvent(type, opts)); } catch {}
    }
  }

  function verify(label, gen) {
    const rec = state.labels.get(label);
    if (!rec) return { ok: false, err: `étiquette ${label} inexistante : utilise UNIQUEMENT une lettre listée dans [ÉLÉMENTS INTERACTIFS]` };
    if (rec.gen !== gen) return { ok: false, err: `étiquette ${label} périmée : la description a changé` };
    const el = rec.el;
    if (!el || !el.isConnected) return { ok: false, err: `l'élément ${label} a disparu (la page a changé)` };
    if (fingerprint(el) !== rec.fp) return { ok: false, err: `l'élément ${label} n'est plus le même (la page a changé)` };
    if (!visible(el)) return { ok: false, err: `l'élément ${label} n'est plus visible` };
    return { ok: true, el };
  }

  let lastClickProceed = true;

  function doClick(el) {
    mouseEvents(el);
    // HTMLElement.click() déclenche le comportement d'activation natif (liens, boutons, React).
    if (el && typeof el.click === 'function') {
      el.click();
      lastClickProceed = true;
    } else {
      lastClickProceed = el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    }
    return 'cliqué';
  }

  // Si le clic sur un lien n'a pas changé de page (nouvel onglet refusé, lien bloqué...), on ouvre son adresse directement.
  async function followLinkIfStuck(el) {
    const a = el && el.closest ? el.closest('a[href]') : null;
    if (!a || !/^https?:/i.test(a.href)) return false;
    const before = location.href;
    await sleep(1100);
    if (navigating || location.href !== before) return false;
    if (a.href.split('#')[0] === before.split('#')[0]) return false;
    if (!(lastClickProceed || a.target === '_blank')) return false;
    addMsg('act', `Le clic n'a pas changé de page : ouverture directe de ${clip(a.href, 80)}`);
    go(a.href, [`OK : clic sur le lien, puis ouverture directe de ${a.href}`]);
    return true;
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function normalizedEditableText(el) {
    return String(el?.innerText || el?.textContent || '').normalize('NFKC').replace(/[\u200b\uFEFF]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  async function doType(el, text, append) {
    if (!el) return { ok: false, err: 'aucun champ de saisie ciblé' };
    if (el instanceof HTMLInputElement && (el.type === 'password' || el.type === 'file')) {
      return { ok: false, err: el.type === 'password' ? 'interdit : champ mot de passe' : 'champ fichier non pris en charge' };
    }
    el.focus();
    if (el.isContentEditable) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      if (append) range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);

      const expected = String(text || '').normalize('NFKC').replace(/[\u200b\uFEFF]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      // 1) Essayer le collage : Discord/Slate peut traiter l'événement via son modèle interne.
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true }));
      } catch {}
      await sleep(180);

      // 2) Fallback d'édition natif du navigateur. On vérifie le DOM au lieu de déclarer
      // une réussite simplement parce que l'événement a été envoyé.
      if (expected && !normalizedEditableText(el).includes(expected)) {
        try { document.execCommand('insertText', false, text); } catch {}
        await sleep(180);
      }
      if (!expected || !normalizedEditableText(el).includes(expected)) {
        return { ok: false, err: `le champ « ${clip(discordComposerLabel(el), 45)} » n'a pas accepté le texte ; aucune saisie confirmée` };
      }
      return 'texte écrit et vérifié dans la zone éditable';
    }
    if (el instanceof HTMLSelectElement) {
      const opt = [...el.options].find(o => clip(o.textContent, 60).toLowerCase() === text.toLowerCase())
        || [...el.options].find(o => o.value.toLowerCase() === text.toLowerCase());
      if (!opt) return { ok: false, err: `choix « ${clip(text, 40)} » absent de la liste` };
      el.value = opt.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return `choix « ${clip(opt.textContent, 40)} » sélectionné`;
    }
    if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)) {
      return { ok: false, err: 'cet élément ne peut pas recevoir de texte' };
    }
    const value = append ? el.value + text : text;
    setNativeValue(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (el.value !== value) return { ok: false, err: 'le champ a refusé la saisie ; aucune saisie confirmée' };
    return `texte écrit dans « ${clip(nameOf(el) || 'champ', 30)} »`;
  }

  const KEYMAP = {
    'entree': 'Enter', 'enter': 'Enter', 'entrée': 'Enter', 'retour': 'Enter',
    'tab': 'Tab', 'echap': 'Escape', 'échap': 'Escape', 'escape': 'Escape', 'esc': 'Escape',
    'haut': 'ArrowUp', 'up': 'ArrowUp', 'bas': 'ArrowDown', 'down': 'ArrowDown',
    'gauche': 'ArrowLeft', 'left': 'ArrowLeft', 'droite': 'ArrowRight', 'right': 'ArrowRight',
    'espace': ' ', 'space': ' ', 'suppr': 'Delete', 'delete': 'Delete', 'retourarriere': 'Backspace', 'backspace': 'Backspace'
  };
  const KEYCODES = { Enter: 13, Tab: 9, Escape: 27, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, ' ': 32, Delete: 46, Backspace: 8 };

  function doKey(el, name) {
    const key = KEYMAP[name.toLowerCase()] || name;
    const target = (el && el.isConnected) ? el : (IS_DISCORD() ? findDiscordComposer() : null) || document.activeElement || document.body;
    const kc = KEYCODES[key] || 0;
    const opts = { key, code: key === ' ' ? 'Space' : key, keyCode: kc, which: kc, bubbles: true, cancelable: true, composed: true };
    const proceed = target.dispatchEvent(new KeyboardEvent('keydown', opts));
    if (key === 'Enter') target.dispatchEvent(new KeyboardEvent('keypress', { ...opts, charCode: 13 }));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (key === 'Enter' && proceed) {
      if (target instanceof HTMLInputElement && target.form && typeof target.form.requestSubmit === 'function') target.form.requestSubmit();
      else if (target instanceof HTMLTextAreaElement) document.execCommand('insertLineBreak');
    }
    return `touche ${key} pressée`;
  }

  async function scrollPage(dir) {
    window.scrollBy({ top: dir === 'haut' ? -Math.round(innerHeight * 0.8) : Math.round(innerHeight * 0.8), behavior: 'smooth' });
    await sleep(500);
    return `page défilée vers le ${dir}`;
  }

  async function act(action) {
    const { type, label, gen, text, key, dir, append } = action;
    let el = null;
    if (label) {
      const v = verify(label, gen);
      if (!v.ok) return v;
      el = v.el;
    }
    if (type === 'click' && IS_DISCORD()) {
      const composer = findDiscordComposer();
      const target = discordTargetFromGoal(task?.goal || '');
      if (composer && isDiscordSearchLauncher(el)) {
        return { ok: false, err: 'le champ de rédaction Discord est déjà présent : utilise ECRIS sur son étiquette, ne clique pas sur la recherche' };
      }
      if (composer && isDiscordRecipientLink(el, target) &&
          (activeComposerMatchesTarget(composer, target) || discordLinkIsCurrent(el))) {
        return { ok: false, err: `la conversation avec ${target} est déjà ouverte : ne reclique pas sur le correspondant, écris directement dans le champ Discord` };
      }
    }
    try {
      if (el) {
        // on amène d'abord l'élément à l'écran, puis la souris le rejoint
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        await sleep(80);
      }
      if (type === 'click') {
        const nm = clip(nameOf(el), 40) || roleOf(el);
        setCursorText(label);
        await moveCursorTo(el);
        await cursorClickFx();
        doClick(el);
        await followLinkIfStuck(el);
        return { ok: true, msg: `Clic sur ${label} (${nm})` };
      }
      if (type === 'type') {
        setCursorText(label || '');
        if (el) { await moveCursorTo(el); await cursorClickFx(); if (el.isContentEditable) doClick(el); }
        const r = await doType(el, text, append);
        if (typeof r === 'string') return { ok: true, msg: r };
        return r;
      }
      if (type === 'key') {
        const tgt = (el && el.isConnected) ? el : (IS_DISCORD() ? findDiscordComposer() : null) || document.activeElement;
        const editable = !!(tgt && tgt.isContentEditable);
        const before = editable ? normalizedEditableText(tgt) : '';
        const isEnter = (KEYMAP[key.toLowerCase()] || key) === 'Enter';
        const msg = doKey(tgt, key);
        if (editable && isEnter && before) {
          await sleep(900);
          const stuck = () => tgt.isConnected && normalizedEditableText(tgt) === before;
          if (stuck()) {
            // 2e chance : le bouton d'envoi explicite de Discord, s'il existe.
            const btn = [...document.querySelectorAll('button, [role="button"]')].find(b => {
              const label = [b.getAttribute('aria-label'), b.getAttribute('title'), b.textContent].filter(Boolean).join(' ');
              return /envoyer|send message|send/i.test(label) && visible(b) && !b.disabled;
            });
            if (btn) { doClick(btn); await sleep(900); }
          }
          if (stuck()) return { ok: false, err: "Entrée pressée, mais le texte est toujours dans le champ : l'envoi n'est pas confirmé" };
        }
        return { ok: true, msg };
      }
      if (type === 'scroll') {
        setCursorText(dir === 'haut' ? 'défile ↑' : 'défile ↓');
        await moveCursorXY(vw() / 2, innerHeight / 2);
        return { ok: true, msg: await scrollPage(dir), scrolled: true };
      }
      return { ok: false, err: `action inconnue : ${type}` };
    } catch (e) {
      return { ok: false, err: `erreur : ${e && e.message ? e.message : e}` };
    }
  }

  // ---------- interface : vue scindée (page à gauche, Horde à droite) ----------

  GM_addStyle(`
    html.horde-open { width: calc(100vw - var(--horde-w, 400px)) !important; }
  `);

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    .root { font: 13px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #e4e4e7; }
    button, textarea, select, input { font: inherit; color: inherit; }
    .hidden { display: none !important; }

    .fab {
      position: fixed; right: 18px; bottom: 18px; width: 50px; height: 50px; padding: 0;
      border-radius: 50%; border: 1px solid #3a3a42; background: #17171a; cursor: pointer;
      display: flex; align-items: center; justify-content: center; overflow: hidden;
      box-shadow: 0 2px 10px rgba(0,0,0,.45);
    }
    .fab:hover { border-color: ${ACCENT}; }
    .fab-h { font: 700 20px/1 system-ui, sans-serif; color: #e4e4e7; }
    .fab-img { width: 100%; height: 100%; object-fit: contain; display: none; }
    .fab.has-logo .fab-img { display: block; }
    .fab.has-logo .fab-h { display: none; }

    .panel {
      position: fixed; top: 0; right: 0; bottom: 0; width: var(--w, 400px);
      background: #17171a; border-left: 1px solid #34343b;
      display: flex; flex-direction: column;
    }
    .grip { position: absolute; left: -4px; top: 0; bottom: 0; width: 8px; cursor: ew-resize; z-index: 2; }
    .grip:hover, .grip.drag { background: ${ACCENT}55; }

    .head { padding: 10px 12px 8px; border-bottom: 1px solid #2b2b31; }
    .head .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .title { font-weight: 600; font-size: 14px; letter-spacing: .02em; }
    .tools { display: flex; gap: 4px; }
    .status { display: flex; align-items: center; gap: 7px; margin-top: 4px; color: #8b8b95; font-size: 12px; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: #55555e; flex: none; }
    .dot.run, .dot.think { background: ${ACCENT}; animation: pulse 1.1s infinite; }
    .dot.think, .dot.pause { background: #d9a441; }
    .dot.done { background: #6fbf73; }
    .dot.error, .dot.stopped { background: #e06c6c; }
    @keyframes pulse { 50% { opacity: .3; } }

    .btn { background: transparent; border: 1px solid #3a3a42; border-radius: 4px; padding: 3px 9px; font-size: 12px; color: #c4c4cc; cursor: pointer; }
    .btn:hover { background: #26262b; color: #fff; }
    .btn.primary { background: ${ACCENT}; border-color: ${ACCENT}; color: #0b1a2b; font-weight: 600; }
    .btn.primary:hover { filter: brightness(1.1); }
    .btn.danger { border-color: #8a3b3b; color: #e8a0a0; }

    .settings { padding: 10px 12px; border-bottom: 1px solid #2b2b31; background: #1b1b1f; display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: #8b8b95; }
    .settings select, .settings input, .settings textarea { background: #232328; border: 1px solid #3a3a42; border-radius: 4px; padding: 5px 7px; }
    .settings textarea { resize: vertical; font: 11px/1.4 ui-monospace, Consolas, monospace; }

    .log { flex: 1; overflow-y: auto; padding: 6px 0; }
    .empty { padding: 18px 14px; color: #6f6f79; font-size: 12px; }
    .entry { padding: 6px 12px 6px 10px; border-left: 2px solid transparent; }
    .entry .who { font-size: 10px; text-transform: uppercase; letter-spacing: .07em; color: #6f6f79; margin-bottom: 1px; }
    .entry .txt { white-space: pre-wrap; word-break: break-word; }
    .entry.user { border-left-color: ${ACCENT}; background: #1b1b1f; }
    .entry.user .who { color: ${ACCENT}; }
    .entry.act .txt { font: 12px ui-monospace, "Cascadia Mono", Consolas, monospace; color: #8fc995; }
    .entry.warn { border-left-color: #d9a441; } .entry.warn .txt { color: #d9a441; }
    .entry.error { border-left-color: #e06c6c; } .entry.error .txt { color: #e88; }
    .entry.done { border-left-color: #6fbf73; } .entry.done .txt { color: #8fc995; font-weight: 600; }
    .entry.page .who, .entry.page summary { color: #6f6f79; }
    details summary { cursor: pointer; font-size: 12px; color: #9a9aa5; }
    details summary:hover { color: #fff; }
    details pre { margin-top: 4px; white-space: pre-wrap; word-break: break-word; font: 11px/1.4 ui-monospace, Consolas, monospace; color: #8b8b95; max-height: 220px; overflow: auto; background: #101013; padding: 6px 8px; border-radius: 4px; }

    .foot { border-top: 1px solid #2b2b31; padding: 10px 12px; display: flex; gap: 8px; align-items: flex-end; background: #1b1b1f; }
    .foot textarea { flex: 1; resize: none; background: #232328; border: 1px solid #3a3a42; border-radius: 4px; padding: 7px 8px; min-height: 54px; color-scheme: dark; }
    .foot textarea:focus { outline: 1px solid ${ACCENT}; border-color: ${ACCENT}; }
    .foot .btn { padding: 7px 12px; }
  `;

  function applyCss(root) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(PANEL_CSS);
      root.adoptedStyleSheets = [sheet];
      if (root.adoptedStyleSheets.length) return;
    } catch {}
    const st = document.createElement('style');
    st.textContent = PANEL_CSS;
    root.appendChild(st);
  }

  const WHO = { user: 'Vous', ai: 'Horde', act: 'Action', warn: 'Attention', error: 'Erreur', done: 'Terminé', page: 'Page vue par Horde' };

  function entryEl(e) {
    const d = h('div', { class: 'entry ' + e.kind });
    d.append(h('div', { class: 'who', text: WHO[e.kind] || e.kind }));
    if (e.detail) d.append(h('details', {}, h('summary', { text: e.text }), h('pre', { text: e.detail })));
    else d.append(h('div', { class: 'txt', text: e.text }));
    return d;
  }

  function renderLog() {
    if (!ui) return;
    ui.log.textContent = '';
    if (!logStore.length) {
      ui.log.append(h('div', { class: 'empty', text: 'Décris une tâche en bas. Horde agit dans cet onglet et conserve le contexte entre les demandes. « Nouvelle » efface l\'historique.' }));
      return;
    }
    for (const e of logStore) ui.log.append(entryEl(e));
    ui.log.scrollTop = ui.log.scrollHeight;
  }

  function addMsg(kind, text, detail) {
    const u = buildUI();
    const e = { kind, text: String(text), detail: detail ? String(detail).slice(0, 2500) : '' };
    logStore.push(e);
    if (logStore.length > 80) logStore = logStore.slice(-80);
    try { GM_setValue(LOG_KEY, logStore); } catch {}
    if (logStore.length === 1) u.log.textContent = '';
    u.log.append(entryEl(e));
    u.log.scrollTop = u.log.scrollHeight;
  }

  const STATUS_TEXT = {
    idle: 'Prêt',
    run: (n) => `Action en cours (étape ${n})`,
    think: (n) => `Réflexion… (étape ${n})`,
    pause: 'En pause — reprise possible',
    done: 'Tâche terminée',
    stopped: 'Arrêté',
    error: 'Erreur — voir le journal'
  };

  function setStatus(status, step) {
    const u = buildUI();
    u.dot.className = 'dot ' + status;
    const t = STATUS_TEXT[status];
    u.stext.textContent = typeof t === 'function' ? t(step || 1) : (t || '');
  }

  function refreshButtons() {
    const u = buildUI();
    const busy = !!(task && task.running);
    u.stop.classList.toggle('hidden', !busy);
    u.send.classList.toggle('hidden', busy);
    u.continue.classList.toggle('hidden', !(task && task.paused && !busy));
    if (!busy) hideCursor();
  }

  function applyOpen() {
    if (!ui) return;
    ui.panel.classList.toggle('hidden', !isOpen);
    ui.tab.classList.toggle('hidden', isOpen);
    ui.wrap.style.setProperty('--w', panelW + 'px');
    const de = document.documentElement;
    de.classList.toggle('horde-open', isOpen);
    de.style.setProperty('--horde-w', panelW + 'px');
  }

  function setOpen(v) {
    isOpen = !!v;
    applyOpen();
    if (isOpen && ui) { ui.log.scrollTop = ui.log.scrollHeight; }
  }

  function buildUI() {
    if (ui && ui.host.isConnected) return ui;

    const host = h('div', { id: 'horde-root' });
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483646;';
    const root = host.attachShadow({ mode: 'open' });
    applyCss(root);

    const wrap = h('div', { class: 'root' });
    const logoImg = h('img', { class: 'fab-img', alt: 'Horde' });
    const tab = h('button', { class: 'fab', title: 'Ouvrir Horde' }, h('span', { class: 'fab-h', text: 'H' }), logoImg);
    logoImg.addEventListener('load', () => tab.classList.add('has-logo'));
    loadLogo((uri) => { logoImg.src = uri; });

    const dot = h('span', { class: 'dot' });
    const stext = h('span', { text: STATUS_TEXT.idle });
    const bNew = h('button', { class: 'btn', title: 'Efface le journal et la tâche', text: 'Nouvelle' });
    const bSet = h('button', { class: 'btn', text: 'Réglages' });
    const bClose = h('button', { class: 'btn', text: 'Fermer' });
    const head = h('div', { class: 'head' },
      h('div', { class: 'row' }, h('span', { class: 'title', text: 'Horde' }), h('div', { class: 'tools' }, bNew, bSet, bClose)),
      h('div', { class: 'status' }, dot, stext));

    const model = h('select');
    const key = h('input', { type: 'password', placeholder: '0000000000 (anonyme)', autocomplete: 'off' });
    const baseUrl = h('input', { type: 'text', placeholder: 'API personnalisée (compatible OpenAI), ex : https://openrouter.ai/api/v1' });
    baseUrl.value = settings.baseUrl || '';
    const customModel = h('input', { type: 'text', placeholder: 'Modèle personnalisé, ex : anthropic/claude-sonnet-4' });
    customModel.value = settings.customModel || '';
    const sc = h('textarea', { rows: '3', placeholder: 'discord = https://discord.com/channels/@me/123...' });
    sc.value = settings.shortcuts || '';
    const bSave = h('button', { class: 'btn primary', text: 'Enregistrer' });
    const settingsEl = h('div', { class: 'settings hidden' },
      h('label', { text: 'Modèle AI Horde' }), model,
      h('label', { text: 'Clé API Horde (vide = anonyme)' }), key,
      h('label', { text: 'API personnalisée (compatible OpenAI) — laisse vide pour utiliser AI Horde' }), baseUrl,
      h('label', { text: 'Modèle personnalisé (utilisé quand l\'API ci-dessus est remplie)' }), customModel,
      h('label', { text: 'Raccourcis : nom = URL (un par ligne). « ouvre discord » ouvrira l\'URL exacte.' }), sc,
      bSave);

    const log = h('div', { class: 'log' });
    const input = h('textarea', { rows: '2', placeholder: 'Nouvelle instruction ou suite de la conversation…' });
    const send = h('button', { class: 'btn primary', text: 'Lancer' });
    const cont = h('button', { class: 'btn hidden', text: 'Continuer', title: 'Reprendre la tâche avec son historique' });
    const stop = h('button', { class: 'btn danger hidden', text: 'Arrêter' });
    const foot = h('div', { class: 'foot' }, input, send, cont, stop);

    const grip = h('div', { class: 'grip', title: 'Glisser pour redimensionner' });
    const panel = h('div', { class: 'panel hidden' }, grip, head, settingsEl, log, foot);

    wrap.append(tab, panel);
    root.append(wrap);
    document.documentElement.appendChild(host);

    ui = { host, wrap, tab, panel, log, dot, stext, send, continue: cont, stop, input, settings: settingsEl, model, key };

    // --- événements ---
    tab.addEventListener('click', () => setOpen(true));
    bClose.addEventListener('click', () => setOpen(false));
    bNew.addEventListener('click', () => {
      if (task) task.running = false;
      clearTask();
      logStore = [];
      GM_deleteValue(LOG_KEY);
      renderLog();
      setStatus('idle');
      refreshButtons();
    });
    bSet.addEventListener('click', async () => {
      settingsEl.classList.toggle('hidden');
      if (!settingsEl.classList.contains('hidden') && !model.options.length) {
        const models = await listModels();
        for (const m of models) model.append(h('option', { value: m, text: m.split('/').pop() }));
        model.value = settings.model;
      }
    });
    bSave.addEventListener('click', () => {
      settings.model = model.value || settings.model;
      if (key.value.trim()) settings.key = key.value.trim();
      settings.shortcuts = sc.value;
      GM_setValue('hordeShortcuts', settings.shortcuts);
      GM_setValue('hordeModel', settings.model);
      GM_setValue('hordeKey', settings.key);
      settings.baseUrl = baseUrl.value.trim();
      settings.customModel = customModel.value.trim();
      GM_setValue('hordeBaseUrl', settings.baseUrl);
      GM_setValue('hordeCustomModel', settings.customModel);
      modelsCache = null;
      key.value = '';
      key.placeholder = settings.key === ANON_KEY ? '0000000000 (anonyme)' : 'clé enregistrée';
      addMsg('done', 'Réglages enregistrés.');
      settingsEl.classList.add('hidden');
    });
    send.addEventListener('click', sendTask);
    cont.addEventListener('click', () => resumePausedTask(false));
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendTask(); }
    });
    input.addEventListener('keyup', (e) => e.stopPropagation());
    input.addEventListener('keypress', (e) => e.stopPropagation());
    stop.addEventListener('click', () => {
      if (task) {
        task.running = false;
        task.paused = true;
        task.resumeAt = 0;
        task.pauseReason = 'arrêt demandé par l’utilisateur';
        task.step = 0;
        saveTask();
      }
      addMsg('warn', 'Arrêt demandé. Le contexte est conservé ; « Continuer » reprend cette tâche.');
      setStatus('stopped');
      refreshButtons();
    });

    // redimensionnement par la poignée de gauche
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      grip.classList.add('drag');
      const move = (ev) => {
        panelW = Math.round(Math.min(Math.max(300, innerWidth - ev.clientX), innerWidth * 0.65));
        applyOpen();
      };
      const up = () => {
        grip.classList.remove('drag');
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        GM_setValue('hordeWidth', panelW);
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
    });

    renderLog();
    applyOpen();
    refreshButtons();
    return ui;
  }

  // ---------- lancement d'une tâche ----------

  async function sendTask() {
    const u = buildUI();
    const text = u.input.value.trim();
    if (!text) return;
    if (task && task.running) { addMsg('warn', "Horde travaille déjà — arrête-le d'abord."); return; }
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = 0;

    const previousHistory = task && Array.isArray(task.history) ? task.history.slice(-8) : [];
    const continuingContext = previousHistory.length > 0;
    u.input.value = '';
    addMsg('user', text);
    if (continuingContext) addMsg('warn', 'Contexte précédent conservé. Utilise « Nouvelle » pour repartir sans historique.');
    task = {
      running: true, paused: false, completed: false, resumeAt: 0, pauseReason: '',
      goal: text, history: previousHistory, pending: '', step: 0, actions: 0,
      finRejects: 0, autoClicks: 0, typed: 0
    };
    navigating = false;
    saveTask();
    refreshButtons();
    runLoop().catch(failLoop);
  }

  function failLoop(e) {
    addMsg('error', `Erreur interne : ${e && e.message ? e.message : e}`);
    if (task) {
      task.running = false;
      task.paused = true;
      task.resumeAt = 0;
      task.pauseReason = e && e.message ? e.message : 'erreur interne';
      task.step = 0;
      saveTask();
    }
    setStatus('pause');
    refreshButtons();
  }

  function go(url, results) {
    task.actions++;
    task.pending = 'RÉSULTAT DE TES ACTIONS :\n' + (results || []).join('\n') +
      '\n(la nouvelle page se charge ; ta tâche reprend automatiquement dessus)';
    navigating = true;
    saveTask(Date.now());
    location.assign(url);
  }

  // ---------- boucle de l'agent ----------

  // Les SPA (Discord...) mettent plusieurs secondes à afficher leur interface : on attend qu'elle apparaisse.
  async function snapshotWhenReady() {
    let snap = snapshot();
    let waited = false;
    let waitedMs = 0;
    const isTargetDmRoute = () => IS_DISCORD() && WRITE_RE.test(task?.goal || '') && /^\/channels\/@me\/\d+(?:\/|$)/.test(location.pathname);
    while (task && task.running && !navigating) {
      const pageEmpty = snap.count === 0 && waitedMs < 15000;
      // Sur un DM déjà ouvert, Discord peut afficher la barre latérale avant le champ de rédaction.
      // Attendre brièvement ce champ évite de cliquer inutilement sur le contact ou sur la recherche.
      const composerStillLoading = isTargetDmRoute() && !findDiscordComposer() && waitedMs < 6000;
      if (!pageEmpty && !composerStillLoading) break;
      waited = true;
      await sleep(600);
      waitedMs += 600;
      snap = snapshot();
    }
    if (waited && snap.count > 0) { await sleep(500); snap = snapshot(); }
    return snap;
  }

  function parseFrenchResumeAt(text) {
    const re = /\ble\s+(\d{1,2})\s+(janv(?:ier)?|févr(?:ier)?|fevr(?:ier)?|mars|avr(?:il)?|mai|juin|juil(?:let)?|août|aout|sept?(?:embre)?|oct(?:obre)?|nov(?:embre)?|déc(?:embre)?|dec(?:embre)?)(?:\.)?\s*(\d{4})?\s+(?:à|a)\s*(\d{1,2})[:h](\d{2})/i;
    const m = re.exec(String(text || ''));
    if (!m) return 0;
    const monthKey = m[2].normalize('NFD').replace(/[\u0300-\u036f]/g, '').slice(0, 3).toLowerCase();
    const months = { jan: 0, fev: 1, mar: 2, avr: 3, mai: 4, jun: 5, jui: 6, aou: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    if (!(monthKey in months)) return 0;
    const now = new Date();
    const year = Number(m[3]) || now.getFullYear();
    const at = new Date(year, months[monthKey], Number(m[1]), Number(m[4]), Number(m[5]), 0, 0).getTime();
    return at;
  }

  function detectQuotaPause() {
    const pageText = document.body?.innerText || '';
    const match = /en pause[\s\S]{0,450}?utilisation gratuite[\s\S]{0,350}/i.exec(pageText);
    if (!match) return null;
    const notice = clip(match[0], 350);
    const resumeAt = parseFrenchResumeAt(match[0]);
    // Un avis ancien qui reste dans l'historique après l'heure annoncée est ignoré.
    if (resumeAt && (resumeAt <= Date.now() + 15000 || resumeAt > Date.now() + 7 * 24 * 60 * 60 * 1000)) return null;
    return { notice, resumeAt };
  }

  function scheduleTaskResume(at) {
    if (resumeTimer) clearTimeout(resumeTimer);
    if (!task || !task.paused || !at) return;
    const delay = Math.max(1000, Math.min(at - Date.now(), 2147000000));
    resumeTimer = setTimeout(() => {
      resumeTimer = 0;
      if (!task || !task.paused || task.running) return;
      if (task.resumeAt && Date.now() < task.resumeAt) { scheduleTaskResume(task.resumeAt); return; }
      resumePausedTask(true);
    }, delay);
  }

  function pauseTask(reason, resumeAt = 0) {
    if (!task) return;
    task.running = false;
    task.paused = true;
    task.completed = false;
    task.resumeAt = Number(resumeAt) || 0;
    task.pauseReason = String(reason || 'pause').slice(0, 500);
    task.step = 0;
    saveTask();
    if (task.resumeAt > Date.now()) {
      const when = new Date(task.resumeAt).toLocaleString('fr-BE', { dateStyle: 'medium', timeStyle: 'short' });
      addMsg('warn', `En pause : ${clip(task.pauseReason, 180)} Reprise automatique prévue le ${when}.`);
      scheduleTaskResume(task.resumeAt);
    } else {
      addMsg('warn', `En pause : ${clip(task.pauseReason, 220)} Clique sur « Continuer » pour reprendre avec l'historique conservé.`);
    }
    setStatus('pause');
    refreshButtons();
  }

  function resumePausedTask(automatic = false) {
    if (!task || task.running || !task.paused) return;
    if (task.resumeAt && Date.now() < task.resumeAt) {
      const when = new Date(task.resumeAt).toLocaleString('fr-BE', { dateStyle: 'medium', timeStyle: 'short' });
      addMsg('warn', `Reprise pas encore disponible : attends le ${when}.`);
      scheduleTaskResume(task.resumeAt);
      return;
    }
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = 0;
    task.running = true;
    task.paused = false;
    task.completed = false;
    task.resumeAt = 0;
    task.step = 0;
    task.pending = [task.pending, 'CONTINUITÉ : reprends la tâche à partir de la page actuelle et de l’historique. Ne répète pas les actions déjà confirmées ; vérifie d’abord ce qui a réellement été fait.'].filter(Boolean).join('\n');
    navigating = false;
    saveTask();
    addMsg('warn', automatic ? 'Reprise automatique de la tâche.' : 'Reprise de la tâche avec son historique.');
    setStatus('run', 1);
    refreshButtons();
    showCursor('reprise…');
    runLoop().catch(failLoop);
  }

  // ---------- attentes et conditions ----------

  function textePageNormalise() {
    const t = (document.body && document.body.innerText) || '';
    return ' ' + t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim() + ' ';
  }

  function pageContient(s) {
    const q = String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
    return q ? textePageNormalise().includes(q) : false;
  }

  function signaturePage() {
    const n = document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="textbox"]').length;
    const t = (document.body && document.body.innerText) || '';
    return location.href + '|' + n + '|' + t.length;
  }

  async function attendreChangement(maxS) {
    const sig0 = signaturePage();
    const debut = Date.now();
    while (Date.now() - debut < Math.round(maxS * 1000)) {
      await sleep(400);
      if (!task || !task.running || navigating) return false;
      if (signaturePage() !== sig0) return true;
    }
    return false;
  }

  async function runLoop() {
    // Départ direct : si la tâche cite une URL ou un raccourci, on y va sans demander à l'IA.
    if (task && task.running && task.step === 0 && task.actions === 0) {
      const target = guessUrlFromGoal(task.goal);
      if (target && !alreadyThere(target)) {
        addMsg('act', `Ouverture directe : ${target}`);
        go(target, [`OK : navigation directe vers ${target} (faite par le script)`]);
        return;
      }
    }

    while (task && task.running && task.step < MAX_STEPS) {
      if (navigating) return;
      task.step++;
      setStatus('think', task.step);
      saveTask();

      showCursor('réfléchit…');
      if (await autoInterstitial()) { if (navigating) return; }
      if (!task || !task.running) return;
      const earlyQuotaNotice = detectQuotaPause();
      if (earlyQuotaNotice) {
        pauseTask(earlyQuotaNotice.notice, earlyQuotaNotice.resumeAt);
        return;
      }

      const snap = await snapshotWhenReady();
      if (!task || !task.running || navigating) return;
      const quotaNotice = detectQuotaPause();
      if (quotaNotice) {
        pauseTask(quotaNotice.notice, quotaNotice.resumeAt);
        return;
      }
      if (snap.count === 0 && emptyWaits < 3) {
        emptyWaits++;
        addMsg('warn', "La page est encore vide (chargement) : j'attends avant de réessayer.");
        await sleep(4000);
        task.step--;
        continue;
      }
      addMsg('page', `Page vue : ${clip(document.title, 40) || location.hostname} — ${snap.count} éléments`, snap.text);

      const userMsg = `TÂCHE : ${task.goal}\nACTIONS EXÉCUTÉES JUSQU'ICI : ${task.actions}\n` +
        (task.pending ? `\n${task.pending}\n` : '') +
        `\nDESCRIPTION ACTUELLE DE LA PAGE :\n${snap.text}`;
      task.pending = '';
      task.history.push({ role: 'user', content: userMsg });

      let text;
      try {
        text = await hordeChat(settings.model, [{ role: 'system', content: systemPrompt() }, ...fitHistory(stripOld(task.history))], settings.key);
      } catch (e) {
        addMsg('error', `Erreur IA : ${e.message}`);
        const resumeAt = e.retryAfterMs ? Date.now() + e.retryAfterMs : parseFrenchResumeAt(e.message);
        pauseTask(e.message, resumeAt);
        return;
      }
      if (!task || !task.running || navigating) { saveTask(); refreshButtons(); return; }

      task.history.push({ role: 'assistant', content: text });
      const parsed = parseActions(text);
      addMsg('ai', parsed.prose.length ? parsed.prose.join('\n') : `${parsed.actions.length} action(s)${parsed.done ? ' + fin' : ''} proposée(s)`, text);

      // --- FIN : on refuse si rien n'a été fait ---
      if (parsed.done && !parsed.actions.length) {
        const needsTyping = WRITE_RE.test(task.goal);
        const premature = task.actions === 0 || snap.count === 0 || (needsTyping && !task.typed);
        if (premature && task.finRejects < MAX_FIN_REJECTS) {
          task.finRejects++;
          addMsg('warn', task.actions === 0
            ? 'Horde annonce la fin sans avoir rien fait : on le relance.'
            : "Horde annonce la fin trop tôt (rien n'a été écrit ou la page est vide) : on le relance.");
          const guess = task.actions === 0 ? guessUrlFromGoal(task.goal) : null;
          if (guess && !alreadyThere(guess)) {
            addMsg('act', `Navigation automatique : ${guess}`);
            go(guess, [`OK : navigation vers ${guess} (lancée automatiquement car tu avais répondu FIN sans agir)`]);
            return;
          }
          task.pending = task.actions === 0
            ? "ERREUR : tu as répondu FIN alors qu'AUCUNE action n'a été exécutée, donc RIEN n'a été fait. Réponds avec de vraies actions (OUVRE, CLIC, ECRIS, TOUCHE)."
            : "ERREUR : tu as répondu FIN trop tôt : la tâche demande d'écrire/envoyer du texte et rien n'a été écrit (ou la page n'était pas chargée). Continue : ECRIS dans le champ de message avec son étiquette, puis TOUCHE Entrée, et seulement ensuite FIN.";
          saveTask();
          continue;
        }
        if (task.actions === 0) {
          addMsg('error', 'Horde déclare avoir terminé mais n\'a effectué aucune action. Essaie un autre modèle (Réglages) ou reformule.');
          setStatus('error');
        } else {
          if (needsTyping && !task.typed) addMsg('warn', "Attention : Horde dit avoir fini mais n'a rien écrit.");
          addMsg('done', parsed.done);
          setStatus('done');
        }
        task.running = false;
        task.paused = false;
        task.completed = true;
        task.resumeAt = 0;
        saveTask();
        refreshButtons();
        return;
      }

      if (!parsed.actions.length) {
        task.pending = "Ta réponse ne contenait aucune action comprise. Réponds UNIQUEMENT avec des lignes du protocole (CLIC, ECRIS, TOUCHE, OUVRE, SCROLL, FIN).";
        addMsg('warn', "Aucune action comprise dans la réponse, nouvelle demande envoyée.");
        saveTask();
        continue;
      }

      // --- exécution ---
      const results = [];
      let failed = parsed.actions.length > MAX_ACTIONS_PER_TURN;
      const execUne = async (a) => {
        if (!task.running || navigating) return false;

        if (a.type === 'open') {
          results.push(`OK : navigation vers ${a.url}`);
          addMsg('act', `Ouvre ${a.url}`);
          go(a.url, results);
          return false;
        }
        if (a.type === 'observe') { results.push('OK : nouvelle vue demandée'); return false; }
        if (a.type === 'scroll' && snap.count > 0 && !snap.hasOff && scrollWarned !== location.href) {
          scrollWarned = location.href;
          const msg = "SCROLL refusé : tout ce qui est visible est déjà listé (aucun élément « hors écran »). Choisis une étiquette de la liste et fais CLIC dessus.";
          results.push(`ÉCHEC : ${msg}`);
          addMsg('warn', msg);
          return false;
        }

        // Garde anti-boucle : la même action (même cible) répétée 3 fois de suite sans
        // avancer signale que la page ne réagit pas — on renvoie l'IA vers la liste.
        const akey = a.type + ':' + (a.label || a.url || a.key || a.dir || '');
        if (akey === task.lastActionKey) task.sameActionCount = (task.sameActionCount || 0) + 1;
        else { task.lastActionKey = akey; task.sameActionCount = 1; }
        if ((a.type === 'scroll' || a.type === 'click') && (task.sameActionCount || 0) >= 3) {
          const msg = `ACTION RÉPÉTÉE ${task.sameActionCount} FOIS sans avancer (${akey}) : la page ne réagit pas. Choisis une AUTRE étiquette dans [ÉLÉMENTS INTERACTIFS], ou réponds FIN si la tâche est déjà accomplie.`;
          results.push(`ÉCHEC : ${msg}`);
          addMsg('warn', msg);
          return false;
        }

        let r;
        try { r = await act({ ...a, gen: snap.gen }); }
        catch (e) { r = { ok: false, err: "erreur pendant l'action" }; }

        if (r && r.ok) {
          task.actions++;
          if (a.type === 'type') task.typed = (task.typed || 0) + 1;
          results.push(`OK : ${r.msg}`);
          addMsg('act', r.msg);
          await sleep(SETTLE_MS);
          if (r.scrolled) { results.push('Page défilée : utilise les nouvelles étiquettes au tour suivant.'); return false; }
          return true;
        }
        const err = (r && (r.err || r.msg)) || 'échec';
        results.push(`ÉCHEC : ${err}`);
        addMsg('warn', err);
        results.push('La page a probablement changé : utilise la NOUVELLE description ci-dessous.');
        return false;
      };

      for (const a of parsed.actions.slice(0, MAX_ACTIONS_PER_TURN)) {
        if (!task.running || navigating) break;

        if (a.type === 'attendre') {
          results.push(`OK : attente de ${a.s} s avant la prochaine vue de la page`);
          addMsg('act', `Attente de ${a.s} s…`);
          await sleep(Math.round(a.s * 1000));
          continue;
        }

        if (a.type === 'attends-changement') {
          const change = await attendreChangement(a.max);
          const msg = change
            ? `Page changée pendant l'attente (max ${a.max} s) : les nouvelles étiquettes arrivent au tour suivant.`
            : `Aucun changement détecté en ${a.max} s : utilise les étiquettes actuelles ou choisis une autre approche.`;
          results.push(`${change ? 'OK' : 'NOTE'} : ${msg}`);
          addMsg(change ? 'act' : 'warn', msg);
          continue;
        }

        if (a.type === 'si') {
          const remplie = pageContient(a.texte) !== a.negate;
          if (!remplie) {
            const msg = `Condition non remplie (${a.negate ? 'PAS ' : ''}« ${clip(a.texte, 60)} ») : ${a.actions.length} action(s) sautée(s).`;
            results.push('CONDITION : ' + msg);
            addMsg('warn', msg);
            continue;
          }
          results.push(`OK : condition ${a.negate ? 'PAS ' : ''}« ${clip(a.texte, 60)} » remplie : ${a.actions.length} action(s)`);
          addMsg('act', `Condition remplie (${a.negate ? 'sans ' : ''}« ${clip(a.texte, 40)} ») : ${a.actions.length} action(s)`);
          for (const sub of a.actions.slice(0, MAX_ACTIONS_PER_TURN)) {
            if (!task.running || navigating) break;
            if (sub.type === 'attendre' || sub.type === 'attends-changement') {
              if (sub.type === 'attendre') {
                await sleep(Math.round(sub.s * 1000));
                results.push(`OK : attente de ${sub.s} s`);
              } else {
                const ch = await attendreChangement(sub.max);
                results.push(`${ch ? 'OK' : 'NOTE'} : ${ch ? `page changée pendant l'attente (max ${sub.max} s)` : `aucun changement détecté en ${sub.max} s`}`);
              }
              continue;
            }
            if (!(await execUne(sub))) { failed = true; break; }
          }
          continue;
        }

        if (!(await execUne(a))) { failed = true; break; }
      }

      // FIN arrivé dans la même réponse que les actions : on conclut seulement si tout s'est bien passé.
      if (parsed.done && !failed && task.running && !navigating) {
        if (!(WRITE_RE.test(task.goal) && !task.typed)) {
          addMsg('done', parsed.done);
          setStatus('done');
          task.running = false;
          task.paused = false;
          task.completed = true;
          task.resumeAt = 0;
          saveTask();
          refreshButtons();
          return;
        }
        results.push("FIN ignoré : la tâche demande d'écrire du texte et rien n'a été écrit. Continue avec ECRIS puis TOUCHE Entrée.");
        addMsg('warn', "FIN ignoré : rien n'a encore été écrit.");
      }

      setCursorText('réfléchit…');
      if (navigating) return;
      task.pending = 'RÉSULTAT DE TES ACTIONS :\n' + results.join('\n');
      saveTask();
      await sleep(SETTLE_MS);
    }

    if (task && task.running) {
      task.running = false;
      task.paused = true;
      task.completed = false;
      task.resumeAt = 0;
      task.pauseReason = `limite de ${MAX_STEPS} étapes atteinte`;
      task.step = 0;
      task.pending = [task.pending, 'La limite d’étapes a été atteinte. Continue sans répéter les actions déjà confirmées.'].filter(Boolean).join('\n');
      addMsg('warn', `Limite de ${MAX_STEPS} étapes atteinte. Le contexte est conservé : clique sur « Continuer » pour poursuivre.`);
      setStatus('pause');
      saveTask();
    }
    refreshButtons();
  }

  // ---------- reprise après navigation ----------

  // Si la page se décharge pendant une tâche (clic sur un lien, OUVRE...), on marque la tâche
  // comme "en navigation" : seule la page qui se charge dans les 20 s suivantes la reprend.
  window.addEventListener('pagehide', () => {
    if (task && task.running && !navigating) {
      navigating = true;
      task.actions = Math.max(task.actions, 1);
      task.pending = 'RÉSULTAT DE TES ACTIONS :\nOK : ta dernière action a chargé une nouvelle page.';
      saveTask(Date.now());
    }
  });

  function resume() {
    const d = GM_getValue(TASK_KEY, null);
    if (!d) return;

    const recentNavigation = !!(d.active && d.nav && Date.now() - d.nav <= NAV_WINDOW_MS);
    task = {
      running: false,
      paused: !!d.paused || (!!d.active && !recentNavigation),
      completed: !!d.completed,
      resumeAt: Number(d.resumeAt) || 0,
      pauseReason: d.pauseReason || '',
      goal: d.goal || '',
      history: Array.isArray(d.history) ? d.history : [],
      pending: d.pending || '',
      step: d.step || 0,
      actions: d.actions || 0,
      finRejects: d.finRejects || 0,
      autoClicks: d.autoClicks || 0,
      typed: d.typed || 0
    };

    const saved = GM_getValue(LOG_KEY, []);
    logStore = Array.isArray(saved) ? saved : [];
    buildUI();
    renderLog();

    if (recentNavigation) {
      task.running = true;
      task.paused = false;
      saveTask(); // cet onglet réclame la tâche ; nav revient à 0
      setOpen(true);
      addMsg('warn', `Reprise sur ${location.hostname} (étape ${task.step})`);
      setStatus('run', task.step);
      refreshButtons();
      showCursor('reprise…');
      setTimeout(() => runLoop().catch(failLoop), RESUME_DELAY_MS);
      return;
    }

    if (d.active && !recentNavigation) {
      task.paused = true;
      task.resumeAt = 0;
      task.pauseReason = 'la page a été rechargée hors de la fenêtre de reprise automatique';
      task.pending = [task.pending, 'CONTINUITÉ : la page a été rechargée ; vérifie l’état actuel avant de reprendre.'].filter(Boolean).join('\n');
      saveTask();
      setOpen(true);
      addMsg('warn', 'Tâche récupérée en pause après rechargement. Le contexte est conservé.');
    }

    if (task.paused) {
      setOpen(true);
      setStatus('pause');
      refreshButtons();
      if (task.resumeAt > Date.now()) scheduleTaskResume(task.resumeAt);
      else if (task.resumeAt) resumePausedTask(true);
    } else {
      setStatus(task.completed ? 'done' : 'idle');
      refreshButtons();
    }
  }

  // ---------- diagnostic : un panneau IA externe est-il lisible depuis la page ? ----------

  // Sans outils de dev : ce diagnostic scanne la page à la recherche du panneau d'une autre
  // extension (iframe chrome-extension:// ou shadow DOM) et dit s'il est lisible, ce qui
  // détermine si un « pont » Violentmonkey vers cette IA est possible.
  function diagnoseExternalAI() {
    const lines = [];
    let found = 0;
    const testIframe = (f, where) => {
      const src = f.src || f.getAttribute('src') || '';
      if (!/^chrome-extension:\/\//i.test(src)) return;
      found++;
      let readable = false;
      try { readable = !!(f.contentDocument && f.contentDocument.body); } catch { readable = false; }
      lines.push(`${where} → ${src.replace(/^chrome-extension:\/\//, '').slice(0, 45)}… : ${readable ? 'LISIBLE' : 'CROSS-ORIGIN (illisible)'}`);
    };
    for (const f of document.querySelectorAll('iframe')) testIframe(f, 'iframe de la page');

    // Les interfaces injectées sont souvent dans un shadow DOM : on sonde en profondeur limitée.
    const scan = (root, depth) => {
      if (depth > 4) return;
      for (const el of root.querySelectorAll('*')) {
        const sr = el.shadowRoot;
        if (!sr) continue;
        for (const f of sr.querySelectorAll('iframe')) testIframe(f, `iframe dans shadow DOM de <${el.tagName.toLowerCase()}>`);
        scan(sr, depth + 1);
      }
    };
    scan(document, 0);

    if (!found) {
      addMsg('warn', "Diagnostic : aucun panneau IA externe détecté dans la page. Ouvre d'abord le panneau AI Sidebar (Ctrl+Maj+Y), puis relance « Diagnostic panneau IA externe ». S'il reste invisible pour ce diagnostic, il vit dans le side panel natif de Chrome ou un shadow DOM fermé : illisible depuis la page, pont impossible.");
    } else {
      const readable = lines.some(l => l.includes('LISIBLE'));
      addMsg(readable ? 'done' : 'error', `Diagnostic du panneau IA externe :\n${lines.join('\n')}`);
      addMsg(readable ? 'done' : 'warn', readable
        ? 'Le panneau est lisible depuis la page : un pont Violentmonkey (coller le prompt, lire les réponses, exécuter les actions Horde) est POSSIBLE. Dis-le-moi et je le construis.'
        : "Le panneau est cross-origin : Violentmonkey ne peut ni y écrire ni y lire. Pont impossible ; reste l'option « API personnalisée » dans Horde.");
    }
  }

  // ---------- démarrage ----------

  function boot() {
    try {
      buildUI();
      if (!resumed) { resumed = true; resume(); }
    } catch (e) {
      console.error('[Horde] erreur au démarrage :', e);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
  window.addEventListener('load', boot);

  // Les SPA (Discord...) peuvent arracher des nœuds : on rattache le panneau s'il disparaît.
  setInterval(() => {
    try {
      if (!ui || !ui.host.isConnected) { ui = null; buildUI(); }
      if (isOpen && !document.documentElement.classList.contains('horde-open')) applyOpen();
    } catch (e) { console.error('[Horde] erreur de rattachement :', e); }
  }, 2000);

  try {
    GM_registerMenuCommand('Ouvrir le panneau Horde', () => { buildUI(); setOpen(true); });
    GM_registerMenuCommand('Diagnostic panneau IA externe', () => { buildUI(); setOpen(true); diagnoseExternalAI(); });
  } catch (e) { console.error('[Horde] menu indisponible :', e); }

  console.log('[Horde] v2.6.5 chargé sur', location.hostname);
})();
