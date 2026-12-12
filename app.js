(() => {
'use strict';

const CFG = window.CAMERA_IMPORT_CONFIG || {};
const DEMO = new URLSearchParams(location.search).has('demo');
// ?limit=5 saves only the 5 oldest new photos per run (for testing).
const LIMIT = parseInt(new URLSearchParams(location.search).get('limit'), 10) || 0;
const API = 'https://photoslibrary.googleapis.com/v1';
const SCOPES = [
  'https://www.googleapis.com/auth/photoslibrary.appendonly',
  'https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata',
  'https://www.googleapis.com/auth/userinfo.profile',
];
// Each uploaded photo's description carries this prefix plus the file's
// name|size|modified-time. That is how any computer can tell what is
// already in Google Photos.
const DESC_PREFIX = 'Camera import: ';
const ALBUM_TITLE = CFG.albumTitle || 'My Camera';
const MEDIA = /\.(jpe?g|png|gif|heic|heif|webp|bmp|tiff?|cr2|cr3|nef|arw|dng|raf|orf|rw2|mp4|mov|m4v|avi|3gp|mkv|mts)$/i;
const VIDEO = /\.(mp4|mov|m4v|avi|3gp|mkv|mts)$/i;
const DRAWABLE = /\.(jpe?g|png|gif|webp|bmp)$/i;
const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', heic: 'image/heic',
  heif: 'image/heif', webp: 'image/webp', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', avi: 'video/x-msvideo',
  '3gp': 'video/3gpp', mkv: 'video/x-matroska', mts: 'video/mp2t',
};
const MAX_TILES = 120;

const $ = id => document.getElementById(id);
const show = (id, on = true) => { $(id).hidden = !on; };
const fmtSize = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1e6)) + ' MB';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ---------- tiny IndexedDB key/value store (remembers the camera folder) ----------
const db = new Promise((res, rej) => {
  const r = indexedDB.open('camera-import', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const kv = async (mode, fn) => {
  const d = await db;
  return new Promise((res, rej) => {
    const q = fn(d.transaction('kv', mode).objectStore('kv'));
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
};
const kvGet = k => kv('readonly', s => s.get(k));
const kvSet = (k, v) => kv('readwrite', s => s.put(v, k));
const kvDel = k => kv('readwrite', s => s.delete(k));

// ---------- Google sign-in ----------
let tokenClient = null;
let accessToken = null;

function requestToken(prompt) {
  return new Promise((res, rej) => {
    tokenClient.callback = r => {
      if (r.error) return rej(new Error(r.error));
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, ...SCOPES)) {
        return rej(new Error('Please tick all the boxes on the Google screen so photos can be saved.'));
      }
      accessToken = r.access_token;
      res();
    };
    tokenClient.error_callback = e => rej(new Error(e.type === 'popup_closed' ? 'Sign-in was closed.' : 'Sign-in did not work. Check that pop-ups are allowed.'));
    tokenClient.requestAccessToken({ prompt });
  });
}

// When the hour-long token runs out mid-import, pause and ask for one click.
let reauthing = null;
function reauth() {
  reauthing ??= new Promise(res => {
    show('reauth');
    $('btn-reauth').onclick = async () => {
      try { await requestToken(''); } catch { return; }
      show('reauth', false);
      reauthing = null;
      res();
    };
  });
  return reauthing;
}

async function gfetch(url, opts = {}, retried = false) {
  const r = await fetch(url, { ...opts, headers: { ...opts.headers, Authorization: 'Bearer ' + accessToken } });
  if (r.status === 401 && !retried) { await reauth(); return gfetch(url, opts, true); }
  if (!r.ok) throw new Error(`Google said ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r;
}
const gjson = async (url, body) => (await gfetch(url, body === undefined ? {} : {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})).json();

// ---------- Google Photos backend ----------
const real = {
  async whoAmI() {
    return gjson('https://www.googleapis.com/oauth2/v3/userinfo');
  },
  async listUploadedKeys() {
    const keys = new Set();
    let page = '';
    do {
      const r = await gjson(`${API}/mediaItems?pageSize=100${page ? '&pageToken=' + encodeURIComponent(page) : ''}`);
      for (const m of r.mediaItems || []) {
        if (m.description?.startsWith(DESC_PREFIX)) keys.add(m.description.slice(DESC_PREFIX.length));
      }
      page = r.nextPageToken;
    } while (page);
    return keys;
  },
  async ensureAlbum() {
    let page = '';
    do {
      const r = await gjson(`${API}/albums?pageSize=50${page ? '&pageToken=' + encodeURIComponent(page) : ''}`);
      const hit = (r.albums || []).find(a => a.title === ALBUM_TITLE);
      if (hit) return hit;
      page = r.nextPageToken;
    } while (page);
    return gjson(`${API}/albums`, { album: { title: ALBUM_TITLE } });
  },
  // XMLHttpRequest rather than fetch, because it reports upload progress
  // (videos are hundreds of MB each).
  async uploadBytes(file, name, onProgress) {
    const type = file.type || MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const send = () => new Promise((res, rej) => {
      const x = new XMLHttpRequest();
      x.open('POST', `${API}/uploads`);
      x.setRequestHeader('Authorization', 'Bearer ' + accessToken);
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      x.setRequestHeader('X-Goog-Upload-Content-Type', type);
      x.setRequestHeader('X-Goog-Upload-Protocol', 'raw');
      x.upload.onprogress = e => onProgress?.(e.loaded);
      x.onload = () => res(x);
      x.onerror = x.onabort = x.ontimeout = () => rej(new Error('The connection dropped.'));
      x.send(file);
    });
    for (let attempt = 0; ; attempt++) {
      let x;
      try { x = await send(); }
      catch (e) {
        if (attempt >= 2) throw e;
        onProgress?.(0);
        await sleep(3000);
        continue;
      }
      if (x.status === 200) return x.responseText;
      onProgress?.(0);
      if (x.status === 401 && attempt < 2) { await reauth(); continue; }
      if (x.status >= 500 && attempt < 2) { await sleep(3000); continue; }
      throw new Error(`Google said ${x.status}: ${x.responseText.slice(0, 200)}`);
    }
  },
  // items: [{token, name, key}] -> Set of tokens Google confirmed it stored
  async createItems(albumId, items) {
    const r = await gjson(`${API}/mediaItems:batchCreate`, {
      albumId,
      newMediaItems: items.map(i => ({
        description: DESC_PREFIX + i.key,
        simpleMediaItem: { uploadToken: i.token, fileName: i.name },
      })),
    });
    const ok = new Set();
    for (const x of r.newMediaItemResults || []) if (x.mediaItem && !x.status?.code) ok.add(x.uploadToken);
    return ok;
  },
};

// Pretend backend for ?demo: nothing leaves the computer.
const demo = {
  load: () => new Set(JSON.parse(localStorage.getItem('demoKeys') || '[]')),
  async whoAmI() { return { given_name: 'Demo' }; },
  async listUploadedKeys() { return this.load(); },
  async ensureAlbum() { return { id: 'demo', productUrl: 'https://photos.google.com/' }; },
  async uploadBytes(file, name, onProgress) {
    for (let i = 1; i <= 4; i++) { await sleep(40); onProgress?.(file.size * i / 4); }
    return 'tok:' + name;
  },
  async createItems(albumId, items) {
    const keys = this.load();
    items.forEach(i => keys.add(i.key));
    localStorage.setItem('demoKeys', JSON.stringify([...keys]));
    return new Set(items.map(i => i.token));
  },
};
const backend = DEMO ? demo : real;

async function demoCamera() {
  const root = await navigator.storage.getDirectory();
  const cam = await root.getDirectoryHandle('demo-camera', { create: true });
  const dir = await (await cam.getDirectoryHandle('DCIM', { create: true })).getDirectoryHandle('100DEMO', { create: true });
  let any = false;
  for await (const _ of dir.keys()) { any = true; break; }
  if (!any) {
    for (let i = 1; i <= 12; i++) {
      const c = new OffscreenCanvas(800, 600), g = c.getContext('2d');
      const grad = g.createLinearGradient(0, 0, 800, 600);
      grad.addColorStop(0, `hsl(${i * 30} 70% 60%)`);
      grad.addColorStop(1, `hsl(${i * 30 + 60} 70% 35%)`);
      g.fillStyle = grad; g.fillRect(0, 0, 800, 600);
      for (let n = 0; n < 400; n++) {
        g.fillStyle = `hsla(${Math.random() * 360} 80% 70% / .5)`;
        g.fillRect(Math.random() * 800, Math.random() * 600, 20, 20);
      }
      g.fillStyle = '#fff'; g.font = 'bold 200px system-ui'; g.textAlign = 'center';
      g.fillText(i, 400, 370);
      const w = await (await dir.getFileHandle(`IMG_${String(i).padStart(4, '0')}.JPG`, { create: true })).createWritable();
      await w.write(await c.convertToBlob({ type: 'image/jpeg', quality: 0.9 }));
      await w.close();
    }
  }
  return cam;
}

// ---------- camera ----------
async function scan(dir, onFound, path = '', out = []) {
  for await (const [name, h] of dir.entries()) {
    if (name.startsWith('.')) continue;
    if (h.kind === 'directory') { await scan(h, onFound, path + name + '/', out); continue; }
    if (!MEDIA.test(name)) continue;
    const f = await h.getFile();
    out.push({ name, path: path + name, parent: dir, handle: h, size: f.size, mtime: f.lastModified,
      key: `${name}|${f.size}|${f.lastModified}` });
    onFound?.(out.length);
  }
  return out;
}

async function pickCamera(forceNew) {
  if (DEMO) return demoCamera();
  if (!forceNew) {
    const saved = await kvGet('camera').catch(() => null);
    if (saved) {
      try {
        if (await saved.requestPermission({ mode: 'readwrite' }) === 'granted') {
          for await (const _ of saved.keys()) break; // throws if the camera is not plugged in
          return saved;
        }
      } catch { /* fall through to the picker */ }
    }
  }
  const h = await showDirectoryPicker({ id: 'camera', mode: 'readwrite' });
  await kvSet('camera', h).catch(() => {});
  return h;
}

// ---------- thumbnails ----------
const tiles = new Map();
const lazy = new IntersectionObserver(entries => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    lazy.unobserve(e.target);
    const f = e.target._file;
    f.handle.getFile()
      .then(file => createImageBitmap(file, { resizeWidth: 240, resizeQuality: 'low' }))
      .then(bmp => {
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        c.getContext('2d').drawImage(bmp, 0, 0);
        bmp.close();
        e.target.textContent = '';
        e.target.append(c);
      })
      .catch(() => {});
  }
}, { rootMargin: '200px' });

function renderGrid(files) {
  const grid = $('grid');
  grid.textContent = '';
  tiles.clear();
  const shown = [...files].sort((a, b) => b.mtime - a.mtime).slice(0, MAX_TILES);
  for (const f of shown) {
    const t = document.createElement('div');
    t.className = 'tile';
    t.title = f.name;
    t.textContent = VIDEO.test(f.name) ? '🎬' : '🖼️';
    t._file = f;
    if (DRAWABLE.test(f.name)) lazy.observe(t);
    tiles.set(f.key, t);
    grid.append(t);
  }
  show('more', files.length > shown.length);
  $('more').textContent = `…and ${files.length - shown.length} more`;
}

// ---------- the import ----------
let busy = false;
let camFiles = [];      // everything currently on the camera
let confirmed = new Set(); // keys Google has confirmed are stored

const setStatus = s => { $('status').textContent = s; };

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

async function run(forceNew) {
  if (busy) return;
  let cam;
  try { cam = await pickCamera(forceNew); }
  catch (e) { if (e.name !== 'AbortError') alert('Could not open the camera: ' + e.message); return; }

  busy = true;
  $('btn-go').disabled = true;
  show('work'); show('cleanup', false); show('album-line', false); show('bar', false); show('btn-other', !DEMO);
  $('grid').textContent = ''; show('more', false);
  try {
    setStatus('Looking at your camera…');
    const [files, keys, album] = await Promise.all([scan(cam, n => setStatus(`Looking at your camera… ${n} found`)), backend.listUploadedKeys(), backend.ensureAlbum()]);
    camFiles = files;
    confirmed = keys;
    if (album.productUrl) { $('album-link').href = album.productUrl; show('album-line'); }

    const allFresh = files.filter(f => !confirmed.has(f.key)).sort((a, b) => a.mtime - b.mtime);
    const fresh = LIMIT ? allFresh.slice(0, LIMIT) : allFresh;
    const held = allFresh.length - fresh.length;
    if (!files.length) { setStatus('I couldn’t find any photos there. Did you pick the camera?'); return; }
    if (!fresh.length) { setStatus(`Nothing new. All ${plural(files.length, 'photo')} on your camera are already safe. ✓`); offerCleanup(); return; }

    renderGrid(fresh);
    const bar = $('bar');
    const totalBytes = fresh.reduce((s, f) => s + f.size, 0);
    bar.max = totalBytes; bar.value = 0; show('bar');
    let saved = 0, failed = 0, doneBytes = 0;
    const inflight = new Map();
    const tick = () => {
      let now = doneBytes;
      for (const b of inflight.values()) now += b;
      bar.value = now;
      setStatus(`Saving ${plural(fresh.length, 'new photo')}… ${saved} done (${fmtSize(now)} of ${fmtSize(totalBytes)})`);
    };
    tick();

    for (let i = 0; i < fresh.length; i += 10) {
      const ready = [];
      await pool(fresh.slice(i, i + 10), 3, async f => {
        try {
          f.token = await backend.uploadBytes(await f.handle.getFile(), f.name, b => { inflight.set(f, b); tick(); });
          ready.push(f);
        } catch (e) { console.error(f.path, e); fail(f); }
        inflight.delete(f);
        doneBytes += f.size;
        tick();
      });
      if (ready.length) {
        let ok = new Set();
        try { ok = await backend.createItems(album.id, ready); } catch (e) { console.error(e); }
        for (const f of ready) {
          if (ok.has(f.token)) { confirmed.add(f.key); saved++; tiles.get(f.key)?.classList.add('saved'); }
          else fail(f);
        }
      }
      tick();
    }
    function fail(f) { failed++; tiles.get(f.key)?.classList.add('failed'); }

    setStatus(failed
      ? `${plural(saved, 'photo')} saved, but ${failed} didn’t work. Press the button to try those again.`
      : `All done! ${plural(saved, 'new photo')} saved to Google Photos. 🎉` +
        (held ? ` (Test limit: ${held} more still waiting on the camera.)` : ''));
    offerCleanup();
  } catch (e) {
    console.error(e);
    setStatus('Something went wrong: ' + e.message);
  } finally {
    busy = false;
    $('btn-go').disabled = false;
  }
}

// ---------- making room on the camera ----------
const limitBytes = () => DEMO ? 250e3 : (parseFloat(localStorage.getItem('limitGB')) || CFG.cleanupAboveGB || 4) * 1e9;
let toDelete = [];

function offerCleanup() {
  const total = camFiles.reduce((s, f) => s + f.size, 0);
  const limit = limitBytes();
  toDelete = [];
  if (total <= limit) return show('cleanup', false);
  // Oldest first, only photos Google has confirmed, until the camera is half the limit.
  let left = total;
  for (const f of [...camFiles].sort((a, b) => a.mtime - b.mtime)) {
    if (left <= limit / 2) break;
    if (!confirmed.has(f.key)) continue;
    toDelete.push(f);
    left -= f.size;
  }
  if (!toDelete.length) return show('cleanup', false);
  const freed = toDelete.reduce((s, f) => s + f.size, 0);
  const upTo = new Date(toDelete[toDelete.length - 1].mtime).toLocaleDateString(undefined, { dateStyle: 'medium' });
  $('cleanup-text').textContent =
    `It has ${fmtSize(total)} of photos. I can remove the ${plural(toDelete.length, 'oldest photo')} ` +
    `(up to ${upTo}, ${fmtSize(freed)}) from the camera. They are already safe in Google Photos.`;
  $('btn-cleanup').disabled = false;
  show('btn-cleanup'); show('btn-cleanup-skip');
  show('cleanup');
}

async function cleanup() {
  if (busy || !toDelete.length) return;
  busy = true;
  $('btn-cleanup').disabled = true;
  let gone = 0;
  const removed = new Set();
  for (const f of toDelete) {
    try { await f.parent.removeEntry(f.name); removed.add(f); gone++; }
    catch (e) { console.error(f.path, e); }
    $('cleanup-text').textContent = `Removing old photos from the camera… ${gone} of ${toDelete.length}`;
  }
  camFiles = camFiles.filter(f => !removed.has(f));
  $('cleanup-text').textContent = gone === toDelete.length
    ? `Done! Removed ${plural(gone, 'old photo')} from the camera. There's room for new ones now.`
    : `Removed ${gone} of ${toDelete.length}. The camera may be locked (check the little switch on the card).`;
  toDelete = [];
  show('btn-cleanup', false); show('btn-cleanup-skip', false);
  busy = false;
}

// ---------- wiring ----------
async function signedIn() {
  show('signin', false); show('start'); show('settings');
  if (await kvGet('camera').catch(() => null)) show('btn-other');
  try {
    const me = await backend.whoAmI();
    $('who-name').textContent = 'Hi, ' + (me.given_name || me.name || 'there') + '!';
    if (me.picture) $('who-pic').src = me.picture; else show('who-pic', false);
    show('who');
  } catch (e) { console.error(e); }
}

function init() {
  if (!DEMO && !('showDirectoryPicker' in window)) return show('unsupported');
  $('btn-go').onclick = () => run(false);
  $('btn-other').onclick = () => run(true);
  $('btn-cleanup').onclick = cleanup;
  $('btn-cleanup-skip').onclick = () => show('cleanup', false);
  $('limit').value = localStorage.getItem('limitGB') || CFG.cleanupAboveGB || 4;
  $('limit').onchange = e => localStorage.setItem('limitGB', e.target.value);
  $('btn-forget').onclick = async () => { await kvDel('camera'); show('btn-other', false); };

  if (DEMO) {
    $('go-hint').textContent = 'Demo: a pretend camera with 12 pictures. Nothing is uploaded anywhere.';
    return signedIn();
  }
  if (!CFG.clientId) return show('setup');

  const signIn = async prompt => {
    try { await requestToken(prompt); await signedIn(); }
    catch (e) { alert(e.message); }
  };
  const ready = () => {
    tokenClient = google.accounts.oauth2.initTokenClient({ client_id: CFG.clientId, scope: SCOPES.join(' '), callback: () => {} });
    show('signin');
    $('btn-signin').onclick = () => signIn('');
    $('btn-switch').onclick = () => signIn('select_account');
  };
  if (window.google?.accounts?.oauth2) ready();
  else document.querySelector('script[src*="gsi/client"]').addEventListener('load', ready);
}

init();
})();
