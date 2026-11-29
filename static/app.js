'use strict';

const $ = (s) => document.querySelector(s);
let V = 0;          // version d'état connue
let S = null;       // dernier état reçu
let ctrl = null;    // AbortController du long-poll en cours
const nodes = new Map();
let firstRender = true;

// ---------------------------------------------------------------- helpers
function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) if (c != null) el.append(c);
  return el;
}
const btn = (label, onclick, cls = '') => h('button', { class: 'btn small ' + cls, onclick }, label);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, body) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-WT': '1' },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Erreur ' + r.status);
  return j;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

function fmtSize(n) {
  if (n < 1024) return n + ' o';
  const u = ['Ko', 'Mo', 'Go'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < 2);
  return n.toFixed(n < 10 ? 1 : 0).replace('.', ',') + ' ' + u[i];
}
function fmtTime(ts) {
  const d = new Date(ts * 1000);
  const hm = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? hm
    : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) + ' ' + hm;
}
function ago(sec) {
  if (sec < 60) return 'en ligne';
  if (sec < 3600) return `vu il y a ${Math.floor(sec / 60)} min`;
  if (sec < 86400) return `vu il y a ${Math.floor(sec / 3600)} h`;
  return `vu il y a ${Math.floor(sec / 86400)} j`;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;
function asUrl(text) {
  const t = text.trim();
  return /^https?:\/\/\S+$/i.test(t) ? t : null;
}
function linkify(text) {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    frag.append(text.slice(last, m.index));
    frag.append(h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer' }, m[0]));
    last = m.index + m[0].length;
  }
  frag.append(text.slice(last));
  return frag;
}

async function copy(text, el) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  if (!ok) {
    // en http sur le réseau local, l'API clipboard n'est pas dispo : méthode de secours
    const ta = h('textarea', { readonly: true });
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
  }
  if (el) {
    const old = el.textContent;
    el.textContent = ok ? 'Copié ✓' : 'Échec';
    setTimeout(() => (el.textContent = old), 1400);
  }
}

function guessName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  const m = ua.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build|\))/);
  if (m && m[1] && !/^K$/.test(m[1])) return m[1].trim().slice(0, 40);
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'PC Windows';
  if (/Mac/.test(ua)) return 'Mac';
  return 'Appareil';
}

// ---------------------------------------------------------------- boucle d'état (long-poll)
async function loop() {
  for (;;) {
    ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 35000);
    try {
      const r = await fetch('/api/state?v=' + V, { cache: 'no-store', signal: ctrl.signal });
      if (!r.ok) throw new Error(r.status);
      const s = await r.json();
      V = s.v;
      S = s;
      setOnline(true);
      render();
    } catch (e) {
      if (e.name !== 'AbortError') {
        setOnline(false);
        V = 0;
        await sleep(2000);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
// au retour sur l'onglet (mobile en veille), on force une resynchro
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { V = 0; ctrl && ctrl.abort(); updateTitle(); }
});

function setOnline(on) {
  $('#dot').className = 'dot ' + (on ? 'on' : 'off');
  if (!on) $('#who').textContent = 'PC injoignable…';
}

// ---------------------------------------------------------------- rendu
function show(id, on) { $('#view-' + id).hidden = !on; }

function render() {
  const role = S.role;
  show('join', role === 'new');
  show('wait', role === 'pending');
  show('denied', role === 'denied' || role === 'revoked');
  show('main', role === 'admin' || role === 'approved');

  $('#who').textContent =
    role === 'admin' ? 'Ce PC (hôte)' :
    role === 'approved' ? 'Connecté : ' + S.me.name :
    role === 'pending' ? 'En attente…' : 'Non autorisé';

  if (role === 'new') {
    const inp = $('#join-name');
    if (!inp.value) inp.value = localStorageGet('wt_name') || guessName();
  }
  if (role === 'pending') $('#wait-code').textContent = S.me.code;
  if (role === 'denied' || role === 'revoked') {
    const rev = role === 'revoked';
    $('#denied-title').textContent = rev ? 'Accès retiré' : 'Demande refusée';
    $('#denied-text').textContent = rev ? "Le PC a retiré l'accès de cet appareil." : "Le PC a refusé l'accès à cet appareil.";
  }
  if (role === 'admin' || role === 'approved') {
    renderFeed(S.items || []);
    $('#admin').hidden = role !== 'admin';
    if (role === 'admin') renderAdmin(S.admin);
  }
  updateTitle();
  firstRender = false;
}

// Les éléments envoyés ensemble (même « batch ») forment un seul message.
function groupItems(items) {
  const groups = new Map();
  for (const it of items) {
    const key = it.batch ? 'b:' + it.from_id + ':' + it.batch : 'i:' + it.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  return [...groups.entries()]
    .map(([key, list]) => ({ key, list, sig: list.map((i) => i.id).join(','), last: Math.max(...list.map((i) => i.id)) }))
    .sort((a, b) => b.last - a.last); // plus récent en haut
}

function renderFeed(items) {
  const feed = $('#feed');
  const groups = groupItems(items);
  const keys = new Set(groups.map((g) => g.key));
  for (const [key, n] of nodes) if (!keys.has(key)) { n.el.remove(); nodes.delete(key); }
  let prev = null;
  for (const g of groups) {
    let n = nodes.get(g.key);
    if (!n || n.sig !== g.sig) {
      const el = msgEl(g.list);
      if (n) n.el.replaceWith(el);  // une photo de plus est arrivée dans ce message
      else if (!firstRender) {
        el.classList.add('fresh');
        if (document.hidden && g.list[0].from_id !== S.me.id) unseen++;
      }
      n = { el, sig: g.sig };
      nodes.set(g.key, n);
    }
    const want = prev ? prev.nextSibling : feed.firstChild;
    if (n.el !== want) feed.insertBefore(n.el, want);
    prev = n.el;
  }
  $('#empty').hidden = items.length > 0;
}

// &t= : rend l'URL unique même si les numéros repartent de 1 (évite un vieux fichier en cache)
const fileUrl = (it, inline) => `/f/${it.id}?t=${it.ts}` + (inline ? '&inline=1' : '');
const isImage = (it) => /^image\/(?!svg)/.test(it.mime || '');
const isVideo = (it) => /^video\//.test(it.mime || '');
const PLAY_ICON = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/></svg>';
const DL_ICON = '<svg viewBox="0 0 24 24"><path d="M12 4v12m0 0-5-5m5 5 5-5M5 20h14"/></svg>';

function fileRow(it, admin) {
  return h('div', { class: 'file' }, [
    h('span', { class: 'fname', title: it.name }, it.name),
    h('span', { class: 'fsize' }, fmtSize(it.size)),
    admin ? null : h('a', { class: 'btn small', href: fileUrl(it), download: it.name }, 'Télécharger'),
  ]);
}

function tileEl(it, admin, files) {
  const src = fileUrl(it, true);
  const tile = h('div', { class: 'tile' });
  const link = h('a', { href: src, target: '_blank', title: it.name });
  const fallback = () => { tile.remove(); files.append(fileRow(it, admin)); };
  if (isVideo(it)) {
    // #t=0.1 : force l'affichage de la première image comme miniature (iPhone)
    // format non lisible par ce navigateur (ex : .MOV sur certains PC) => simple ligne fichier
    link.append(h('video', { src: src + '#t=0.1', preload: 'metadata', muted: true, playsinline: true, onerror: fallback }));
    const badge = h('span', { class: 'play' });
    badge.innerHTML = PLAY_ICON;
    link.append(badge);
  } else {
    // image illisible par le navigateur (ex : HEIC sur PC) => simple ligne fichier
    link.append(h('img', { src, loading: 'lazy', alt: it.name, onerror: fallback }));
  }
  tile.append(link);
  if (!admin) {
    const dl = h('a', { class: 'dl', href: fileUrl(it), download: it.name, 'aria-label': 'Télécharger ' + it.name });
    dl.innerHTML = DL_ICON;
    tile.append(dl);
  }
  return tile;
}

function msgEl(list) {
  const first = list[0];
  const mine = first.from_id === S.me.id;
  const admin = S.role === 'admin';
  const texts = list.filter((i) => i.type === 'text');
  const fileItems = list.filter((i) => i.type === 'file');
  const media = fileItems.filter((i) => isImage(i) || isVideo(i));
  const others = fileItems.filter((i) => !media.includes(i));
  const body = h('div', { class: 'body' });
  const actions = h('div', { class: 'actions' });

  for (const t of texts) {
    const url = asUrl(t.text);
    body.append(h('div', { class: 'text' }, url
      ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, t.text)
      : linkify(t.text)));
  }

  const files = h('div', { class: 'files' });
  if (media.length) {
    const grid = h('div', { class: 'grid n' + Math.min(media.length, 3) });
    for (const it of media) grid.append(tileEl(it, admin, files));
    body.append(grid);
  }
  for (const it of others) files.append(fileRow(it, admin));
  body.append(files);

  // actions du message
  if (texts.length === 1 && !fileItems.length) {
    const url = asUrl(texts[0].text);
    if (url) actions.append(h('a', { class: 'btn small primary', href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Ouvrir'));
  }
  for (const t of texts) actions.append(btn(texts.length > 1 ? 'Copier le texte' : 'Copier', (e) => copy(t.text, e.currentTarget)));
  if (fileItems.length) {
    if (admin) {
      actions.append(btn('Afficher dans le dossier', () => api('/api/admin/reveal', { id: fileItems[0].id }).catch((e) => toast(e.message)), 'primary'));
    } else if (fileItems.length === 1) {
      actions.append(h('a', { class: 'btn small primary', href: fileUrl(fileItems[0]), download: fileItems[0].name }, 'Télécharger'));
    } else {
      actions.append(btn(`Tout télécharger (${fileItems.length})`, () => downloadAll(fileItems), 'primary'));
    }
  }
  actions.append(btn('Retirer', () => api('/api/delete', { ids: list.map((i) => i.id) }).catch((e) => toast(e.message)), 'ghost'));

  const total = fileItems.reduce((s, i) => s + i.size, 0);
  return h('article', { class: 'item' + (mine ? ' mine' : '') }, [
    h('div', { class: 'meta' }, [
      h('span', { class: 'from' }, mine ? 'Moi' : first.from_name),
      h('span', {}, (fileItems.length > 1 ? `${fileItems.length} fichiers · ${fmtSize(total)} · ` : '') + fmtTime(list[list.length - 1].ts)),
    ]),
    body,
    actions,
  ]);
}

async function downloadAll(items) {
  // téléchargements l'un après l'autre (le navigateur peut demander d'autoriser les téléchargements multiples)
  for (const it of items) {
    const a = h('a', { href: fileUrl(it), download: it.name });
    document.body.append(a);
    a.click();
    a.remove();
    await sleep(700);
  }
}

// ---------------------------------------------------------------- admin (PC)
let qrUrl = null;
let knownPending = new Set();

function renderAdmin(a) {
  // QR + adresse
  const url = a.urls[0] || null;
  $('#url').textContent = url || 'Aucun réseau détecté';
  $('#url-other').hidden = a.urls.length < 2;
  $('#url-other').textContent = 'Autres adresses possibles : ' + a.urls.slice(1).join(', ');
  if (url !== qrUrl) { qrUrl = url; drawQR(url); }
  $('#folder').textContent = a.folder;
  $('#choose-folder').hidden = a.folder_locked;
  $('#reset-folder').hidden = a.folder_locked || a.folder_default;
  $('#folder-locked').hidden = !a.folder_locked;

  // demandes en attente
  const pend = $('#pending');
  pend.replaceChildren(...a.pending.map((d) => h('div', { class: 'req' }, [
    h('div', {}, [h('b', {}, d.name), h('span', { class: 'muted small' }, ` · ${d.ip}`)]),
    h('div', { class: 'muted small' }, 'Le code affiché sur l’appareil doit être :'),
    h('div', { class: 'code' }, d.code),
    h('div', { class: 'row' }, [
      btn('Refuser', () => api('/api/admin/deny', { id: d.id }).catch((e) => toast(e.message)), 'danger'),
      btn('Accepter', () => api('/api/admin/approve', { id: d.id }).catch((e) => toast(e.message)), 'ok'),
    ]),
  ])));
  $('#pending-box').hidden = a.pending.length === 0;

  const fresh = a.pending.filter((d) => !knownPending.has(d.id));
  knownPending = new Set(a.pending.map((d) => d.id));
  if (fresh.length && 'Notification' in window && Notification.permission === 'granted') {
    for (const d of fresh) new Notification('Wi-Fi Transfer', { body: `« ${d.name} » demande l'accès (code ${d.code})` });
  }

  // appareils autorisés
  const devs = $('#devices');
  if (!a.devices.length) {
    devs.replaceChildren(h('p', { class: 'muted small' }, 'Aucun pour l’instant.'));
  } else {
    devs.replaceChildren(...a.devices.map((d) => h('div', { class: 'dev' }, [
      h('div', { class: 'info' }, [
        h('div', { class: 'name' }, d.name),
        h('div', { class: 'muted small' }, `${d.ip} · ${ago(a.now - d.seen)}`),
      ]),
      btn('Retirer', () => {
        if (confirm(`Retirer l'accès de « ${d.name} » ?`)) api('/api/admin/revoke', { id: d.id }).catch((e) => toast(e.message));
      }, 'danger'),
    ])));
  }

  $('#notif-btn').hidden = !('Notification' in window) || Notification.permission !== 'default';
}

function drawQR(url) {
  const box = $('#qr');
  box.replaceChildren();
  if (!url) return;
  const draw = () => {
    box.replaceChildren();
    new window.QRCode(box, { text: url, width: 176, height: 176, correctLevel: window.QRCode.CorrectLevel.M });
  };
  if (window.QRCode) return draw();
  // bibliothèque QR chargée uniquement sur le PC ; si pas d'internet, l'adresse texte reste affichée
  const s = document.createElement('script');
  s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
  s.onload = draw;
  document.head.append(s);
}

// ---------------------------------------------------------------- titre de l'onglet
let unseen = 0;
function updateTitle() {
  if (!document.hidden) unseen = 0;
  const pending = S && S.admin ? S.admin.pending.length : 0;
  document.title =
    pending ? `(${pending}) Demande d'accès – Wi-Fi Transfer` :
    unseen ? `(${unseen}) Nouveau – Wi-Fi Transfer` : 'Wi-Fi Transfer';
}

// ---------------------------------------------------------------- sélection (rien ne part avant « Envoyer »)
let staged = [];   // { file, url }

function stage(files) {
  for (const file of files) {
    const isImg = /^image\//.test(file.type);
    staged.push({ file, url: isImg ? URL.createObjectURL(file) : null });
  }
  renderStaged();
}
function unstage(entry) {
  if (entry.url) URL.revokeObjectURL(entry.url);
  staged = staged.filter((s) => s !== entry);
  renderStaged();
}
const FILE_ICON = '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
function renderStaged() {
  const box = $('#staged');
  box.replaceChildren(...staged.map((s) => {
    const pv = h('div', { class: 'pv' });
    const icon = () => { pv.innerHTML = FILE_ICON; };
    // l'aperçu est fait localement par le navigateur, le fichier envoyé reste l'original
    if (s.url) pv.append(h('img', { src: s.url, alt: '', onerror: icon }));
    else icon();
    return h('div', { class: 'chip', title: s.file.name }, [
      pv,
      h('div', { class: 'cap' }, [h('div', {}, s.file.name || 'fichier'), h('div', { class: 'muted' }, fmtSize(s.file.size))]),
      h('button', { class: 'x', 'aria-label': 'Retirer', onclick: () => unstage(s) }, '×'),
    ]);
  }));
  box.hidden = staged.length === 0;
  $('#send').textContent = staged.length ? `Envoyer (${staged.length})` : 'Envoyer';
}

// ---------------------------------------------------------------- envoi
async function sendAll() {
  const ta = $('#msg');
  const text = ta.value.trim();
  if (!text && !staged.length) return ta.focus();
  $('#send').disabled = true;
  // tout ce qui part avec ce clic partage le même identifiant => affiché en un seul message
  const batch = Math.random().toString(36).slice(2, 12);
  try {
    if (text) {
      await api('/api/text', { text, batch });
      ta.value = '';
    }
    const files = staged;
    staged = [];
    renderStaged();
    enqueue(files.map((s) => s.file), batch);
    files.forEach((s) => s.url && URL.revokeObjectURL(s.url));
  } catch (e) {
    toast(e.message);
  } finally {
    $('#send').disabled = false;
  }
}

const queue = [];
let busy = false;
function enqueue(files, batch) {
  for (const file of files) {
    const bar = h('i');
    const pct = h('span', {}, 'en attente');
    const el = h('div', { class: 'up' }, [
      h('div', { class: 'row' }, [h('span', {}, file.name || 'fichier'), pct]),
      h('div', { class: 'bar' }, bar),
    ]);
    $('#uploads').append(el);
    queue.push({ file, el, bar, pct, batch });
  }
  pump();
}
async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    try {
      await upload(job);
      job.el.remove();
    } catch (e) {
      job.el.classList.add('err');
      job.pct.textContent = e.message;
      job.el.append(h('div', { class: 'actions' }, [
        btn('Réessayer', () => { job.el.remove(); enqueue([job.file], job.batch); }),
        btn('Fermer', () => job.el.remove(), 'ghost'),
      ]));
    }
  }
  busy = false;
}
function upload(job) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/upload');
    x.setRequestHeader('X-WT', '1');
    x.setRequestHeader('X-Filename', encodeURIComponent(job.file.name || 'fichier'));
    x.setRequestHeader('Content-Type', job.file.type || 'application/octet-stream');
    if (job.batch) x.setRequestHeader('X-Batch', job.batch);
    if (job.file.lastModified) x.setRequestHeader('X-Last-Modified', String(job.file.lastModified));
    // le fichier est envoyé tel quel (octets bruts) : aucune compression ni redimensionnement
    x.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const p = Math.round((e.loaded / e.total) * 100);
      job.bar.style.width = p + '%';
      job.pct.textContent = `${p} % · ${fmtSize(e.loaded)} / ${fmtSize(e.total)}`;
    };
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) return resolve();
      let m;
      try { m = JSON.parse(x.responseText).error; } catch {}
      reject(new Error(m || 'Erreur ' + x.status));
    };
    x.onerror = () => reject(new Error('Connexion perdue'));
    x.send(job.file);
  });
}

function localStorageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

// ---------------------------------------------------------------- événements
async function requestAccess() {
  const name = ($('#join-name').value || '').trim() || guessName();
  localStorageSet('wt_name', name);
  $('#join-err').hidden = true;
  try {
    await api('/api/request', { name });
    V = 0;
    ctrl && ctrl.abort();
  } catch (e) {
    $('#join-err').textContent = e.message;
    $('#join-err').hidden = false;
    if (S && S.role !== 'new') toast(e.message);
  }
}

$('#join-btn').addEventListener('click', requestAccess);
$('#join-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') requestAccess(); });
$('#retry-btn').addEventListener('click', () => {
  $('#join-name').value = localStorageGet('wt_name') || guessName();
  requestAccess();
});
$('#send').addEventListener('click', sendAll);
$('#msg').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendAll(); }
});
$('#file').addEventListener('change', (e) => { stage([...e.target.files]); e.target.value = ''; });
$('#url-copy').addEventListener('click', (e) => copy($('#url').textContent, e.currentTarget));
$('#open-folder').addEventListener('click', () => api('/api/admin/open-folder').catch((e) => toast(e.message)));
$('#choose-folder').addEventListener('click', async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  toast('Choisis le dossier dans la fenêtre qui vient de s’ouvrir…');
  try {
    const r = await api('/api/admin/choose-folder');
    if (r.ok) toast('Dossier de réception modifié ✓');
  } catch (err) { toast(err.message); }
  b.disabled = false;
});
$('#reset-folder').addEventListener('click', () =>
  api('/api/admin/reset-folder').then(() => toast('Retour au dossier Téléchargements ✓')).catch((e) => toast(e.message)));
$('#notif-btn').addEventListener('click', async () => {
  await Notification.requestPermission();
  $('#notif-btn').hidden = Notification.permission !== 'default';
});

const canSend = () => S && (S.role === 'admin' || S.role === 'approved');
let dragDepth = 0;
document.addEventListener('dragenter', (e) => {
  if (!canSend() || !e.dataTransfer.types.includes('Files')) return;
  dragDepth++;
  $('#drop').hidden = false;
});
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; } });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#drop').hidden = true;
  if (canSend() && e.dataTransfer.files.length) stage([...e.dataTransfer.files]);
});
document.addEventListener('paste', (e) => {
  if (!canSend()) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) {
    e.preventDefault();
    stage(files.map((f) =>
      // les captures collées s'appellent toutes "image.png" : on leur donne un nom daté
      f.name === 'image.png'
        ? new File([f], `capture_${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.png`, { type: f.type })
        : f));
  }
});

loop();
