const $ = (id) => document.getElementById(id);
const isTouch = matchMedia('(pointer: coarse)').matches;
const isApple = /Mac|iPhone|iPad/.test(navigator.userAgent);
const rows = new Map(); // clip id -> its element and current data
let maxFile = Infinity;
let room = Infinity; // bytes the server can still take
let messageTimer;

$('text').placeholder = isTouch ? 'Paste here to save, or type something' : `Press ${isApple ? '⌘V' : 'Ctrl+V'} anywhere to save, or type something`;

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad'; // iPads call themselves Macs
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux PC';
  return '';
}

function say(text, isError = false) {
  clearTimeout(messageTimer);
  $('message').textContent = text;
  $('message').classList.toggle('error', isError);
  if (text) messageTimer = setTimeout(() => say(''), isError ? 8000 : 2500);
}

async function api(method, url, body, headers = {}) {
  let res;
  try {
    res = await fetch(url, { method, body, headers: { 'X-Device': deviceName(), ...headers } });
  } catch {
    throw new Error("Can't reach the clipboard. Check you're on the home network.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong.');
  return data;
}

// fetch can't report upload progress, so files go through XMLHttpRequest
function upload(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files');
    xhr.responseType = 'json';
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Device', deviceName());
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name.toWellFormed?.() ?? file.name));
    xhr.setRequestHeader('X-File-Type', file.type);
    xhr.upload.addEventListener('progress', (e) => onProgress(e.loaded / e.total));
    xhr.addEventListener('load', () => (xhr.status === 201 ? resolve() : reject(new Error(xhr.response?.error ?? 'Something went wrong.'))));
    xhr.addEventListener('error', () => reject(new Error('The upload was interrupted. Try again.')));
    xhr.send(file);
  });
}
const JSON_TYPE = { 'Content-Type': 'application/json' };

// Runs an action and shows its error, if any. Returns whether it worked.
async function attempt(action) {
  try { await action(); return true; } catch (err) { say(err.message, true); return false; }
}

// ---- Adding ----

const saveText = (text) => attempt(async () => {
  await api('POST', '/api/clips', JSON.stringify({ text }), JSON_TYPE);
  say('Saved');
  await refresh();
});

let uploading = 0;
window.addEventListener('beforeunload', (e) => { if (uploading) e.preventDefault(); });

async function saveFiles(files) {
  const failed = [];
  for (const [i, file] of files.entries()) {
    const progress = (done) => {
      say(`Uploading ${file.name}${files.length > 1 ? ` (${i + 1} of ${files.length})` : ''}: ${Math.floor(done * 100)}%`);
      clearTimeout(messageTimer); // stays until the upload ends
    };
    progress(0);
    uploading++;
    try {
      if (file.size > maxFile) throw new Error(`Files can be up to ${size(maxFile)}.`);
      await refresh();
      if (file.size > room) throw new Error(`Not enough space left (${size(room)} free). Delete some files first.`);
      await upload(file, progress);
    } catch (err) {
      failed.push(`${file.name}: ${err.message}`);
    } finally {
      uploading--;
    }
  }
  if (failed.length) say(failed.join(' '), true); else say('Saved');
  await attempt(refresh);
}

const updateSave = () => { $('save').disabled = !$('text').value.trim(); };

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('text').value;
  if (!text.trim()) return;
  $('save').disabled = true;
  if (await saveText(text) && $('text').value === text) $('text').value = '';
  updateSave();
});
$('text').addEventListener('input', updateSave);
$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('composer').requestSubmit(); }
});

// Pasting saves straight away, unless there's already something typed in the box
document.addEventListener('paste', async (e) => {
  const files = [...e.clipboardData.files];
  const text = e.clipboardData.getData('text/plain');
  // Office apps put a picture of the text next to the text itself: prefer the text
  if (files.length && !text.trim()) { e.preventDefault(); return saveFiles(files); }
  if (!text.trim() || $('text').value.trim()) return;
  e.preventDefault();
  if (!await saveText(text)) { $('text').value = text; updateSave(); } // don't lose it
});

$('choose').addEventListener('click', () => $('files').click());
$('files').addEventListener('change', async () => {
  const files = [...$('files').files];
  await saveFiles(files);
  $('files').value = '';
});

const draggingFiles = (e) => e.dataTransfer?.types.includes('Files');
document.addEventListener('dragover', (e) => { if (draggingFiles(e)) { e.preventDefault(); $('drop').hidden = false; } });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').hidden = true; });
document.addEventListener('drop', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  $('drop').hidden = true;
  saveFiles([...e.dataTransfer.files]);
});

// ---- Copying ----

// Browsers only offer navigator.clipboard on https pages, so on a plain LAN address this uses the older copy command.
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const onCopy = (e) => { e.preventDefault(); e.stopPropagation(); e.clipboardData.setData('text/plain', text); };
  const box = document.createElement('textarea'); // iOS only copies when something is selected
  box.value = text;
  box.readOnly = true;
  box.style.cssText = 'position:fixed;top:0;opacity:0;font-size:16px';
  const focused = document.activeElement;
  document.body.append(box);
  box.focus({ preventScroll: true });
  box.setSelectionRange(0, text.length);
  document.addEventListener('copy', onCopy, true);
  const ok = document.execCommand('copy');
  document.removeEventListener('copy', onCopy, true);
  box.remove();
  focused?.focus?.({ preventScroll: true });
  if (!ok) throw new Error("This browser wouldn't copy. Select the text and copy it by hand.");
}

function flash(button, text) {
  const before = button.dataset.label ??= button.textContent;
  button.textContent = text;
  clearTimeout(button.timer);
  button.timer = setTimeout(() => { button.textContent = before; }, 1500);
}

// ---- The list ----

function size(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${+(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${+(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function ago(time) {
  const mins = Math.floor((Date.now() - time) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.floor(mins / 60)} h ago`;
  return new Date(time).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function el(tag, props = {}) { return Object.assign(document.createElement(tag), props); }

function button(text, className, onClick) {
  const b = el('button', { type: 'button', textContent: text, className });
  b.addEventListener('click', () => onClick(b));
  return b;
}

function link(text, className, href) { return el('a', { textContent: text, className: `button ${className}`, href }); }

function webAddress(text) {
  const t = text.trim();
  return /^https?:\/\/\S+$/i.test(t) && URL.canParse(t) ? t : null;
}

function build(clip) {
  const li = $('clip').content.firstElementChild.cloneNode(true);
  const content = li.querySelector('.content');
  const actions = li.querySelector('.actions');
  const fileUrl = `/files/${clip.id}`;

  const keep = button('Keep', 'quiet', () => attempt(async () => {
    await api('PATCH', `/api/clips/${clip.id}`, JSON.stringify({ kept: !rows.get(clip.id).clip.kept }), JSON_TYPE);
    await refresh();
  }));
  const del = button('Delete', 'quiet', () => attempt(async () => {
    await api('DELETE', `/api/clips/${clip.id}`);
    await refresh();
  }));
  actions.append(keep, del);

  if (clip.type === 'text') {
    const pre = el('pre', { textContent: clip.text });
    content.append(pre);
    if (clip.text.length > 600 || clip.text.split('\n').length > 6) {
      pre.classList.add('long');
      const more = button('Show all', 'more', () => {
        const long = pre.classList.toggle('long');
        more.textContent = long ? 'Show all' : 'Show less';
      });
      content.append(more);
    }
    const url = webAddress(clip.text);
    if (url) {
      const open = link('Open', 'quiet', url);
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      actions.prepend(open);
    }
    actions.append(button('Copy', 'main', (b) => attempt(async () => { await copyText(clip.text); flash(b, 'Copied'); })));
  } else {
    if (clip.image) content.append(el('img', { src: fileUrl, alt: clip.name, loading: 'lazy' }));
    content.append(el('p', { className: 'name', textContent: clip.name }));
    actions.append(link('Download', 'main', `${fileUrl}?download`));
  }
  return { li, keep, meta: li.querySelector('.meta') };
}

function update(row) {
  const { clip } = row;
  row.keep.textContent = clip.kept ? 'Kept' : 'Keep';
  row.keep.classList.toggle('on', clip.kept);
  row.keep.setAttribute('aria-pressed', clip.kept);
  row.keep.title = clip.kept ? 'Kept until you delete it' : 'Keep this after 24 hours';
  row.meta.textContent = [clip.device, ago(clip.created), clip.type === 'file' && size(clip.size)].filter(Boolean).join(' · ');
}

function render(clips) {
  const ids = new Set(clips.map((c) => c.id));
  for (const [id, row] of rows) if (!ids.has(id)) { row.li.remove(); rows.delete(id); }
  // Existing rows stay in place, so focus, selections and "Show all" survive an update
  clips.forEach((clip, i) => {
    if (!rows.has(clip.id)) rows.set(clip.id, build(clip));
    const row = rows.get(clip.id);
    row.clip = clip;
    update(row);
    if ($('clips').children[i] !== row.li) $('clips').insertBefore(row.li, $('clips').children[i] ?? null);
  });
  $('summary').textContent = clips.length ? 'Deleted after 24 hours unless kept' : 'Nothing here yet. Anything you save shows up on all your devices.';
  $('clear').hidden = !clips.some((c) => !c.kept);
}

let latest = 0;
async function refresh() {
  const mine = ++latest;
  const data = await api('GET', '/api/clips');
  if (mine !== latest) return; // a newer refresh is on its way
  maxFile = data.maxFile;
  room = data.room;
  render(data.clips);
}

// Clear asks for a second press
let clearTimer;
function resetClear() {
  clearTimeout(clearTimer);
  $('clear').textContent = 'Clear';
  $('clear').classList.remove('confirm');
}
$('clear').addEventListener('click', () => {
  if (!$('clear').classList.contains('confirm')) {
    $('clear').textContent = 'Delete all but kept?';
    $('clear').classList.add('confirm');
    clearTimer = setTimeout(resetClear, 4000);
    return;
  }
  resetClear();
  attempt(async () => { await api('DELETE', '/api/clips'); await refresh(); });
});

// ---- Staying up to date ----

let events;
function connect() {
  events?.close();
  events = new EventSource('/api/events');
  events.addEventListener('open', () => { $('connection').textContent = ''; attempt(refresh); });
  events.addEventListener('changed', () => attempt(refresh));
  events.addEventListener('error', () => {
    $('connection').textContent = 'Reconnecting';
    if (events.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
  });
}
// Phones drop the connection in the background without saying so
document.addEventListener('visibilitychange', () => { if (!document.hidden) connect(); });
setInterval(() => rows.forEach(update), 30_000);
connect();
