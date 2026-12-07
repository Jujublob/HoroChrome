// HoroChrome — content script : décrit la page en texte pur (étiquettes A, B, C...),
// dessine une souris virtuelle indépendante de la vraie, et exécute les actions de l'IA.
// Chaque description (snapshot) porte un numéro de génération : une action n'est exécutée
// que si l'élément visé est toujours le même (sécurité si la page change entre-temps).

(() => {
  if (window.__horochrome) return;
  window.__horochrome = true;

  const MAX_ELEMENTS = 90;
  const MAX_TEXT_CHARS = 7000;
  const CURSOR_MS = 380;

  const state = {
    gen: 0,
    labels: new Map(),
    badgesOn: false,
    badgeLayer: null,
    cursor: null,
    cursorLabel: null
  };

  // ---------- utilitaires ----------

  const clip = (s, n) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };

  function labelFor(i) {
    let s = '';
    i++;
    while (i > 0) { i--; s = String.fromCharCode(65 + (i % 26)) + s; i = Math.floor(i / 26); }
    return s;
  }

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

  // Verrou d'identité : si l'un de ces attributs change, l'élément est considéré comme perdu.
  function fingerprint(el) {
    return JSON.stringify({
      t: el.tagName,
      id: el.id || '',
      cls: (el.classList && el.classList.length) ? el.classList[0] : '',
      nm: nameOf(el),
      ro: roleOf(el)
    });
  }

  // ---------- snapshot (page -> texte) ----------

  const INTERACTIVE = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="checkbox"]', '[role="radio"]',
    '[role="menuitem"]', '[role="combobox"]', '[role="switch"]', '[role="option"]',
    '[onclick]', '[contenteditable="true"]', '[contenteditable=""]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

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

    renderBadges();
    return { gen: state.gen, text: out, count: lines.length };
  }

  // ---------- badges d'étiquettes (facultatif) ----------

  function renderBadges() {
    if (state.badgeLayer) { state.badgeLayer.remove(); state.badgeLayer = null; }
    if (!state.badgesOn) return;
    const layer = document.createElement('div');
    layer.id = 'horo-badges';
    layer.style.cssText = 'position:absolute;top:0;left:0;z-index:2147483645;pointer-events:none;';
    for (const [label, rec] of state.labels) {
      const el = rec.el;
      if (!el.isConnected || !visible(el)) continue;
      const r = el.getBoundingClientRect();
      const b = document.createElement('div');
      b.textContent = label;
      b.style.cssText = `position:absolute;left:${r.left + scrollX}px;top:${Math.max(0, r.top + scrollY - 16)}px;` +
        'background:#5b3df5;color:#fff;font:bold 10px/14px monospace;padding:0 4px;border-radius:3px;pointer-events:none;';
      layer.appendChild(b);
    }
    document.documentElement.appendChild(layer);
    state.badgeLayer = layer;
  }

  // ---------- souris virtuelle ----------

  function ensureCursor() {
    if (state.cursor) return state.cursor;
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

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
    if (!rec || rec.gen !== gen) return { ok: false, err: `étiquette ${label} inconnue (description expirée)` };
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

  // Point d'entrée : exécute une action de l'IA (avec vérification préalable de l'élément).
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

  function setBadges(on) {
    state.badgesOn = !!on;
    renderBadges();
  }

  // ---------- messagerie ----------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case 'horo_ping':
        sendResponse({ ok: true });
        return false;
      case 'horo_snapshot': {
        const snap = snapshot();
        snap.url = location.href;
        sendResponse(snap);
        return false;
      }
      case 'horo_act':
        act(msg.action).then(sendResponse);
        return true;
      case 'horo_badges':
        setBadges(msg.on);
        sendResponse({ ok: true });
        return false;
      case 'horo_cursor_off':
        if (state.cursor) state.cursor.style.opacity = '0';
        setCursorText('');
        sendResponse({ ok: true });
        return false;
    }
    return false;
  });
})();
