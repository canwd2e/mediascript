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

app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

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
const ALLOWED_GAME = ['text/html', 'application/octet-stream'];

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
      if (ext !== '.html' || !ALLOWED_GAME.includes(file.mimetype)) {
        return cb(new Error('Oyunlar yalnızca .html dosyası olarak yüklenebilir'));
      }
      return cb(null, true);
    }
    if (!ALLOWED_VIDEO.includes(file.mimetype)) {
      return cb(new Error('Desteklenmeyen video formatı (mp4, webm, ogg)'));
    }
    cb(null, true);
  },
});

// Oyun dosyaları sandbox iframe içinde çalışır: izin verilen tek yetki 'allow-scripts'
function serveGame(req, res) {
  const file = db.files.find((f) => f.id === req.params.id && f.kind === 'game');
  if (!file) return res.status(404).send('Oyun bulunamadı');
  const filePath = path.join(GAME_DIR, file.filename);
  if (!fs.existsSync(filePath)) return res.status(404).send('Dosya yok');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', "default-src 'self' data: blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'");
  fs.createReadStream(filePath).pipe(res);
}
app.get('/game/:id', serveGame);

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
<iframe id="frame" class="game-frame" sandbox="allow-scripts" src="/game/${file.id}"></iframe>
<div id="hint">İçeriğe tıkla — oyun oynamaya başlamak için fare/klavye gerekir</div>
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
  const entry = {
    id: uid(),
    owner: user.id,
    kind,
    filename: file.filename,
    origName: file.originalname,
    mime: file.mimetype,
    size: file.size,
    title: String(title || path.parse(file.originalname).name).slice(0, 80),
    createdAt: Date.now(),
  };
  db.files.push(entry);
  saveDb();
  return entry;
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
      const dir = file.kind === 'game' ? GAME_DIR : VIDEO_DIR;
      const filePath = path.join(dir, file.filename);
      fs.unlink(filePath, (err) => { if (err && err.code !== 'ENOENT') console.error('Dosya silinemedi:', err.message); });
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

// Bildirim (rapor) sistemi: 3 farklı kullanıcı bildirirse içerik gizlenir
function handleReport(req, res, targetType) {
  if (!rateLimit('rep:' + req.user.id, 10, 60_000)) {
    return res.status(429).json({ error: 'Çok fazla bildirim gönderdiniz' });
  }
  const { targetId, reason } = req.body || {};
  const report = { id: uid(), targetType, targetId, reason: String(reason || 'diğer').slice(0, 200), by: req.user.id, createdAt: Date.now() };
  db.reports.push(report);

  let target = null;
  if (targetType === 'post') target = db.posts.find((p) => p.id === targetId);
  if (targetType === 'comment') {
    for (const p of db.posts) {
      const c = p.comments.find((c) => c.id === targetId);
      if (c) { target = c; break; }
    }
  }
  if (targetType === 'message') target = db.messages.find((m) => m.id === targetId);

  if (target) {
    target.reports = target.reports || [];
    target.reports.push(req.user.id);
    const uniqueReporters = new Set(target.reports);
    if (uniqueReporters.size >= 3) {
      if (targetType === 'message') target.hidden = true;
      else target.hidden = true;
    }
  }
  saveDb();
  res.json({ ok: true });
}

app.post('/api/posts/:id/report', auth, (req, res) => handleReport({ ...req, params: { ...req.params, id: req.params.id }, body: { ...req.body, targetId: req.params.id } }, res, 'post'));
app.post('/api/comments/:id/report', auth, (req, res) => handleReport({ ...req, params: { ...req.params, id: req.params.id }, body: { ...req.body, targetId: req.params.id } }, res, 'comment'));
app.post('/api/messages/:id/report', auth, (req, res) => handleReport({ ...req, params: { ...req.params, id: req.params.id }, body: { ...req.body, targetId: req.params.id } }, res, 'message'));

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

function shapeMessage(m) {
  const from = db.users.find((u) => u.id === m.from);
  return {
    id: m.id,
    from: from ? from.username : '?',
    to: m.to ? (db.users.find((u) => u.id === m.to) || {}).username : null,
    text: m.text,
    createdAt: m.createdAt,
  };
}

// ------------------------------------------------------------------- Kurallar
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

      const msg = { id: uid(), from: user.id, to: to.id, text: check.text, createdAt: Date.now(), reports: [], hidden: false };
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
