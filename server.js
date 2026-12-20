/**
 * Mediascript - Sosyal Medya Platformu (MVP)
 * Node.js + Express + WebSocket
 *
 * Özellikler: Video paylaşımı, HTML5 oyun paylaşımı, gerçek zamanlı sohbet,
 * beğeni/yorum, bildirim (report) ve içerik moderasyonu.
 */

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const AdmZip = require('adm-zip');

const PORT = process.env.PORT || 3000;
// Bulut ortamında (Railway vb.) kalıcı disk /data'ya mount edilir
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const VIDEO_DIR = path.join(UPLOAD_DIR, 'videos');
const GAME_DIR = path.join(UPLOAD_DIR, 'games');
const DB_FILE = path.join(DATA_DIR, 'db.json');

for (const d of [DATA_DIR, VIDEO_DIR, GAME_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------------------------------------------------------------- Veritabanı
// Basit JSON dosya tabanlı depolama (MVP için yeterli, native modül gerekmez)
function loadDb() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return { users: [], posts: [], files: [], messages: [], reports: [] };
  }
}
const db = loadDb();

let saveTimer = null;
function saveDb() {
  // Yazma işlemlerini gruplayarak disk erişimini azalt
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(DB_FILE, JSON.stringify(db, null, 2), (err) => {
      if (err) console.error('DB kayıt hatası:', err.message);
    });
  }, 150);
}

const uid = () => crypto.randomBytes(8).toString('hex');

// ------------------------------------------------------- İçerik Moderasyonu
// Yasal sınırlar: yasadışı içerik, hakaret, spam ve kişisel veri paylaşımı engellenir.
const BLOCKLIST = [
  'child porn', 'çocuk porn', 'csam', 'pedo', 'child sexual',
  'bomb yap', 'eşkıyalık', 'uyuşturucu satın al', 'uyusturucu satin al',
];

function moderateText(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'Geçersiz içerik' };
  const cleaned = text.replace(/<[^>]*>/g, '').trim(); // HTML etiketlerini kaldır
  if (!cleaned) return { ok: false, reason: 'Boş içerik' };
  if (cleaned.length > 5000) return { ok: false, reason: 'İçerik çok uzun (maks. 5000 karakter)' };
  const lower = cleaned.toLocaleLowerCase('tr');
  for (const word of BLOCKLIST) {
    if (lower.includes(word)) return { ok: false, reason: 'Topluluk kurallarına aykırı içerik tespit edildi.' };
  }
  return { ok: true, text: cleaned };
}

// Basit hız sınırı (rate limiting)
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const b = buckets.get(key) || { count: 0, start: now };
  if (now - b.start > windowMs) { b.count = 0; b.start = now; }
  b.count++;
  buckets.set(key, b);
  return b.count <= max;
}

// ------------------------------------------------------------------- Express
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d', fallthrough: true }));

// --------------------------------------------------------------- Kimlik Doğrulama
function createToken(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  const user = db.users.find((u) => u.id === userId);
  if (user) {
    user.tokens = user.tokens || [];
    user.tokens.push(token);
    if (user.tokens.length > 10) user.tokens.shift(); // en eski oturumu düşür
  }
  saveDb();
  return token;
}

function getUserByToken(token) {
  if (!token) return null;
  return db.users.find((u) => (u.tokens || []).includes(token)) || null;
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const user = getUserByToken(token);
  if (!user) return res.status(401).json({ error: 'Oturum bulunamadı' });
  if (user.banned) return res.status(403).json({ error: 'Hesabınız askıya alındı' });
  req.user = user;
  next();
}

function publicUser(u) {
  return { id: u.id, username: u.username, bio: u.bio || '', createdAt: u.createdAt, banned: !!u.banned };
}

// --------------------------------------------------------------------- Kayıt
app.post('/api/register', async (req, res) => {
  const { username, password } = req.body || {};
  // KVKK açık rızası zorunlu
  if (req.body?.kvkk !== true) {
    return res.status(400).json({ error: 'KVKK aydınlatma metnini okuyup onaylamanız gerekiyor' });
  }
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username || '')) {
    return res.status(400).json({ error: 'Kullanıcı adı 3-20 karakter olmalı (harf, rakam, alt çizgi)' });
  }
  if (!password || password.length < 6) {
    return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
  }
  if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(409).json({ error: 'Bu kullanıcı adı already alınmış' });
  }
  const user = {
    id: uid(),
    username,
    passHash: await bcrypt.hash(password, 10),
    bio: '',
    createdAt: Date.now(),
    tokens: [],
    banned: false,
  };
  db.users.push(user);
  saveDb();
  res.json({ token: createToken(user.id), user: publicUser(user) });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const user = db.users.find((u) => u.username.toLowerCase() === (username || '').toLowerCase());
  if (!user || !(await bcrypt.compare(password || '', user.passHash))) {
    return res.status(401).json({ error: 'Kullanıcı adı veya şifre hatalı' });
  }
  if (user.banned) return res.status(403).json({ error: 'Hesabınız askıya alındı' });
  res.json({ token: createToken(user.id), user: publicUser(user) });
});

app.get('/api/me', auth, (req, res) => res.json({ user: publicUserFull(req.user) }));

app.post('/api/logout', auth, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.slice(7);
  req.user.tokens = req.user.tokens.filter((t) => t !== token);
  saveDb();
  res.json({ ok: true });
});

app.put('/api/me', auth, (req, res) => {
  const bio = String(req.body?.bio || '').slice(0, 300);
  req.user.bio = bio;
  saveDb();
  res.json({ user: publicUser(req.user) });
});

// --------------------------------------------------------------------- Dosya
const ALLOWED_VIDEO = ['video/mp4', 'video/webm', 'video/ogg'];
const ALLOWED_GAME = ['text/html', 'application/octet-stream', 'application/zip', 'application/x-zip-compressed'];

// Oyun paketinde (zip) bulunmasına izin verilmeyen dosya türleri (güvenlik)
const DANGEROUS_EXT = new Set([
  '.exe', '.bat', '.cmd', '.com', '.scr', '.msi', '.dll', '.cpl', '.jar',
  '.vbs', '.vbe', '.js?', '.ps1', '.psm1', '.hta', '.lnk', '.reg', '.sys',
  '.apk', '.app', '.deb', '.rpm', '.sh', '.bin', '.run',
]);
const MAX_ZIP_FILES = 3000;      // paketteki maks. dosya sayısı
const MAX_ZIP_SIZE = 100 * 1024 * 1024; // paket boyutu (100MB)

const storage = multer.diskStorage({
  destination(req, file, cb) {
    cb(null, file.fieldname === 'game' ? GAME_DIR : VIDEO_DIR);
  },
  filename(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, uid() + ext);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 200 * 1024 * 1024 }, // maks. 200MB
  fileFilter(req, file, cb) {
    if (file.fieldname === 'game') {
      const ext = path.extname(file.originalname).toLowerCase();
      if (ext === '.zip') {
        if (!ALLOWED_GAME.includes(file.mimetype)) {
          return cb(new Error('Geçersiz zip dosyası'));
        }
        return cb(null, true);
      }
      if (ext !== '.html' || !ALLOWED_GAME.includes(file.mimetype)) {
        return cb(new Error('Oyunlar .html veya .zip (tüm dosyalar) olarak yüklenebilir'));
      }
      return cb(null, true);
    }
    if (!ALLOWED_VIDEO.includes(file.mimetype)) {
      return cb(new Error('Desteklenmeyen video formatı (mp4, webm, ogg)'));
    }
    cb(null, true);
  },
});

/**
 * Zip oyun paketini güvenli şekilde açar.
 * - Dizin dışına çıkış (zip-slip) engellenir
 * - Tehlikeli dosya türleri (exe, bat vb.) reddedilir
 * - Dosya sayısı ve boyut sınırı uygulanır
 * Returns: { ok, error, entry }
 */
function extractGameZip(zipPath, destDir) {
  let zip;
  try {
    zip = new AdmZip(zipPath);
  } catch (e) {
    return { ok: false, error: 'Zip dosyası okunamadı: ' + e.message };
  }

  const entries = zip.getEntries().filter((e) => !e.isDirectory);
  if (entries.length === 0) return { ok: false, error: 'Zip boş görünüyor' };
  if (entries.length > MAX_ZIP_FILES) return { ok: false, error: 'Paket çok fazla dosya içeriyor (maks. ' + MAX_ZIP_FILES + ')' };

  const destRoot = path.resolve(destDir);
  let totalSize = 0;
  const htmlFiles = [];

  for (const entry of entries) {
    const name = entry.entryName;

    // Zip-slip: mutlak yol veya ../ ile dışarı çıkış
    const normalized = path.normalize(name).replace(/^(\.\.(\/|\\|$))+/, '');
    if (path.isAbsolute(normalized) || normalized.startsWith('..')) {
      return { ok: false, error: 'Paket güvenlik nedeniyle reddedildi (geçersiz yol)' };
    }

    const ext = path.extname(normalized).toLowerCase();
    if (DANGEROUS_EXT.has(ext)) {
      return { ok: false, error: 'Pakette izin verilmeyen dosya türü var: ' + ext };
    }

    const target = path.resolve(destRoot, normalized);
    if (!target.startsWith(destRoot + path.sep) && target !== destRoot) {
      return { ok: false, error: 'Paket güvenlik nedeniyle reddedildi' };
    }

    totalSize += entry.header.size;
    if (totalSize > MAX_ZIP_SIZE) {
      return { ok: false, error: 'Paket içeriği çok büyük (maks. 100MB)' };
    }

    if (ext === '.html' || ext === '.htm') htmlFiles.push(normalized);
  }

  if (htmlFiles.length === 0) {
    return { ok: false, error: 'Pakette index.html bulunamadı' };
  }

  // Giriş dosyası: index.html tercih edilir, yoksa en kısa yollu html
  const entry =
    htmlFiles.find((f) => path.basename(f).toLowerCase() === 'index.html') ||
    htmlFiles.slice().sort((a, b) => a.length - b.length)[0];

  try {
    zip.extractAllTo(destRoot, true);
  } catch (e) {
    return { ok: false, error: 'Paket açılamadı: ' + e.message };
  }

  return { ok: true, entry };
}

// Oyun dosyaları sandbox iframe içinde çalışır: izin verilen tek yetki 'allow-scripts'
const GAME_CSP =
  "default-src 'self' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob: https: http:; " +
  "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' data: blob:; " +
  "font-src 'self' data: blob:; worker-src 'self' blob:";

function findGame(id) {
  return db.files.find((f) => f.id === id && f.kind === 'game');
}

function gameDir(file) {
  // Paket (zip) ise dosya alanı aslında bir dizin
  return file.mode === 'bundle' ? path.join(GAME_DIR, file.filename) : GAME_DIR;
}

function serveGame(req, res) {
  const file = findGame(req.params.id);
  if (!file) return res.status(404).send('Oyun bulunamadı');

  const base = path.resolve(gameDir(file));
  const rel = file.mode === 'bundle' ? file.entry : file.filename;
  const filePath = path.resolve(base, rel);

  // Dizin dışına çıkış koruması
  if (file.mode === 'bundle' && filePath !== base && !filePath.startsWith(base + path.sep)) {
    return res.status(403).send('Yasak');
  }
  if (!fs.existsSync(filePath)) return res.status(404).send('Dosya yok');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', GAME_CSP);

  if (file.mode !== 'bundle') {
    return fs.createReadStream(filePath).pipe(res);
  }

  // Paket oyununda göreli yolların doğru çalışması için <base> eklenir
  fs.readFile(filePath, 'utf8', (err, html) => {
    if (err) return res.status(500).send('Okuma hatası');
    const baseTag = `<base href="/g/${file.id}/">`;
    let out;
    if (/<head[^>]*>/i.test(html)) out = html.replace(/<head[^>]*>/i, (m) => m + baseTag);
    else if (/<html[^>]*>/i.test(html)) out = html.replace(/<html[^>]*>/i, (m) => m + '<head>' + baseTag + '</head>');
    else out = baseTag + html;
    res.send(out);
  });
}
app.get('/game/:id', serveGame);

// Paket içindeki statik dosyalar (js, css, ses, görsel...)
app.use((req, res, next) => {
  const m = req.path.match(/^\/g\/([a-z0-9]+)(\/.*)?$/i);
  if (!m) return next();

  const file = findGame(m[1]);
  if (!file || file.mode !== 'bundle') return res.status(404).send('Oyun bulunamadı');

  const base = path.resolve(gameDir(file));
  let rel = decodeURIComponent(m[2] || '/index.html');
  if (rel.endsWith('/')) rel += 'index.html';
  rel = rel.replace(/^\/+/, '');

  const target = path.resolve(base, rel);
  if (target !== base && !target.startsWith(base + path.sep)) return res.status(403).send('Yasak');
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(404).send('Dosya yok');

  // HTML dosyaları da CSP ile servis edilir
  if (/\.(html?)$/i.test(target)) res.setHeader('Content-Security-Policy', GAME_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(target);
});

// Tam ekran oyun sayfası
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

app.get('/play/:id', (req, res) => {
  const file = db.files.find((f) => f.id === req.params.id && f.kind === 'game');
  if (!file) return res.status(404).send('Oyun bulunamadı');
  const title = escapeHtml(file.title);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title>${title} — Mediascript</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #000; font-family: 'Segoe UI', system-ui, sans-serif; }
  #bar {
    position: fixed; top: 0; left: 0; right: 0; z-index: 10;
    display: flex; align-items: center; gap: 10px;
    padding: 8px 14px; background: rgba(13,15,20,.88); backdrop-filter: blur(10px);
    border-bottom: 1px solid #2a3040; color: #e8ecf4; font-size: 14px;
    transition: transform .25s, opacity .25s;
  }
  #bar.hide { transform: translateY(-110%); opacity: 0; }
  #bar .title { font-weight: 700; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .btn {
    background: #1d222d; color: #e8ecf4; border: 1px solid #2a3040;
    padding: 7px 13px; border-radius: 9px; cursor: pointer; font-size: 13px; font-weight: 600;
  }
  .btn:hover { border-color: #6c8cff; }
  .btn.primary { background: linear-gradient(135deg,#6c8cff,#8b5cf6); border: none; color: #fff; }
  #frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #fff; }
  body.playing #bar { transform: translateY(-110%); opacity: 0; }
  #hint {
    position: fixed; bottom: 14px; left: 50%; transform: translateX(-50%);
    color: #8b93a7; font-size: 12px; background: rgba(13,15,20,.8);
    padding: 6px 14px; border-radius: 20px; pointer-events: none;
    transition: opacity .4s;
  }
  body.playing #hint { opacity: 0; }
</style>
</head>
<body>
<div id="bar">
  <span>🎮</span>
  <span class="title">${title}</span>
  <button class="btn primary" id="fsBtn">⛶ Tam Ekran</button>
  <button class="btn" id="hideBtn">👁 Barı Gizle</button>
  <button class="btn" onclick="history.back()">← Geri</button>
</div>
<iframe id="frame" class="game-frame" sandbox="allow-scripts" allow="autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write" src="/game/${file.id}"></iframe>
<div id="hint">🔊 Ses için oyunun içine bir kez tıkla — tam ekran için <b>F</b> tuşu</div>
<script>
  var frame = document.getElementById('frame');
  var bar = document.getElementById('bar');

  function goFullscreen() {
    var el = document.documentElement;
    var fn = el.requestFullscreen || el.webkitRequestFullscreen || el.msRequestFullscreen;
    if (fn) { fn.call(el); }
    document.body.classList.add('playing');
    setTimeout(function(){ if (frame.requestFullscreen) frame.requestFullscreen().catch(function(){}); }, 100);
  }
  document.getElementById('fsBtn').addEventListener('click', goFullscreen);

  document.getElementById('hideBtn').addEventListener('click', function(){
    document.body.classList.toggle('playing');
    this.textContent = document.body.classList.contains('playing') ? '👁 Barı Göster' : '👁 Barı Gizle';
  });

  // Tam ekran modundan çıkınca barı geri getir
  document.addEventListener('fullscreenchange', function(){
    if (!document.fullscreenElement) document.body.classList.remove('playing');
  });

  // Barı geçici göster (fare üstüne gelince)
  document.addEventListener('mousemove', function(e){
    if (e.clientY < 40) { document.body.classList.remove('playing'); }
  });

  // Klavye kısayolları: F = tam ekran, ESC = çık
  document.addEventListener('keydown', function(e){
    if (e.key === 'f' || e.key === 'F') goFullscreen();
    if (e.key === 'Escape') document.body.classList.remove('playing');
  });
</script>
</body>
</html>`);
});

// --------------------------------------------------------------------- Gönderi
app.post('/api/posts', auth, upload.fields([{ name: 'video', maxCount: 1 }, { name: 'game', maxCount: 1 }]), (req, res) => {
  if (!rateLimit('post:' + req.user.id, 10, 60_000)) {
    return res.status(429).json({ error: 'Çok fazla gönderi paylaştınız, biraz bekleyin' });
  }

  const check = moderateText(req.body.text || '');
  const hasVideo = !!(req.files && req.files.video);
  const hasGame = !!(req.files && req.files.game);

  if (!check.ok && (hasVideo || hasGame)) {
    // Dosya varsa kısa açıklama zorunlu değil, sadece metni temizle
    var text = String(req.body.text || '').replace(/<[^>]*>/g, '').trim().slice(0, 2000);
  } else if (!check.ok) {
    return res.status(400).json({ error: check.reason });
  } else {
    var text = check.text;
  }

  if (!text && !hasVideo && !hasGame) {
    return res.status(400).json({ error: 'Paylaşılacak bir içerik seçin' });
  }

  let fileRef = null;
  if (hasVideo) fileRef = registerFile(req.files.video[0], 'video', req.user, req.body.title);
  if (hasGame) fileRef = registerFile(req.files.game[0], 'game', req.user, req.body.title);

  const post = {
    id: uid(),
    userId: req.user.id,
    text,
    fileId: fileRef ? fileRef.id : null,
    createdAt: Date.now(),
    likes: [],
    comments: [],
    reports: [],
    hidden: false,
  };
  db.posts.unshift(post);
  saveDb();
  res.json({ post: shapePost(post, req.user) });
});

function registerFile(file, kind, user, title) {
  const id = uid();
  const ext = path.extname(file.originalname).toLowerCase();
  const entry = {
    id,
    owner: user.id,
    kind,
    filename: file.filename,
    origName: file.originalname,
    mime: file.mimetype,
    size: file.size,
    title: String(title || path.parse(file.originalname).name).slice(0, 80),
    createdAt: Date.now(),
    mode: 'single', // 'single' = tek html, 'bundle' = zip paketi
    entry: null,    // paketteki giriş html dosyası
  };

  // ZIP paketi: tüm oyun dosyalarını aç
  if (kind === 'game' && ext === '.zip') {
    const destDir = path.join(GAME_DIR, id);
    fs.mkdirSync(destDir, { recursive: true });
    const result = extractGameZip(file.path, destDir);

    // Geçici zip dosyasını kaldır
    fs.unlink(file.path, () => {});

    if (!result.ok) {
      fs.rmSync(destDir, { recursive: true, force: true });
      throw new Error(result.error);
    }

    entry.mode = 'bundle';
    entry.filename = id; // dizin adı olarak kullanılır
    entry.entry = result.entry;
    entry.size = dirSize(destDir);
  }

  db.files.push(entry);
  saveDb();
  return entry;
}

function dirSize(dir) {
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    total += st.isDirectory() ? dirSize(p) : st.size;
  }
  return total;
}

function shapePost(post, viewer) {
  const author = db.users.find((u) => u.id === post.userId);
  const file = post.fileId ? db.files.find((f) => f.id === post.fileId) : null;
  return {
    id: post.id,
    text: post.text,
    hidden: post.hidden,
    createdAt: post.createdAt,
    author: author ? publicUser(author) : { id: '0', username: 'silinmiş' },
    likes: post.likes.length,
    liked: viewer ? post.likes.includes(viewer.id) : false,
    comments: post.comments
      .filter((c) => !c.hidden)
      .map((c) => {
        const cu = db.users.find((u) => u.id === c.userId);
        return { id: c.id, text: c.text, createdAt: c.createdAt, author: cu ? publicUser(cu) : { username: '?' } };
      }),
    file: file
      ? {
          id: file.id,
          kind: file.kind,
          title: file.title,
          url: file.kind === 'video' ? `/uploads/videos/${file.filename}` : `/game/${file.id}`,
          size: file.size,
        }
      : null,
  };
}

app.get('/api/posts', (req, res) => {
  const viewer = getUserByToken((req.headers.authorization || '').replace('Bearer ', ''));
  const posts = db.posts.filter((p) => !p.hidden).slice(0, 100);
  res.json({ posts: posts.map((p) => shapePost(p, viewer)) });
});

app.post('/api/posts/:id/like', auth, (req, res) => {
  const post = db.posts.find((p) => p.id === req.params.id);
  if (!post) return res.status(404).json({ error: 'Gönderi bulunamadı' });
  const i = post.likes.indexOf(req.user.id);
  if (i >= 0) post.likes.splice(i, 1);
  else post.likes.push(req.user.id);
  saveDb();
  res.json({ likes: post.likes.length, liked: i < 0 });
});

// Gönderi silme (yalnızca sahibi)
app.delete('/api/posts/:id', auth, (req, res) => {
  const index = db.posts.findIndex((p) => p.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Gönderi bulunamadı' });
  const post = db.posts[index];
  if (post.userId !== req.user.id) return res.status(403).json({ error: 'Yalnızca kendi gönderini silebilirsin' });

  // Bağlı dosyayı diskten kaldır
  if (post.fileId) {
    const fIndex = db.files.findIndex((f) => f.id === post.fileId);
    if (fIndex !== -1) {
      const file = db.files[fIndex];
      if (file.mode === 'bundle') {
        // Zip paketi: tüm dizini kaldır
        fs.rm(path.join(GAME_DIR, file.filename), { recursive: true, force: true }, (err) => {
          if (err) console.error('Paket silinemedi:', err.message);
        });
      } else {
        const dir = file.kind === 'game' ? GAME_DIR : VIDEO_DIR;
        fs.unlink(path.join(dir, file.filename), (err) => {
          if (err && err.code !== 'ENOENT') console.error('Dosya silinemedi:', err.message);
        });
      }
      db.files.splice(fIndex, 1);
    }
  }

  db.posts.splice(index, 1);
  saveDb();
  res.json({ ok: true });
});

// Yorum silme (yalnızca sahibi)
app.delete('/api/comments/:id', auth, (req, res) => {
  for (const post of db.posts) {
    const i = post.comments.findIndex((c) => c.id === req.params.id);
    if (i === -1) continue;
    if (post.comments[i].userId !== req.user.id) {
      return res.status(403).json({ error: 'Yalnızca kendi yorumunu silebilirsin' });
    }
    post.comments.splice(i, 1);
    saveDb();
    return res.json({ ok: true });
  }
  return res.status(404).json({ error: 'Yorum bulunamadı' });
});

app.post('/api/posts/:id/comments', auth, (req, res) => {
  if (!rateLimit('cmt:' + req.user.id, 20, 60_000)) {
    return res.status(429).json({ error: 'Çok fazla yorum yaptınız' });
  }
  const post = db.posts.find((p) => p.id === req.params.id);
  if (!post) return res.status(404).json({ error: 'Gönderi bulunamadı' });
  const check = moderateText(req.body.text || '');
  if (!check.ok) return res.status(400).json({ error: check.reason });
  const comment = { id: uid(), userId: req.user.id, text: check.text, createdAt: Date.now(), hidden: false, reports: [] };
  post.comments.push(comment);
  saveDb();
  res.json({ comment: { id: comment.id, text: comment.text, createdAt: comment.createdAt, author: publicUser(req.user) } });
});

// ---------------------------------------------------------------- Moderasyon
// Admin kim? ADMIN_USERNAME ortam değişkeni (virgülle liste) varsa o kullanıcılar,
// yoksa ilk kayıt olan
function isAdmin(user) {
  const list = (process.env.ADMIN_USERNAME || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (list.length) return list.includes(user.username.toLowerCase());
  return db.users.length > 0 && db.users[0].id === user.id;
}

function publicUserFull(u) {
  return { ...publicUser(u), admin: isAdmin(u), banned: !!u.banned, posts: db.posts.filter((p) => p.userId === u.id).length };
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req.user)) return res.status(403).json({ error: 'Bu sayfa yalnızca moderatörlere açık' });
  next();
}

// Bulunduğu hedefi (gönderi/yorum/mesaj) döndürür
function findTarget(targetType, targetId) {
  if (targetType === 'post') return db.posts.find((p) => p.id === targetId) || null;
  if (targetType === 'comment') {
    for (const p of db.posts) {
      const c = p.comments.find((c) => c.id === targetId);
      if (c) return c;
    }
    return null;
  }
  if (targetType === 'message') return db.messages.find((m) => m.id === targetId) || null;
  return null;
}

// Aktif moderatörlere anlık bildirim gönder
function notifyAdmins(payload) {
  const msg = JSON.stringify(payload);
  for (const u of db.users) {
    if (!isAdmin(u)) continue;
    for (const s of sockets.get(u.id) || []) {
      if (s.readyState === 1) s.send(msg);
    }
  }
}

// Bildirim (rapor) sistemi: 3 farklı kullanıcı bildirirse içerik otomatik gizlenir + moderatöre düşer
function handleReport(req, res, targetType) {
  if (!rateLimit('rep:' + req.user.id, 10, 60_000)) {
    return res.status(429).json({ error: 'Çok fazla bildirim gönderdiniz' });
  }
  const { targetId, reason } = req.body || {};

  // Aynı kişi aynı içeriği tekrar bildiremez
  const already = db.reports.find(
    (r) => r.targetType === targetType && r.targetId === targetId && r.by === req.user.id && !r.resolved
  );
  if (already) return res.status(409).json({ error: 'Bu içeriği zaten bildirdin' });

  const report = {
    id: uid(),
    targetType,
    targetId,
    reason: String(reason || 'diğer').slice(0, 200),
    by: req.user.id,
    createdAt: Date.now(),
    resolved: false,
  };
  db.reports.push(report);

  const target = findTarget(targetType, targetId);
  let autoHidden = false;
  if (target) {
    target.reports = target.reports || [];
    if (!target.reports.includes(req.user.id)) target.reports.push(req.user.id);
    const uniqueReporters = new Set(target.reports);
    if (uniqueReporters.size >= 3 && !target.hidden) {
      target.hidden = true;
      target.autoHidden = true;
      autoHidden = true;
    }
  }

  saveDb();

  // Moderatörlere anlık bildirim
  notifyAdmins({
    type: 'admin_report',
    targetType,
    targetId,
    reason: report.reason,
    reporter: req.user.username,
    autoHidden,
  });

  res.json({ ok: true, autoHidden });
}

app.post('/api/posts/:id/report', auth, (req, res) => handleReport({ ...req, params: { ...req.params, id: req.params.id }, body: { ...req.body, targetId: req.params.id } }, res, 'post'));
app.post('/api/comments/:id/report', auth, (req, res) => handleReport({ ...req, params: { ...req.params, id: req.params.id }, body: { ...req.body, targetId: req.params.id } }, res, 'comment'));
app.post('/api/messages/:id/report', auth, (req, res) => handleReport({ ...req, params: { ...req.params, id: req.params.id }, body: { ...req.body, targetId: req.params.id } }, res, 'message'));

// ------------------------------------------------------------ Admin Paneli
// İstatistikler
app.get('/api/admin/stats', auth, requireAdmin, (req, res) => {
  res.json({
    users: db.users.length,
    banned: db.users.filter((u) => u.banned).length,
    posts: db.posts.length,
    hidden: db.posts.filter((p) => p.hidden).length + db.messages.filter((m) => m.hidden).length,
    reports: db.reports.length,
    pending: db.reports.filter((r) => !r.resolved).length,
    games: db.files.filter((f) => f.kind === 'game').length,
    videos: db.files.filter((f) => f.kind === 'video').length,
    messages: db.messages.length,
  });
});

// Bekleyen bildirimler (hedef bazında gruplanmış)
app.get('/api/admin/reports', auth, requireAdmin, (req, res) => {
  const groups = new Map();

  for (const r of db.reports) {
    const key = r.targetType + ':' + r.targetId;
    if (!groups.has(key)) {
      const target = findTarget(r.targetType, r.targetId);
      let content = null;
      let author = null;
      let parentPostId = null;

      if (r.targetType === 'post' && target) {
        content = target.text || (target.fileId ? '[dosya içeriği]' : '[boş]');
        const u = db.users.find((u) => u.id === target.userId);
        author = u ? u.username : '?';
      } else if (r.targetType === 'comment' && target) {
        content = target.text;
        const u = db.users.find((u) => u.id === target.userId);
        author = u ? u.username : '?';
        for (const p of db.posts) if (p.comments.some((c) => c.id === r.targetId)) parentPostId = p.id;
      } else if (r.targetType === 'message' && target) {
        content = target.text;
        const u = db.users.find((u) => u.id === target.from);
        author = u ? u.username : '?';
      }

      groups.set(key, {
        key,
        targetType: r.targetType,
        targetId: r.targetId,
        content: content === null ? '[silinmiş]' : String(content).slice(0, 500),
        author,
        parentPostId,
        exists: !!target,
        hidden: target ? !!target.hidden : true,
        autoHidden: target ? !!target.autoHidden : false,
        resolved: false,
        resolution: null,
        reports: [],
      });
    }

    const g = groups.get(key);
    const reporter = db.users.find((u) => u.id === r.by);
    g.reports.push({
      id: r.id,
      reporter: reporter ? reporter.username : '?',
      reason: r.reason,
      createdAt: r.createdAt,
      resolved: !!r.resolved,
    });
    if (r.resolved) {
      g.resolved = true;
      g.resolution = r.resolution || 'kept';
    }
  }

  const list = [...groups.values()].sort((a, b) => {
    const aTime = Math.max(...a.reports.map((r) => r.createdAt));
    const bTime = Math.max(...b.reports.map((r) => r.createdAt));
    return bTime - aTime;
  });

  res.json({ reports: list });
});

// Karar: keep = açık kalsın, delete = sil, unhide = geri aç
app.post('/api/admin/reports/:key/resolve', auth, requireAdmin, (req, res) => {
  const [targetType, targetId] = String(req.params.key).split(':');
  const action = req.body?.action;

  if (!['keep', 'delete', 'unhide'].includes(action)) {
    return res.status(400).json({ error: 'Geçersiz işlem' });
  }

  const target = findTarget(targetType, targetId);

  if (action === 'delete') {
    if (targetType === 'post') {
      const i = db.posts.findIndex((p) => p.id === targetId);
      if (i !== -1) {
        const post = db.posts[i];
        if (post.fileId) {
          const fIndex = db.files.findIndex((f) => f.id === post.fileId);
          if (fIndex !== -1) {
            const file = db.files[fIndex];
            if (file.mode === 'bundle') fs.rmSync(path.join(GAME_DIR, file.filename), { recursive: true, force: true });
            else fs.unlinkSync(path.join(file.kind === 'game' ? GAME_DIR : VIDEO_DIR, file.filename));
            db.files.splice(fIndex, 1);
          }
        }
        db.posts.splice(i, 1);
      }
    } else if (targetType === 'comment') {
      for (const p of db.posts) {
        const i = p.comments.findIndex((c) => c.id === targetId);
        if (i !== -1) { p.comments.splice(i, 1); break; }
      }
    } else if (targetType === 'message') {
      const i = db.messages.findIndex((m) => m.id === targetId);
      if (i !== -1) db.messages.splice(i, 1);
    }
  } else if (target) {
    target.hidden = action === 'unhide' ? false : false; // keep ve unhide = görünür
    target.autoHidden = false;
    target.reports = []; // tekrar aynı raporlarla gizlenmesin
    if (action === 'keep') target.modStatus = 'kept';
    if (action === 'unhide') target.modStatus = 'restored';
  }

  // Bu hedefe ait tüm raporları çözüldü işaretle
  let count = 0;
  for (const r of db.reports) {
    if (r.targetType === targetType && r.targetId === targetId && !r.resolved) {
      r.resolved = true;
      r.resolution = action;
      r.resolvedBy = req.user.id;
      r.resolvedAt = Date.now();
      count++;
    }
  }

  saveDb();
  res.json({ ok: true, resolved: count, action });
});

// Kullanıcıları listele
app.get('/api/admin/users', auth, requireAdmin, (req, res) => {
  const users = db.users
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((u) => {
      const reportsAgainst = db.reports.filter((r) => {
        const t = findTarget(r.targetType, r.targetId);
        if (!t) return false;
        if (r.targetType === 'message') return t.from === u.id;
        return t.userId === u.id;
      }).length;
      return {
        ...publicUserFull(u),
        reportsAgainst,
        lastActive: u.lastActive || null,
      };
    });
  res.json({ users });
});

// Kullanıcıyı askıya al / geri aç
app.post('/api/admin/users/:username/ban', auth, requireAdmin, (req, res) => {
  const user = db.users.find((u) => u.username.toLowerCase() === String(req.params.username).toLowerCase());
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (user.id === req.user.id) return res.status(400).json({ error: 'Kendini askıya alamazsın' });

  const ban = !!req.body?.banned;
  user.banned = ban;
  if (ban) user.tokens = []; // tüm oturumları düşür
  saveDb();

  notifyAdmins({ type: 'admin_action', text: (ban ? '🚫 Askıya alındı: ' : '✅ Geri açıldı: ') + user.username, by: req.user.username });
  res.json({ ok: true, banned: ban, user: publicUserFull(user) });
});

// ------------------------------------------------------------------- Oyunlar
app.get('/api/games', (req, res) => {
  const games = db.files
    .filter((f) => f.kind === 'game')
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((f) => {
      const owner = db.users.find((u) => u.id === f.owner);
      return { id: f.id, title: f.title, url: `/game/${f.id}`, size: f.size, createdAt: f.createdAt, owner: owner ? owner.username : '?' };
    });
  res.json({ games });
});

// ------------------------------------------------------------------- Profiller
app.get('/api/users/:username', (req, res) => {
  const user = db.users.find((u) => u.username.toLowerCase() === req.params.username.toLowerCase());
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  const posts = db.posts.filter((p) => p.userId === user.id && !p.hidden);
  res.json({ user: publicUser(user), posts: posts.map((p) => shapePost(p, null)) });
});

// ------------------------------------------------------- Özel Mesaj Geçmişi
app.get('/api/dm/:username', auth, (req, res) => {
  const other = db.users.find((u) => u.username.toLowerCase() === req.params.username.toLowerCase());
  if (!other) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });

  // Konuşmayı açınca bana gelen mesajları okundu işaretle
  let changed = false;
  for (const m of db.messages) {
    if (m.to === req.user.id && m.from === other.id && !m.read) {
      m.read = true;
      changed = true;
    }
  }
  if (changed) saveDb();

  const msgs = db.messages
    .filter(
      (m) =>
        !m.hidden &&
        ((m.from === req.user.id && m.to === other.id) || (m.from === other.id && m.to === req.user.id))
    )
    .slice(-200)
    .map(shapeMessage);
  res.json({ user: publicUser(other), messages: msgs });
});

// WhatsApp tarzı konuşma listesi: son mesaj + okunmamış sayısı
app.get('/api/dms', auth, (req, res) => {
  const convs = new Map();

  for (const m of db.messages) {
    if (!m.to || m.hidden) continue;
    if (m.from !== req.user.id && m.to !== req.user.id) continue;

    const otherId = m.from === req.user.id ? m.to : m.from;
    let c = convs.get(otherId);
    if (!c) {
      c = { userId: otherId, last: null, count: 0, unread: 0 };
      convs.set(otherId, c);
    }
    c.count++;
    if (!c.last || m.createdAt > c.last.createdAt) c.last = m;
    if (m.to === req.user.id && !m.read) c.unread++;
  }

  const list = [...convs.values()]
    .map((c) => {
      const u = db.users.find((x) => x.id === c.userId);
      return {
        username: u ? u.username : '?',
        banned: u ? !!u.banned : false,
        last: c.last ? shapeMessage(c.last) : null,
        count: c.count,
        unread: c.unread,
        isMine: c.last ? c.last.from === req.user.id : false,
      };
    })
    .sort((a, b) => (b.last ? b.last.createdAt : 0) - (a.last ? a.last.createdAt : 0));

  res.json({ conversations: list });
});

function shapeMessage(m) {
  const from = db.users.find((u) => u.id === m.from);
  return {
    id: m.id,
    from: from ? from.username : '?',
    to: m.to ? (db.users.find((u) => u.id === m.to) || {}).username : null,
    text: m.text,
    createdAt: m.createdAt,
    read: m.read !== false,
  };
}

// ------------------------------------------------------------------- Kurallar
// KVKK aydınlatma metni (ayrı sayfa)
app.get('/kvkk', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'kvkk.html'));
});
app.get('/kurallar', (req, res) => res.redirect('/?modal=rules'));

// KVKK m.11/4 — kişisel verilerin bir kopyasını indirme hakkı
app.get('/api/me/export', auth, (req, res) => {
  const me = req.user;
  const data = {
    aciklama: 'Mediascript kişisel veri dışa aktarımı',
    olusturulma: new Date().toISOString(),
    hesap: {
      id: me.id,
      kullaniciAdi: me.username,
      biyografi: me.bio || '',
      uyelikTarihi: new Date(me.createdAt).toISOString(),
      admin: isAdmin(me),
      askida: !!me.banned,
      oturumSayisi: (me.tokens || []).length,
    },
    gonderiler: db.posts
      .filter((p) => p.userId === me.id)
      .map((p) => ({
        id: p.id,
        metin: p.text,
        tarih: new Date(p.createdAt).toISOString(),
        begeniSayisi: (p.likes || []).length,
        yorumlar: (p.comments || []).map((c) => ({ metin: c.text, tarih: new Date(c.createdAt).toISOString() })),
      })),
    yorumlar: db.posts
      .flatMap((p) => (p.comments || []).filter((c) => c.userId === me.id).map((c) => ({ gonderiId: p.id, metin: c.text, tarih: new Date(c.createdAt).toISOString() }))),
    mesajlar: db.messages
      .filter((m) => m.from === me.id || m.to === me.id)
      .map((m) => ({
        yon: m.from === me.id ? 'giden' : 'gelen',
        metin: m.text,
        tarih: new Date(m.createdAt).toISOString(),
        okundu: m.read !== false,
      })),
    bildirimler: db.reports
      .filter((r) => r.by === me.id)
      .map((r) => ({ hedefTipi: r.targetType, sebep: r.reason, tarih: new Date(r.createdAt).toISOString() })),
    tutulanDosyalar: db.files
      .filter((f) => f.owner === me.id)
      .map((f) => ({ ad: f.origName, tur: f.kind, boyut: f.size, tarih: new Date(f.createdAt).toISOString() })),
  };
  res.setHeader('Content-Disposition', 'attachment; filename="mediascript-verilerim.json"');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(data, null, 2));
});

// KVKK m.11/6 — hesabın ve verilerin silinmesi
app.delete('/api/me', auth, async (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'Şifrenizi girin' });
  const ok = await bcrypt.compare(password, req.user.passHash);
  if (!ok) return res.status(401).json({ error: 'Şifre hatalı' });

  const me = req.user;

  // Gönderileri ve bağlı dosyaları sil
  for (const post of db.posts.filter((p) => p.userId === me.id)) {
    if (post.fileId) {
      const fIndex = db.files.findIndex((f) => f.id === post.fileId);
      if (fIndex !== -1) {
        const file = db.files[fIndex];
        if (file.mode === 'bundle') fs.rmSync(path.join(GAME_DIR, file.filename), { recursive: true, force: true });
        else fs.unlinkSync(path.join(file.kind === 'game' ? GAME_DIR : VIDEO_DIR, file.filename));
        db.files.splice(fIndex, 1);
      }
    }
  }
  db.posts = db.posts.filter((p) => p.userId !== me.id);

  // Yorumları sil
  for (const p of db.posts) p.comments = (p.comments || []).filter((c) => c.userId !== me.id);

  // Mesajları sil (giden + gelen)
  const deletedMsgIds = db.messages.filter((m) => m.from === me.id || m.to === me.id).map((m) => m.id);
  db.messages = db.messages.filter((m) => m.from !== me.id && m.to !== me.id);

  // Bildirimleri ve hesabın kalan izlerini temizle
  db.reports = db.reports.filter((r) => r.by !== me.id);
  db.users = db.users.filter((u) => u.id !== me.id);
  db.files = db.files.filter((f) => f.owner !== me.id);

  saveDb();

  // Diğer kullanıcılara silme bildirimi gönder
  const payload = JSON.stringify({ type: 'messages_deleted', ids: deletedMsgIds });
  for (const set of sockets.values()) for (const s of set) if (s.readyState === 1) s.send(payload);

  res.json({ ok: true, silinen: { gonderi: db.posts.length, mesaj: deletedMsgIds.length } });
});

app.get('/api/rules', (req, res) => {
  res.json({
    rules: [
      '18 yaş altı kullanıcıların ebeveyn onayı ile kullanması önerilir; 13 yaş altı hesaplar kabul edilmez.',
      'Yasadışı içerik (çocuk istismarı, terör propagandası, uyuşturucu ticareti vb.) kesinlikle yasaktır ve rapor edildiğinde hesap kalıcı olarak kapatılır.',
      'Telif hakkı ihlali yapan paylaşımlar (korsan film, oyun, müzik) kaldırılır; DMCA/bildirim talepleri değerlendirilir.',
      'Hakaret, tehdit, taciz, nefret söylemi ve kişisel veri (adres, telefon) paylaşımı yasaktır.',
      'Spam, bot, sahte hesap ve reklam amaçlı toplu mesaj gönderimi yasaktır.',
      'İçerik paylaşan kullanıcı, yüklediği içeriğin tüm yasal sorumluluğunu taşır.',
      'Üç farklı kullanıcı tarafından bildirilen içerik otomatik olarak gizlenir ve incelenir.',
    ],
  });
});

// Sunucuyu tüm arayüzlere aç (WiFi/LAN erişimi dahil)
const server = http.createServer(app);

// ------------------------------------------------------------------ WebSocket
const wss = new WebSocketServer({ server, path: '/ws' });
const sockets = new Map(); // userId -> Set<ws>

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const user = getUserByToken(url.searchParams.get('token'));
  if (!user || user.banned) {
    ws.close(4001, 'Yetkisiz');
    return;
  }
  ws.user = user;
  if (!sockets.has(user.id)) sockets.set(user.id, new Set());
  sockets.get(user.id).add(ws);

  broadcast({ type: 'presence', online: sockets.size });

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    if (data.type === 'chat') {
      if (!rateLimit('ws:' + user.id, 20, 10_000)) {
        return ws.send(JSON.stringify({ type: 'error', error: 'Mesaj gönderim hız sınırı aşıldı' }));
      }
      const check = moderateText(data.text || '');
      if (!check.ok) return ws.send(JSON.stringify({ type: 'error', error: check.reason }));

      const msg = { id: uid(), from: user.id, to: null, text: check.text, createdAt: Date.now(), reports: [], hidden: false };
      db.messages.push(msg);
      if (db.messages.length > 5000) db.messages.splice(0, db.messages.length - 5000);
      saveDb();
      broadcast({ type: 'chat', message: shapeMessage(msg) });
    }

    if (data.type === 'dm') {
      const to = db.users.find((u) => u.username.toLowerCase() === String(data.to || '').toLowerCase());
      if (!to) return;
      if (!rateLimit('ws:' + user.id, 20, 10_000)) {
        return ws.send(JSON.stringify({ type: 'error', error: 'Mesaj gönderim hız sınırı aşıldı' }));
      }
      const check = moderateText(data.text || '');
      if (!check.ok) return ws.send(JSON.stringify({ type: 'error', error: check.reason }));

      const msg = { id: uid(), from: user.id, to: to.id, text: check.text, createdAt: Date.now(), reports: [], hidden: false, read: false };
      db.messages.push(msg);
      saveDb();

      const payload = JSON.stringify({ type: 'dm', message: shapeMessage(msg) });
      for (const target of [user.id, to.id]) {
        for (const s of sockets.get(target) || []) {
          if (s.readyState === 1) s.send(payload);
        }
      }
    }
  });

  ws.on('close', () => {
    const set = sockets.get(user.id);
    if (set) {
      set.delete(ws);
      if (set.size === 0) sockets.delete(user.id);
    }
    broadcast({ type: 'presence', online: sockets.size });
  });
});

function broadcast(obj) {
  const payload = JSON.stringify(obj);
  for (const set of sockets.values()) {
    for (const ws of set) {
      if (ws.readyState === 1) ws.send(payload);
    }
  }
}

// Son mesajları ilk yüklemede çekmek için
app.get('/api/chat', auth, (req, res) => {
  const msgs = db.messages.filter((m) => !m.to && !m.hidden).slice(-100).map(shapeMessage);
  res.json({ messages: msgs });
});

// --------------------------------------------------- Mesaj Silme (KVKK m.11/6)
// Kendi mesajını silebilir (genel sohbet veya özel mesaj)
function deleteMessage(msgId, user) {
  const i = db.messages.findIndex((m) => m.id === msgId);
  if (i === -1) return { ok: false, status: 404, error: 'Mesaj bulunamadı' };
  const msg = db.messages[i];
  if (msg.from !== user.id) return { ok: false, status: 403, error: 'Sadece kendi mesajını silebilirsin' };

  db.messages.splice(i, 1);
  saveDb();

  // İlgili taraflara anlık silme bildirimi
  const targets = new Set([user.id]);
  if (msg.to) targets.add(msg.to);
  const payload = JSON.stringify({ type: 'msg_deleted', id: msgId });
  for (const uidKey of targets) {
    for (const s of sockets.get(uidKey) || []) {
      if (s.readyState === 1) s.send(payload);
    }
  }
  // Genel sohbette herkese duyur
  if (!msg.to) broadcast({ type: 'msg_deleted', id: msgId });

  return { ok: true };
}

app.delete('/api/messages/:id', auth, (req, res) => {
  if (!rateLimit('del:' + req.user.id, 30, 60_000)) {
    return res.status(429).json({ error: 'Çok fazla silme işlemi' });
  }
  const r = deleteMessage(req.params.id, req.user);
  if (!r.ok) return res.status(r.status).json({ error: r.error });
  res.json({ ok: true });
});

// Hata yakalayıcı (multer dahil)
app.use((err, req, res, next) => {
  if (err) return res.status(400).json({ error: err.message });
  next();
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  ┌─────────────────────────────────────────┐');
  console.log('  │  🎬 Mediascript çalışıyor               │');
  console.log('  ├─────────────────────────────────────────┤');
  console.log(`  │  Yerel  : http://localhost:${PORT}         │`);
  console.log('  │  WiFi   : http://<bilgisayar-ip>:' + PORT + '   │');
  console.log('  └─────────────────────────────────────────┘');
  console.log('');
});
