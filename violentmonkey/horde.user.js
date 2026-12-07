// ==UserScript==
// @name         ChromHorde (Violentmonkey)
// @namespace    chromhorde
// @version      1.1.0
// @description  Agent IA Horde dans le navigateur. Version Violentmonkey : lit la page en texte pur avec étiquettes, clique avec une souris virtuelle, tape au clavier et navigue — la tâche reprend automatiquement après chaque navigation.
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
// @noframes
// @run-at       document-idle
// ==/UserScript==

// Horde (userscript Violentmonkey) — même protocole que l'extension ChromHorde :
// page -> texte étiqueté (A, B, C...), réponses = lignes d'action (CLIC, ECRIS, TOUCHE,
// OUVRE, SCROLL, FIN), souris virtuelle animée, sécurité anti-changement de page.
// Différence avec l'extension : pas de groupe d'onglets ni de panneau latéral Chrome.
// Horde travaille dans l'onglet courant ; après une navigation (clic sur un lien, OUVRE),
// l'état de la tâche est conservé via GM_setValue et la boucle reprend sur la nouvelle page.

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
  const MAX_STEPS = 15;
  const MAX_ACTIONS_PER_TURN = 8;
  const REPLY_TOKENS = 700;
  const PROMPT_BUDGET_CHARS = 8000;
  const MAX_ELEMENTS = 90;
  const MAX_TEXT_CHARS = 7000;
  const CURSOR_MS = 380;
  const TASK_KEY = 'hordeTask';
  const RESUME_DELAY_MS = 1200;

  // ---------- état ----------

  const settings = {
    key: GM_getValue('hordeKey', ANON_KEY),
    model: GM_getValue('hordeModel', FALLBACK_MODELS[0])
  };

  let modelsCache = null;

  // État de la tâche : persiste à travers les navigations via GM_setValue.
  let task = null;

  const state = {
    gen: 0,
    labels: new Map(),
    cursor: null,
    cursorLabel: null
  };

  const clip = (s, n) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // ---------- persistance de la tâche ----------

  function saveTask() {
    if (!task) { GM_deleteValue(TASK_KEY); return; }
    GM_setValue(TASK_KEY, {
      active: task.running,
      goal: task.goal,
      history: task.history.slice(-8),
      pending: task.pending,
      step: task.step
    });
  }

  function loadTask() {
    const d = GM_getValue(TASK_KEY, null);
    if (!d || !d.active) return null;
    return {
      running: true,
      goal: d.goal || '',
      history: Array.isArray(d.history) ? d.history : [],
      pending: d.pending || '',
      step: d.step || 0,
      log: []
    };
  }

  function clearTask() {
    task = null;
    GM_deleteValue(TASK_KEY);
  }

  // ---------- API AI Horde (via GM_xmlhttpRequest) ----------

  function gmFetchJson(url, options) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: options.method || 'GET',
        url,
        headers: options.headers || {},
        data: options.body || undefined,
        timeout: options.timeout || TIMEOUT_MS,
        responseType: 'text',
        onload: (r) => resolve({ status: r.status, text: r.responseText }),
        onerror: () => reject(new Error('erreur réseau')),
        ontimeout: () => reject(new Error('délai dépassé'))
      });
    });
  }

  async function hordeChat(model, messages, key) {
    try {
      const r = await gmFetchJson(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages, temperature: 0.25, max_tokens: REPLY_TOKENS })
      });
      if (r.status < 200 || r.status >= 300) {
        let m = (r.text || '').slice(0, 300);
        try { const j = JSON.parse(m || r.text); m = j?.error?.message || j?.error || j?.message || m; } catch {}
        throw new Error(`AI Horde (${r.status}) : ${m}`);
      }
      const d = JSON.parse(r.text);
      if (!d.choices?.length) throw new Error("Réponse inattendue de l'API (aucun 'choices').");
      return d.choices[0].message?.content || '';
    } catch (e) {
      throw new Error(`AI Horde : ${e.message}`);
    }
  }

  async function listModels() {
    if (modelsCache && modelsCache.length) return modelsCache;
    try {
      const r = await gmFetchJson(MODELS_URL, {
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

  // ---------- prompt système ----------

  function systemPrompt() {
    return [
      "Tu es Horde, l'agent IA du userscript Violentmonkey « Horde ». Tu réponds en français, sauf si l'utilisateur écrit dans une autre langue.",
      "Tu agis dans l'onglet courant du navigateur de l'utilisateur. Après une navigation, ta tâche reprend automatiquement : ne t'en inquiète pas.",
      "La page te parvient en TEXTE PUR (jamais d'image) : chaque élément interactif porte une ÉTIQUETTE (A, B, ... Z, AA, AB...). Tu agis uniquement par étiquettes — jamais au pixel.",
      '',
      'PROTOCOLE DE RÉPONSE — uniquement des lignes d\'action, dans l\'ordre d\'exécution :',
      'CLIC <étiquette>                  clique l\'élément (ex : CLIC B)',
      'ECRIS <étiquette> "texte"         clique l\'élément puis y écrit le texte (remplace le contenu)',
      'ECRIS+ <étiquette> "texte"        ajoute le texte à la fin du contenu existant',
      'TOUCHE <touche>                   Entrée, Tab, Échap, Haut, Bas, Gauche, Droite, Espace, Suppr',
      'OUVRE "https://..."               navigue vers cette URL (même onglet) ; sa description t\'arrive au tour suivant',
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
      '- Reste strictement dans la tâche demandée. Une liste déroulante se remplit avec ECRIS + le texte exact du choix.',
      '- Réponds UNIQUEMENT avec des lignes d\'action du protocole (aucune prose, aucun bloc de code), sauf le texte entre guillemets.'
    ].join('\n');
  }

  // ---------- parsing tolérant de la réponse (identique à l'extension) ----------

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

  // ---------- description de la page (snapshot) ----------

  const INTERACTIVE = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="checkbox"]', '[role="radio"]',
    '[role="menuitem"]', '[role="combobox"]', '[role="switch"]', '[role="option"]',
    '[onclick]', '[contenteditable="true"]', '[contenteditable=""]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) < 0.05) return false;
    if (el.closest('[aria-hidden="true"], hidden')) return false;
    return true;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
  }

  function roleOf(el) {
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
    if (el.tagName === 'IMG') return clip(el.getAttribute('alt') || '', 70);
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
    const nodes = document.querySelectorAll('h1, h2, h3, p, li, th, caption');
    for (const n of nodes) {
      if (parts.length > 40) break;
      if (!visible(n)) continue;
      if (n.closest(INTERACTIVE)) continue;
      const t = clip(n.textContent, 120);
      if (!t || t.length < 3) continue;
      const tag = n.tagName.toLowerCase();
      if (tag === 'p' || tag === 'li') { if (t.length < 25) continue; parts.push(t); }
      else parts.push((tag === 'h1' ? '# ' : tag === 'h2' ? '## ' : tag === 'h3' ? '### ' : '') + t);
    }
    return parts;
  }

  function snapshot() {
    state.gen++;
    state.labels.clear();

    const seen = new Set();
    const els = [];
    for (const el of document.querySelectorAll(INTERACTIVE)) {
      if (els.length >= MAX_ELEMENTS) break;
      if (seen.has(el) || !visible(el)) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight + 200) continue;
      seen.add(el);
      els.push(el);
    }
    els.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (Math.floor(ra.top / 60) - Math.floor(rb.top / 60)) || (ra.left - rb.left);
    });

    const lines = [];
    let used = 0;
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const label = labelFor(i);
      const role = roleOf(el);
      const name = nameOf(el);
      let desc = `${label} = ${role}` + (name ? ` « ${name} »` : '');
      if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) desc += el.checked ? ' [coché]' : ' [non coché]';
      if (el instanceof HTMLSelectElement) desc += ` [${el.options.length} choix]`;
      if (!inViewport(el)) desc += ' (hors écran, défilement nécessaire)';
      const cost = desc.length + 1;
      if (used + cost > MAX_TEXT_CHARS) break;
      used += cost;
      lines.push(desc);
      state.labels.set(label, { el, fp: fingerprint(el), gen: state.gen });
    }

    const ctx = [];
    let ctxUsed = Math.max(0, 1600 - used);
    for (const t of collectContextText()) {
      const cost = t.length + 1;
      if (ctxUsed - cost < 0) break;
      ctxUsed -= cost;
      ctx.push(t);
    }

    const out = [
      `PAGE : ${clip(document.title, 100)}`,
      `URL : ${location.href.slice(0, 200)}`,
      '',
      '[CONTENU PRINCIPAL]',
      ...(ctx.length ? ctx : ['(vide)']),
      '',
      '[ÉLÉMENTS INTERACTIFS — étag. = étiquette à utiliser dans tes actions]',
      ...(lines.length ? lines : ['(aucun élément interactif visible)'])
    ].join('\n');

    return { gen: state.gen, text: out };
  }

  function labelFor(i) {
    let s = '';
    i++;
    while (i > 0) { i--; s = String.fromCharCode(65 + (i % 26)) + s; i = Math.floor(i / 26); }
    return s;
  }

  // ---------- souris virtuelle ----------

  function ensureCursor() {
    if (state.cursor && state.cursor.isConnected) return state.cursor;
    const c = document.createElement('div');
    c.id = 'horo-cursor';
    c.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;' +
      'transition:transform 380ms cubic-bezier(.3,.7,.3,1),opacity .2s;opacity:0;will-change:transform;';
    c.innerHTML =
      '<svg width="22" height="22" viewBox="0 0 22 22">' +
      '<path d="M4 2 L4 17 L8.2 13.4 L10.8 19.4 L13.4 18.2 L10.8 12.4 L16 12 Z" ' +
      'fill="#5b3df5" stroke="#fff" stroke-width="1.4"/></svg>' +
      '<div id="horo-cursor-label" style="position:absolute;left:14px;top:16px;background:#5b3df5;color:#fff;' +
      'font:bold 11px/16px system-ui,sans-serif;padding:1px 6px;border-radius:8px;white-space:nowrap;display:none;"></div>';
    document.documentElement.appendChild(c);
    state.cursor = c;
    state.cursorLabel = c.querySelector('#horo-cursor-label');
    return c;
  }

  function setCursorText(txt) {
    ensureCursor();
    state.cursorLabel.textContent = txt || '';
    state.cursorLabel.style.display = txt ? 'block' : 'none';
  }

  async function moveCursorTo(el) {
    const c = ensureCursor();
    const r = el.getBoundingClientRect();
    const x = Math.min(innerWidth - 4, Math.max(4, r.left + r.width / 2));
    const y = Math.min(innerHeight - 4, Math.max(4, r.top + r.height / 2));
    c.style.opacity = '1';
    c.style.transform = `translate(${x - 2}px, ${y - 2}px)`;
    await sleep(CURSOR_MS);
  }

  async function cursorClickFx() {
    const c = state.cursor;
    if (!c) return;
    const ring = document.createElement('div');
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(c.style.transform || '') || [0, '10', '10'];
    ring.style.cssText = `position:fixed;left:${m[1]}px;top:${m[2]}px;width:14px;height:14px;margin:-7px 0 0 -7px;` +
      'border:2px solid #5b3df5;border-radius:50%;z-index:2147483646;pointer-events:none;' +
      'animation:horo-ripple .5s ease-out forwards;';
    const st = document.createElement('style');
    st.textContent = '@keyframes horo-ripple{from{transform:scale(.4);opacity:1}to{transform:scale(2.4);opacity:0}}';
    document.documentElement.appendChild(st);
    document.documentElement.appendChild(ring);
    setTimeout(() => { ring.remove(); st.remove(); }, 550);
    await sleep(120);
  }

  // ---------- exécution des actions ----------

  function mouseEvents(el) {
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove',
      'pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup']) {
      try { el.dispatchEvent(type.startsWith('pointer') ? new PointerEvent(type, opts) : new MouseEvent(type, opts)); } catch {}
    }
  }

  function verify(label, gen) {
    const rec = state.labels.get(label);
    if (!rec) return { ok: false, err: `étiquette ${label} inexistante : utilise UNIQUEMENT une étiquette listée dans [ÉLÉMENTS INTERACTIFS] de la description` };
    if (rec.gen !== gen) return { ok: false, err: `étiquette ${label} périmée : la description a changé, réobserve la nouvelle` };
    const el = rec.el;
    if (!el || !el.isConnected) return { ok: false, err: `l'élément ${label} a disparu (la page a changé)` };
    if (fingerprint(el) !== rec.fp) return { ok: false, err: `l'élément ${label} n'est plus le même (la page a changé)` };
    if (!visible(el)) return { ok: false, err: `l'élément ${label} n'est plus visible` };
    return { ok: true, el };
  }

  function doClick(el) {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    mouseEvents(el);
    const tag = el.tagName;
    if ((tag === 'INPUT' && ['checkbox', 'radio', 'submit', 'reset'].includes(el.type)) || tag === 'OPTION') {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, button: 0 }));
    }
    return 'cliqué';
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  async function doType(el, text, append) {
    if (el instanceof HTMLInputElement && (el.type === 'password' || el.type === 'file')) {
      return { ok: false, err: el.type === 'password' ? 'interdit : champ mot de passe' : 'champ fichier non pris en charge' };
    }
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.focus();
    if (el.isContentEditable) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      const range = document.createRange();
      range.selectNodeContents(el);
      if (!append) { range.deleteContents(); }
      else { range.collapse(false); }
      sel.addRange(range);
      document.execCommand('insertText', false, text);
      return 'texte écrit (zone éditable)';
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
    setNativeValue(el, append ? el.value + text : text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    for (const ch of text.slice(-1)) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
    }
    return `texte écrit dans « ${clip(nameOf(el) || 'champ', 30)} »`;
  }

  const KEYMAP = {
    'entree': 'Enter', 'enter': 'Enter', 'entrée': 'Enter', 'retour': 'Enter',
    'tab': 'Tab', 'echap': 'Escape', 'échap': 'Escape', 'escape': 'Escape', 'esc': 'Escape',
    'haut': 'ArrowUp', 'up': 'ArrowUp', 'bas': 'ArrowDown', 'down': 'ArrowDown',
    'gauche': 'ArrowLeft', 'left': 'ArrowLeft', 'droite': 'ArrowRight', 'right': 'ArrowRight',
    'espace': ' ', 'space': ' ', 'suppr': 'Delete', 'delete': 'Delete', 'retourarriere': 'Backspace', 'backspace': 'Backspace'
  };

  function doKey(el, name) {
    const key = KEYMAP[name.toLowerCase()] || name;
    const target = el && el.isConnected ? el : document.activeElement;
    const opts = { key, bubbles: true, cancelable: true };
    target.dispatchEvent(new KeyboardEvent('keydown', opts));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (key === 'Enter' && target instanceof HTMLInputElement && target.form && target.type !== 'textarea') {
      if (typeof target.form.requestSubmit === 'function') target.form.requestSubmit();
    }
    if (key === 'Enter' && target instanceof HTMLTextAreaElement) {
      document.execCommand('insertLineBreak');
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
    try {
      if (type === 'click') {
        setCursorText(label);
        await moveCursorTo(el);
        await cursorClickFx();
        return { ok: true, msg: `${label} : ${doClick(el)}` };
      }
      if (type === 'type') {
        setCursorText(label || '');
        if (el) await moveCursorTo(el);
        const r = await doType(el, text, append);
        if (typeof r === 'string') return { ok: true, msg: r };
        return r;
      }
      if (type === 'key') return { ok: true, msg: doKey(el, key) };
      if (type === 'scroll') return { ok: true, msg: await scrollPage(dir), scrolled: true };
      return { ok: false, err: `action inconnue : ${type}` };
    } catch (e) {
      return { ok: false, err: `erreur : ${e && e.message ? e.message : e}` };
    }
  }

  // ---------- panneau (interface) ----------

  GM_addStyle(`
    #horde-panel, #horde-panel * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
    #horde-btn {
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483645;
      width: 46px; height: 46px; border-radius: 50%; border: 0; cursor: pointer;
      background: linear-gradient(120deg, #6d4aff, #8b5cf6); color: #fff; font-size: 20px;
      box-shadow: 0 2px 14px rgba(109, 74, 255, 0.5);
    }
    #horde-btn:hover { filter: brightness(1.15); }
    #horde-panel {
      position: fixed; right: 16px; bottom: 70px; z-index: 2147483646;
      width: 380px; max-width: calc(100vw - 24px); height: 520px; max-height: calc(100vh - 100px);
      background: #14121d; color: #eae7f4; border: 1px solid #37305a; border-radius: 14px;
      display: flex; flex-direction: column; overflow: hidden;
      box-shadow: 0 8px 40px rgba(0, 0, 0, 0.55);
    }
    #horde-panel.hidden { display: none; }
    .horde-head {
      display: flex; align-items: center; justify-content: space-between;
      padding: 9px 12px; background: linear-gradient(120deg, #2a1d5e, #1c1928);
      border-bottom: 1px solid #37305a;
    }
    .horde-brand { display: flex; align-items: baseline; gap: 7px; }
    .horde-brand .name { font-weight: 800; font-size: 14px; letter-spacing: 1px; }
    .horde-brand .sub { color: #9d97b5; font-size: 10px; }
    .horde-head button {
      background: #262238; color: #eae7f4; border: 1px solid #3d3760; border-radius: 7px;
      width: 26px; height: 26px; cursor: pointer; font-size: 12px;
    }
    .horde-head button:hover { border-color: #8f75ff; }
    .horde-log { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 7px; }
    .horde-msg { border-radius: 11px; padding: 7px 10px; max-width: 92%; white-space: pre-wrap; word-break: break-word; font-size: 12px; line-height: 1.45; }
    .horde-msg.user { align-self: flex-end; background: linear-gradient(120deg, #6d4aff, #7c3aed); color: #fff; border-bottom-right-radius: 4px; }
    .horde-msg.ai { align-self: flex-start; background: #1c1928; border: 1px solid #332e4a; border-bottom-left-radius: 4px; }
    .horde-msg.act { align-self: flex-start; background: #14231c; color: #34d399; border: 1px solid #1e3a2c; font-family: ui-monospace, monospace; font-size: 11px; padding: 3px 9px; }
    .horde-msg.warn { align-self: stretch; background: #3a3010; color: #fbbf24; font-size: 11px; }
    .horde-msg.error { align-self: stretch; background: #3d1414; color: #f87171; font-size: 11px; }
    .horde-msg.done { align-self: stretch; background: linear-gradient(120deg, #10331f, #14532d); color: #34d399; font-weight: 600; }
    .horde-status { padding: 4px 12px; color: #9d97b5; font-size: 11px; }
    .horde-status.run { color: #8f75ff; }
    .horde-status.think { color: #fbbf24; }
    .horde-status.done { color: #34d399; }
    .horde-status.error, .horde-status.stopped { color: #f87171; }
    .horde-foot { border-top: 1px solid #332e4a; background: #1c1928; padding: 8px 10px; display: flex; gap: 7px; align-items: flex-end; }
    #horde-in {
      flex: 1; background: #262238; color: #eae7f4; border: 1px solid #3d3760; border-radius: 9px;
      padding: 8px 9px; resize: none; font: 12px/1.4 inherit; color-scheme: dark;
    }
    #horde-in:focus { outline: 1px solid #8f75ff; }
    .horde-foot button { width: 34px; height: 34px; border: 0; border-radius: 9px; cursor: pointer; color: #fff; font-size: 13px; }
    #horde-send { background: linear-gradient(120deg, #6d4aff, #7c3aed); box-shadow: 0 0 8px rgba(109, 74, 255, 0.35); }
    #horde-send.hidden, #horde-stop.hidden { display: none; }
    #horde-stop { background: #7f1d1d; }
    #horde-settings {
      padding: 9px 12px; background: #1c1928; border-bottom: 1px solid #332e4a;
      display: flex; flex-direction: column; gap: 5px; font-size: 11px; color: #9d97b5;
    }
    #horde-settings.hidden { display: none; }
    #horde-settings select, #horde-settings input {
      background: #262238; color: #eae7f4; border: 1px solid #3d3760; border-radius: 7px;
      padding: 5px 7px; font-size: 11px; color-scheme: dark;
    }
    #horde-settings button {
      background: linear-gradient(120deg, #6d4aff, #8b5cf6); color: #fff; border: 0;
      border-radius: 7px; padding: 6px; cursor: pointer; font-weight: 700;
    }
  `);

  let ui = null;

  function buildUI() {
    if (ui) return ui;

    const btn = document.createElement('button');
    btn.id = 'horde-btn';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" style="display:block;margin:auto;pointer-events:none;">' +
      '<path d="M4 3 L4 12 Q4 17 8 19 L6 22 L9 22 L11 19.6 Q12 19.8 13 19.6 L15 22 L18 22 L16 19 Q20 17 20 12 L20 3 L16.5 6.5 L7.5 6.5 Z" fill="currentColor"/></svg>';
    btn.title = 'ChromHorde';
    document.documentElement.appendChild(btn);

    const panel = document.createElement('div');
    panel.id = 'horde-panel';
    panel.className = 'hidden';
    panel.innerHTML = `
      <div class="horde-head">
        <div class="horde-brand"><span class="name">Horde</span><span class="sub">---</span></div>
        <div style="display:flex;gap:5px;">
          <button id="horde-clear" title="Nouvelle tâche">✚</button>
          <button id="horde-gear" title="Réglages">⚙</button>
          <button id="horde-close" title="Fermer">✕</button>
        </div>
      </div>
      <div id="horde-settings" class="hidden">
        <label>Modèle AI Horde</label>
        <select id="horde-model"></select>
        <label>Clé API Horde (vide = clé anonyme)</label>
        <input id="horde-key" type="password" placeholder="0000000000" autocomplete="off" />
        <button id="horde-save">Enregistrer</button>
      </div>
      <div class="horde-log" id="horde-log"></div>
      <div class="horde-status" id="horde-status">Prêt. Horde agit dans cet onglet ; il reprend sa tâche après chaque navigation.</div>
      <div class="horde-foot">
        <textarea id="horde-in" rows="2" placeholder="Ex : ouvre google.com, cherche un vol Paris–Rome en mai et garde le moins cher ouvert"></textarea>
        <button id="horde-send" title="Lancer Horde">▶</button>
        <button id="horde-stop" title="Arrêter Horde" class="hidden">■</button>
      </div>
    `;
    document.documentElement.appendChild(panel);

    ui = { btn, panel, log: panel.querySelector('#horde-log'), status: panel.querySelector('#horde-status'),
      in: panel.querySelector('#horde-in'), send: panel.querySelector('#horde-send'), stop: panel.querySelector('#horde-stop'),
      settings: panel.querySelector('#horde-settings'), model: panel.querySelector('#horde-model'), key: panel.querySelector('#horde-key') };

    btn.addEventListener('click', () => panel.classList.toggle('hidden'));
    panel.querySelector('#horde-close').addEventListener('click', () => panel.classList.add('hidden'));
    panel.querySelector('#horde-clear').addEventListener('click', () => { clearTask(); ui.log.innerHTML = ''; setStatus('idle'); });
    panel.querySelector('#horde-gear').addEventListener('click', async () => {
      ui.settings.classList.toggle('hidden');
      if (!ui.settings.classList.contains('hidden') && !ui.model.options.length) {
        const models = await listModels();
        ui.model.innerHTML = '';
        for (const m of models) {
          const o = document.createElement('option');
          o.value = m;
          o.textContent = m.split('/').pop();
          ui.model.appendChild(o);
        }
        ui.model.value = settings.model;
      }
    });
    panel.querySelector('#horde-save').addEventListener('click', () => {
      settings.model = ui.model.value || settings.model;
      if (ui.key.value.trim()) settings.key = ui.key.value.trim();
      GM_setValue('hordeModel', settings.model);
      GM_setValue('hordeKey', settings.key);
      ui.key.value = '';
      ui.key.placeholder = settings.key === ANON_KEY ? '0000000000 (anonyme)' : 'clé enregistrée';
      addMsg('done', 'Réglages enregistrés.');
      ui.settings.classList.add('hidden');
    });

    ui.send.addEventListener('click', send);
    ui.in.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    ui.stop.addEventListener('click', () => {
      if (task) { task.running = false; saveTask(); }
      addMsg('warn', 'Arrêt demandé.');
      setStatus('stopped');
      refreshButtons();
    });

    return ui;
  }

  function addMsg(kind, text) {
    const u = buildUI();
    const d = document.createElement('div');
    d.className = 'horde-msg ' + kind;
    d.textContent = text;
    u.log.appendChild(d);
    u.log.scrollTop = u.log.scrollHeight;
  }

  const STATUS_TEXT = {
    idle: 'Prêt. Horde agit dans cet onglet.',
    run: (n) => `Horde agit… (étape ${n})`,
    think: (n) => `Horde réfléchit… (étape ${n})`,
    done: 'Tâche terminée ✔',
    stopped: 'Arrêté.',
    error: 'Une erreur est survenue — voir le journal.'
  };

  function setStatus(status, step) {
    const u = buildUI();
    u.status.className = 'horde-status ' + status;
    const t = STATUS_TEXT[status];
    u.status.textContent = typeof t === 'function' ? t(step || 1) : (t || '');
  }

  function refreshButtons() {
    const u = buildUI();
    const busy = !!(task && task.running);
    u.stop.classList.toggle('hidden', !busy);
    u.send.classList.toggle('hidden', busy);
  }

  async function send() {
    const u = buildUI();
    const text = u.in.value.trim();
    if (!text) return;
    if (task && task.running) { addMsg('warn', 'Horde travaille déjà — arrête-le d\'abord (■).'); return; }
    u.in.value = '';
    addMsg('user', text);
    task = { running: true, goal: text, history: [], pending: '', step: 0, log: [] };
    saveTask();
    refreshButtons();
    runLoop().catch(e => { addMsg('error', `Erreur interne : ${e.message}`); setStatus('error'); task && (task.running = false); saveTask(); refreshButtons(); });
  }

  // ---------- boucle de l'agent ----------

  async function runLoop() {
    if (!task) return;
    while (task.running && task.step < MAX_STEPS) {
      task.step++;
      setStatus('run', task.step);
      saveTask();

      const snap = snapshot();

      if (task.pending) {
        task.history.push({ role: 'user', content: task.pending + '\n\nNOUVELLE DESCRIPTION DE LA PAGE :\n' + snap.text });
        task.pending = '';
      } else {
        task.history.push({ role: 'user', content: task.goal + '\n\nDESCRIPTION DE LA PAGE :\n' + snap.text });
      }

      let text;
      try {
        setStatus('think', task.step);
        text = await hordeChat(settings.model, [{ role: 'system', content: systemPrompt() }, ...fitHistory(task.history)], settings.key);
      } catch (e) {
        addMsg('error', `Erreur IA : ${e.message}`);
        setStatus('error');
        task.running = false;
        saveTask();
        refreshButtons();
        return;
      }
      if (!task.running) { saveTask(); refreshButtons(); return; }

      task.history.push({ role: 'assistant', content: text });
      const parsed = parseActions(text);
      for (const p of parsed.prose) addMsg('ai', p);

      if (parsed.done) {
        addMsg('done', parsed.done);
        setStatus('done');
        task.running = false;
        saveTask();
        refreshButtons();
        return;
      }
      if (!parsed.actions.length) {
        task.pending = "Ta réponse ne contenait aucune action comprise. Réponds UNIQUEMENT avec des lignes du protocole (CLIC, ECRIS, TOUCHE, OUVRE, SCROLL, FIN).";
        addMsg('warn', 'Aucune action comprise dans la réponse, nouvelle demande envoyée à l\'IA.');
        saveTask();
        continue;
      }

      const results = [];
      for (const a of parsed.actions.slice(0, MAX_ACTIONS_PER_TURN)) {
        if (!task.running) break;

        // OUVRE : navigue dans le même onglet. La tâche est persistée et reprendra
        // automatiquement sur la nouvelle page (chargée par le même userscript).
        if (a.type === 'open') {
          results.push(`OK : navigation vers : ${a.url}`);
          addMsg('act', `Navigation : ${a.url}`);
          task.pending = 'RÉSULTAT DE TES ACTIONS :\n' + results.join('\n') + '\n(ta tâche reprend automatiquement sur la nouvelle page)';
          task.running = true;
          saveTask();
          location.assign(a.url);
          return;
        }

        let r;
        try {
          r = await act({ ...a, gen: snap.gen });
        } catch (e) {
          r = { ok: false, err: 'erreur pendant l\'action' };
        }
        if (r && r.ok) {
          results.push(`OK : ${r.msg}`);
          addMsg('act', r.msg);
          if (r.scrolled) { results.push('Page défilée : utilise les nouvelles étiquettes au tour suivant.'); break; }
        } else {
          const err = (r && (r.err || r.msg)) || 'échec';
          results.push(`ÉCHEC : ${err}`);
          addMsg('warn', err);
          results.push('La page a probablement changé : utilise la NOUVELLE description ci-dessous.');
          break;
        }
      }

      if (state.cursor) state.cursor.style.opacity = '0';
      task.pending = 'RÉSULTAT DE TES ACTIONS :\n' + results.join('\n');
      saveTask();
    }

    if (task && task.running) {
      addMsg('warn', `Limite de ${MAX_STEPS} étapes atteinte. Relance une tâche pour continuer.`);
      setStatus('stopped');
      task.running = false;
      saveTask();
    }
    refreshButtons();
  }

  // ---------- reprise après navigation ----------

  function resume() {
    const saved = loadTask();
    if (!saved) return;
    task = saved;
    buildUI();
    addMsg('warn', `Reprise de la tâche (étape ${task.step}) : « ${clip(task.goal, 80)} »`);
    setStatus('run', task.step);
    refreshButtons();
    setTimeout(() => {
      runLoop().catch(e => { addMsg('error', `Erreur interne : ${e.message}`); setStatus('error'); task && (task.running = false); saveTask(); refreshButtons(); });
    }, RESUME_DELAY_MS);
  }

  // ---------- démarrage robuste ----------

  // Les pages dynamiques (SPA) ou un DOM non prêt peuvent empêcher l'injection : on
  // retente au DOMContentLoaded, au load, et on ré-attache le bouton s'il disparaît.
  function boot() {
    try {
      buildUI();
      resume();
    } catch (e) {
      console.error('[Horde] erreur au démarrage :', e);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
  window.addEventListener('load', boot);
  setInterval(() => {
    try {
      if (!ui || !ui.btn.isConnected) { ui = null; buildUI(); }
    } catch (e) { console.error('[Horde] erreur de ré-attachement :', e); }
  }, 2000);

  // Bouton dans le menu de l'icône Violentmonkey (là où sont les extensions) :
  // clic sur l'icône Violentmonkey → « Ouvrir le panneau Horde ».
  try {
    GM_registerMenuCommand('Ouvrir le panneau Horde', () => {
      buildUI();
      ui.panel.classList.remove('hidden');
      ui.log.scrollTop = ui.log.scrollHeight;
    });
  } catch (e) { console.error('[Horde] menu indisponible :', e); }

  console.log('[Horde] script chargé sur', location.hostname);
})();
