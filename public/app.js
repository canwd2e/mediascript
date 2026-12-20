/* ================= Mediascript — İstemci ================= */

const $ = (id) => document.getElementById(id);
let token = localStorage.getItem('ms_token') || null;
let currentUser = null;
let ws = null;
let selectedFile = null; // { input, kind }
let currentChat = { type: 'global', name: null };
let unread = 0;
const chatCache = { global: [], dm: {} };

// ------------------------------------------------------------- Yardımcılar
async function api(path, opts = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (opts.json) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
    delete opts.json;
  }
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Sunucu hatası (' + res.status + ')');
  return data;
}

function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}

function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'şimdi';
  if (s < 3600) return Math.floor(s / 60) + ' dk';
  if (s < 86400) return Math.floor(s / 3600) + ' sa';
  return new Date(ts).toLocaleDateString('tr-TR');
}

function closeModal(id) { $(id).classList.add('hidden'); }

// ------------------------------------------------------------- Bildirimler
let audioCtx = null;

/** Mesaj geldiğinde çalan kısa bildirim sesi (dosya gerekmez) */
function playNotifSound() {
  if (localStorage.getItem('ms_sound') === '0') return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume();

    const now = audioCtx.currentTime;
    const notes = [
      { f: 988, t: 0, d: 0.12 },   // B5
      { f: 1319, t: 0.11, d: 0.2 }, // E6
    ];
    notes.forEach((n) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = n.f;
      gain.gain.setValueAtTime(0.0001, now + n.t);
      gain.gain.exponentialRampToValueAtTime(0.22, now + n.t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.t + n.d);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + n.t);
      osc.stop(now + n.t + n.d + 0.05);
    });
  } catch (e) { /* ses çalınamadıysa sessizce geç */ }
}

/** Masaüstü bildirimi (izin verilmişse) */
function desktopNotify(title, body, tag) {
  if (localStorage.getItem('ms_notif') !== '1') return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification(title, { body: String(body).slice(0, 140), tag: tag || 'mediascript' });
  } catch (e) { /* yoksay */ }
}

/** Gelen mesaj için tüm bildirimleri tetikler */
function notifyIncoming(title, body, opts = {}) {
  const { sound = true, toastMsg = null } = opts;
  if (sound) playNotifSound();
  desktopNotify(title, body, 'ms-' + title);
  if (toastMsg) toast(toastMsg);
}

function updateNotifBtn() {
  const btn = $('notifBtn');
  if (!btn) return;
  const granted = 'Notification' in window && Notification.permission === 'granted';
  const on = granted && localStorage.getItem('ms_notif') === '1';
  const soundOn = localStorage.getItem('ms_sound') !== '0';
  btn.textContent = on ? '🔔 Bildirim' : soundOn ? '🔕 Ses' : '🔕 Kapalı';
  btn.style.opacity = on || soundOn ? '1' : '.6';
}

$('notifBtn').addEventListener('click', async () => {
  // Ses + masaüstü bildirimi birlikte açılır/kapatılır
  const currentlyOn = localStorage.getItem('ms_notif') === '1';

  if (!currentlyOn) {
    if (!('Notification' in window)) {
      localStorage.setItem('ms_sound', '1');
      toast('Masaüstü bildirim desteklenmiyor, sesli bildirim açıldı 🔊');
      playNotifSound();
      updateNotifBtn();
      return;
    }
    if (Notification.permission === 'denied') {
      localStorage.setItem('ms_sound', '1');
      toast('Tarayıcı masaüstü bildirimini engellemiş. Sesli bildirim açık 🔊', true);
      playNotifSound();
      updateNotifBtn();
      return;
    }
    if (Notification.permission !== 'granted') {
      try {
        const p = await Notification.requestPermission();
        if (p !== 'granted') {
          localStorage.setItem('ms_sound', '1');
          toast('İzin verilmedi, sadece sesli bildirim açıldı 🔊');
          playNotifSound();
          updateNotifBtn();
          return;
        }
      } catch (e) { /* yoksay */ }
    }
    localStorage.setItem('ms_notif', '1');
    localStorage.setItem('ms_sound', '1');
    playNotifSound();
    toast('Bildirimler açıldı 🔔 (ses + masaüstü)');
  } else {
    localStorage.setItem('ms_notif', '0');
    localStorage.setItem('ms_sound', '0');
    toast('Bildirimler kapatıldı 🔕');
  }
  updateNotifBtn();
});

// ------------------------------------------------------------- Kimlik
function showAuth() {
  $('authModal').classList.remove('hidden');
  $('app').classList.add('hidden');
  $('topbar').classList.add('hidden');
  $('footer').classList.add('hidden');
}

function enterApp() {
  $('authModal').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('topbar').classList.remove('hidden');
  $('footer').classList.remove('hidden');
  $('composerAvatar').textContent = currentUser.username[0].toUpperCase();
  $('profileAvatar').textContent = currentUser.username[0].toUpperCase();
  $('profileName').textContent = currentUser.username;
  $('profileBio').value = currentUser.bio || '';
  $('profileMeta').textContent = '@' + currentUser.username + ' • Üye: ' + new Date(currentUser.createdAt).toLocaleDateString('tr-TR');

  // Moderatör ise panel sekmesini göster
  if (currentUser.admin) $('adminNav').classList.remove('hidden');
  else $('adminNav').classList.add('hidden');
  loadFeed();
  loadGames();
  connectWs();
  loadDmList();
  updateNotifBtn();
  if ('Notification' in window && Notification.permission === 'default') {
    setTimeout(() => toast('🔔 Mesaj bildirimi için üstteki "Bildirim" butonuna tıkla'), 1200);
  }
  navigate('feed');
}

document.querySelectorAll('.tab[data-auth]').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab[data-auth]').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    const isReg = tab.dataset.auth === 'register';
    $('authSubmit').textContent = isReg ? 'Kayıt Ol' : 'Giriş Yap';
    $('kvkkCheck').classList.toggle('hidden', !isReg);
    $('authError').classList.add('hidden');
  });
});

$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = document.querySelector('.tab.active').dataset.auth;
  if (mode === 'register' && !$('kvkkAgree').checked) {
    $('authError').textContent = 'Devam etmek için KVKK metnini onaylamanız gerekiyor.';
    $('authError').classList.remove('hidden');
    return;
  }
  try {
    const data = await api('/api/' + mode, {
      method: 'POST',
      json: { username: $('authUser').value.trim(), password: $('authPass').value, kvkk: $('kvkkAgree').checked },
    });
    token = data.token;
    currentUser = data.user;
    localStorage.setItem('ms_token', token);
    enterApp();
    updateNotifBtn();
    toast(mode === 'login' ? 'Hoş geldin, ' + data.user.username + '!' : 'Hesabın oluşturuldu 🎉');
  } catch (err) {
    $('authError').textContent = err.message;
    $('authError').classList.remove('hidden');
  }
});

$('logoutBtn').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  localStorage.removeItem('ms_token');
  location.reload();
});

async function showRules() {
  try {
    const data = await api('/api/rules');
    $('rulesList').innerHTML = data.rules.map((r) => `<li>${esc(r)}</li>`).join('');
    $('rulesModal').classList.remove('hidden');
  } catch (err) { toast(err.message, true); }
}

// ------------------------------------------------------------- Gezinme
function navigate(view) {
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  $('view-' + view).classList.remove('hidden');
  document.querySelectorAll('.navbtn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'games') loadGames();
  if (view === 'chat') { loadDmList(); scrollChat(); }
  if (view === 'admin') loadAdmin();
}
document.querySelectorAll('.navbtn').forEach((b) =>
  b.addEventListener('click', () => {
    if (b.dataset.view === 'profile' && currentUser) openProfile(currentUser.username);
    else navigate(b.dataset.view);
  })
);

function totalUnread() {
  return unread + Object.values(dmUnread).reduce((a, b) => a + b, 0);
}

function updateBadge() {
  const badge = $('chatBadge');
  if (!badge) return;
  const total = totalUnread();
  badge.textContent = total > 99 ? '99+' : total;
  badge.classList.toggle('hidden', total === 0);
}

// ------------------------------------------------------------- Dosya Seçimi
function bindFileInput(inputId, kind) {
  $(inputId).addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const max = kind === 'video' ? 200 * 1024 * 1024 : 100 * 1024 * 1024;
    if (file.size > max) {
      toast('Dosya çok büyük (maks. ' + (kind === 'video' ? '200MB' : '100MB') + ')', true);
      e.target.value = '';
      return;
    }
    selectedFile = { input: $(inputId), kind, name: file.name };
    $('filePreview').classList.remove('hidden');
    $('filePreviewName').textContent = (kind === 'video' ? '🎥 ' : '🎮 ') + file.name;
    $('fileTitle').classList.remove('hidden');
    $('fileTitle').placeholder = kind === 'video' ? 'Video başlığı' : 'Oyun başlığı';
  });
}
bindFileInput('videoInput', 'video');
bindFileInput('gameInput', 'game');

function clearFile() {
  if (selectedFile) selectedFile.input.value = '';
  selectedFile = null;
  $('filePreview').classList.add('hidden');
  $('fileTitle').classList.add('hidden');
}

// ------------------------------------------------------------- Paylaşım
$('postBtn').addEventListener('click', async () => {
  const text = $('postText').value.trim();
  if (!text && !selectedFile) return toast('Paylaşacak bir şey seç', true);

  const fd = new FormData();
  fd.append('text', text);
  if (selectedFile) {
    fd.append(selectedFile.kind, selectedFile.input.files[0]);
    fd.append('title', $('fileTitle').value.trim());
  }

  $('postBtn').disabled = true;
  $('uploadProgress').classList.remove('hidden');

  try {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/posts');
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) $('progressBar').style.width = (e.loaded / e.total) * 100 + '%';
    };
    const result = await new Promise((resolve, reject) => {
      xhr.onload = () => {
        const data = JSON.parse(xhr.responseText || '{}');
        xhr.status >= 200 && xhr.status < 300 ? resolve(data) : reject(new Error(data.error || 'Yükleme hatası'));
      };
      xhr.onerror = () => reject(new Error('Bağlantı hatası'));
      xhr.send(fd);
    });

    $('postText').value = '';
    clearFile();
    $('fileTitle').value = '';
    toast('Paylaşıldı ✅');
    loadFeed();
    if (result.post.file && result.post.file.kind === 'game') loadGames();
  } catch (err) {
    $('postError').textContent = err.message;
    $('postError').classList.remove('hidden');
    setTimeout(() => $('postError').classList.add('hidden'), 5000);
  } finally {
    $('postBtn').disabled = false;
    $('uploadProgress').classList.add('hidden');
    $('progressBar').style.width = '0%';
  }
});

// ------------------------------------------------------------- Akış
function postHtml(p) {
  const file = p.file
    ? p.file.kind === 'video'
      ? `<div class="post-media"><video controls preload="metadata" src="${esc(p.file.url)}"></video></div>
         <div class="post-filetitle">🎥 ${esc(p.file.title)}</div>`
      : `<iframe class="game-frame" sandbox="allow-scripts" allow="autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write" src="${esc(p.file.url)}" title="${esc(p.file.title)}" loading="lazy"></iframe>
         <div class="post-filetitle game-bar">
           <span>🎮 ${esc(p.file.title)}</span>
           <span class="game-actions">
             <button class="btn small primary" onclick="playGame('${p.file.id}')">⛶ Tam Ekran Oyna</button>
           </span>
         </div>`
    : '';

  const isOwner = currentUser && p.author.id === currentUser.id;

  const comments = p.comments
    .map(
      (c) => `<div class="comment"><b>${esc(c.author.username)}</b> · ${timeAgo(c.createdAt)}<br>${esc(c.text)}
        ${currentUser && c.author.id === currentUser.id
          ? `<button class="linkbtn tiny" onclick="deleteComment('${c.id}')">sil</button>` : ''}
        <button class="linkbtn tiny" onclick="report('comment','${c.id}')">bildir</button></div>`
    )
    .join('');

  return `
  <article class="post" id="post-${p.id}">
    <div class="post-head">
      <span class="avatar">${esc(p.author.username[0].toUpperCase())}</span>
      <div>
        <div class="post-author" onclick="openProfile('${esc(p.author.username)}')">${esc(p.author.username)}</div>
        <div class="post-time">${timeAgo(p.createdAt)}</div>
      </div>
      ${!isOwner ? `<button class="btn small ghost post-msg" title="Mesaj gönder" onclick="messageUser('${esc(p.author.username)}')">💬</button>` : ''}
    </div>
    ${p.text ? `<div class="post-text">${esc(p.text)}</div>` : ''}
    ${file}
    <div class="post-actions">
      <button class="action-btn ${p.liked ? 'liked' : ''}" onclick="likePost('${p.id}', this)">❤ ${p.likes}</button>
      <button class="action-btn" onclick="toggleComments('${p.id}')">💬 ${p.comments.length}</button>
      ${isOwner ? `<button class="action-btn" onclick="deletePost('${p.id}')">🗑 Sil</button>` : ''}
      <button class="action-btn" onclick="report('post','${p.id}')">🚩 Bildir</button>
    </div>
    <div class="comments hidden" id="comments-${p.id}">
      ${comments}
      <form class="comment-form" onsubmit="addComment(event,'${p.id}')">
        <input type="text" placeholder="Yorum yaz..." maxlength="1000" required>
        <button class="btn small" type="submit">Gönder</button>
      </form>
    </div>
  </article>`;
}

async function loadFeed() {
  try {
    const data = await api('/api/posts');
    $('feed').innerHTML = data.posts.length
      ? data.posts.map(postHtml).join('')
      : `<div class="card muted" style="text-align:center">Henüz gönderi yok. İlk paylaşımı sen yap! 🎬</div>`;
  } catch (err) { toast(err.message, true); }
}

async function likePost(id, btn) {
  try {
    const data = await api(`/api/posts/${id}/like`, { method: 'POST' });
    btn.textContent = '❤ ' + data.likes;
    btn.classList.toggle('liked', data.liked);
  } catch (err) { toast(err.message, true); }
}

async function deletePost(id) {
  if (!confirm('Bu gönderiyi kalıcı olarak silmek istediğine emin misin?')) return;
  try {
    await api('/api/posts/' + id, { method: 'DELETE' });
    toast('Gönderi silindi 🗑');
    const el = document.getElementById('post-' + id);
    if (el) el.remove();
    else loadFeed();
    if (!$('view-profile').classList.contains('hidden')) loadProfilePosts();
    loadGames();
  } catch (err) { toast(err.message, true); }
}
window.deletePost = deletePost;

async function deleteComment(id) {
  if (!confirm('Bu yorumu silmek istediğine emin misin?')) return;
  try {
    await api('/api/comments/' + id, { method: 'DELETE' });
    toast('Yorum silindi 🗑');
    loadFeed();
    if (!$('view-profile').classList.contains('hidden')) loadProfilePosts();
  } catch (err) { toast(err.message, true); }
}
window.deleteComment = deleteComment;

function toggleComments(id) {
  document.getElementById('comments-' + id).classList.toggle('hidden');
}

async function addComment(e, id) {
  e.preventDefault();
  const input = e.target.querySelector('input');
  try {
    await api(`/api/posts/${id}/comments`, { method: 'POST', json: { text: input.value } });
    input.value = '';
    loadFeed();
    setTimeout(() => toggleComments(id), 50);
  } catch (err) { toast(err.message, true); }
}

async function report(type, id) {
  if (!confirm('Bu içeriği bildirmek istiyor musun?\n\n• 3 farklı kullanıcı bildirirse içerik otomatik gizlenir\n• Moderatör inceler ve karar verir')) return;
  try {
    const d = await api(`/api/${type}s/${id}/report`, { method: 'POST', json: { reason: 'kullanıcı bildirimi' } });
    toast(d.autoHidden
      ? 'İçerik 3 bildirim aldığı için otomatik gizlendi 🚫'
      : 'Bildirimin alındı. Moderatör inceleyecek.');
  } catch (err) { toast(err.message, true); }
}

// ------------------------------------------------------------- Moderasyon
let adminPending = 0;

function updateAdminBadge(n) {
  adminPending = n;
  const badge = $('adminBadge');
  badge.textContent = n;
  badge.classList.toggle('hidden', n === 0);
}

async function loadAdmin() {
  if (!currentUser || !currentUser.admin) return;
  try {
    const [stats, reports, users] = await Promise.all([
      api('/api/admin/stats'),
      api('/api/admin/reports'),
      api('/api/admin/users'),
    ]);
    renderAdminStats(stats);
    renderReports(reports.reports);
    renderUsers(users.users);
    updateAdminBadge(reports.reports.filter((r) => !r.resolved).length);
  } catch (err) { toast(err.message, true); }
}
window.loadAdmin = loadAdmin;

function renderAdminStats(s) {
  const cards = [
    { n: s.pending, l: 'Bekleyen bildirim', warn: s.pending > 0 },
    { n: s.users, l: 'Kullanıcı' },
    { n: s.banned, l: 'Askıya alınan', warn: s.banned > 0 },
    { n: s.posts, l: 'Gönderi' },
    { n: s.hidden, l: 'Gizli içerik', warn: s.hidden > 0 },
    { n: s.videos, l: 'Video' },
    { n: s.games, l: 'Oyun' },
    { n: s.messages, l: 'Mesaj' },
  ];
  $('adminStats').innerHTML = cards
    .map((c) => `<div class="stat ${c.warn ? 'warn' : ''}"><span class="num">${c.n}</span><span class="lbl">${c.l}</span></div>`)
    .join('');
}

const TYPE_LABEL = { post: '📤 Gönderi', comment: '💬 Yorum', message: '📩 Mesaj' };
const RES_LABEL = { keep: 'Onaylandı', delete: 'Silindi', unhide: 'Geri açıldı' };

function renderReports(list) {
  const box = $('reportList');
  if (!list.length) {
    box.innerHTML = `<div class="empty">✅ Bekleyen bildirim yok</div>`;
    return;
  }
  box.innerHTML = list
    .map((r) => {
      const latest = Math.max(...r.reports.map((x) => x.createdAt));
      const reporters = [...new Set(r.reports.map((x) => x.reporter))].join(', ');
      return `
      <div class="report-item ${r.resolved ? 'resolved' : ''}">
        <div class="report-meta">
          <span class="report-tag">${TYPE_LABEL[r.targetType] || r.targetType}</span>
          <span>✍️ ${esc(r.author || '?')}</span>
          <span>🚩 ${r.reports.length} bildirim (${esc(reporters)})</span>
          <span>${timeAgo(latest)}</span>
          ${r.autoHidden && !r.resolved ? '<span class="report-tag auto">otomatik gizlendi</span>' : ''}
          ${r.resolved ? `<span class="report-tag">✔ ${RES_LABEL[r.resolution] || 'çözüldü'}</span>` : ''}
          ${!r.exists ? '<span class="report-tag auto">içerik yok</span>' : ''}
        </div>
        <div class="report-content">${esc(r.content)}</div>
        <div class="report-actions">
          ${!r.resolved && r.exists ? `
            <button class="btn small ok" onclick="modAction('${r.key}','keep')">✅ Onayla</button>
            <button class="btn small danger" onclick="modAction('${r.key}','delete')">🗑 Sil</button>
          ` : ''}
          ${r.resolved && r.hidden && r.exists ? `
            <button class="btn small" onclick="modAction('${r.key}','unhide')">↩ Geri aç</button>
          ` : ''}
          ${!r.exists ? '<span class="tiny muted">İçerik zaten kaldırılmış</span>' : ''}
        </div>
      </div>`;
    })
    .join('');
}

function renderUsers(users) {
  $('userList').innerHTML = users
    .map((u) => {
      const isMe = currentUser && u.username === currentUser.username;
      return `
      <div class="user-row">
        <span class="avatar">${esc(u.username[0].toUpperCase())}</span>
        <div class="info">
          <div class="name">${esc(u.username)}
            ${u.admin ? '<span class="pill admin">moderatör</span>' : ''}
            ${u.banned ? '<span class="pill banned">askıda</span>' : ''}
          </div>
          <div class="sub">${u.posts} gönderi · ${u.reportsAgainst} bildirim · ${new Date(u.createdAt).toLocaleDateString('tr-TR')} tarihinde katıldı</div>
        </div>
        ${!isMe ? `
          <button class="btn small ${u.banned ? 'ok' : 'danger'}" onclick="toggleBan('${esc(u.username)}', ${!u.banned})">
            ${u.banned ? '✅ Geri aç' : '🚫 Askıya al'}
          </button>` : '<span class="tiny muted">sen</span>'}
      </div>`;
    })
    .join('');
}

async function modAction(key, action) {
  const labels = { keep: 'içerik AÇIK kalacak', delete: 'içerik KALICI olarak SİLİNECEK', unhide: 'içerik yeniden GÖRÜNÜR olacak' };
  if (!confirm('Emin misin? ' + labels[action])) return;
  try {
    await api('/api/admin/reports/' + encodeURIComponent(key) + '/resolve', { method: 'POST', json: { action } });
    toast(action === 'delete' ? 'İçerik silindi 🗑' : 'İşlem tamamlandı ✅');
    loadAdmin();
  } catch (err) { toast(err.message, true); }
}
window.modAction = modAction;

async function toggleBan(username, banned) {
  const msg = banned
    ? username + ' kullanıcısını askıya almak istediğine emin misin? Hesabı devre dışı kalır.'
    : username + ' kullanıcısının askısını kaldırmak istiyor musun?';
  if (!confirm(msg)) return;
  try {
    await api('/api/admin/users/' + encodeURIComponent(username) + '/ban', { method: 'POST', json: { banned } });
    toast(banned ? '🚫 ' + username + ' askıya alındı' : '✅ ' + username + ' geri açıldı');
    loadAdmin();
  } catch (err) { toast(err.message, true); }
}
window.toggleBan = toggleBan;

// ------------------------------------------------------------- Oyunlar
async function loadGames() {
  try {
    const data = await api('/api/games');
    $('gameGrid').innerHTML = data.games.length
      ? data.games
          .map(
            (g) => `<div class="game-card" onclick="playGame('${g.id}')">
              <div class="game-thumb">🎮</div>
              <div class="game-info"><h4>${esc(g.title)}</h4>
              <div class="tiny muted">@${esc(g.owner)} · ${timeAgo(g.createdAt)}</div>
              <div class="tiny" style="color:var(--accent);margin-top:6px">⛶ Tam ekranda oyna</div></div>
            </div>`
          )
          .join('')
      : `<div class="card muted">Henüz oyun yok. HTML5 oyununu akıştan yükle! 🕹️</div>`;
  } catch (err) { toast(err.message, true); }
}

function playGame(id) {
  window.open('/play/' + id, '_blank', 'noopener');
}
window.playGame = playGame;

// ------------------------------------------------------------- WebSocket
function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);

  ws.onopen = () => {
    $('onlineDot').textContent = '● çevrimiçi';
    $('onlineDot').classList.add('on');
  };

  ws.onclose = (e) => {
    $('onlineDot').textContent = '● bağlantısız';
    $('onlineDot').classList.remove('on');
    if (e.code !== 4001) setTimeout(connectWs, 3000); // yeniden bağlan
  };

  ws.onmessage = (ev) => {
    const data = JSON.parse(ev.data);

    if (data.type === 'chat') {
      const m = data.message;
      chatCache.global.push(m);
      if (chatCache.global.length > 300) chatCache.global.shift();

      const chatVisible = !document.querySelector('#view-chat').classList.contains('hidden');
      const viewingGlobal = currentChat.type === 'global' && chatVisible;

      if (viewingGlobal && !document.hidden) {
        appendMsg(m);
      } else {
        unread++;
        updateBadge();
        if (m.from !== currentUser.username) {
          notifyIncoming('🌍 Genel Sohbet', m.from + ': ' + m.text, {
            toastMsg: '🌍 ' + m.from + ': ' + m.text.slice(0, 40),
          });
        }
      }
      renderDmList();
    }

    if (data.type === 'dm') {
      const m = data.message;
      chatCache.dm[m.from] = chatCache.dm[m.from] || [];
      chatCache.dm[m.from].push(m);

      const chatVisible = !document.querySelector('#view-chat').classList.contains('hidden');
      const viewingThisDm = currentChat.type === 'dm' && currentChat.name === m.from && chatVisible;

      if (viewingThisDm && !document.hidden) {
        appendMsg(m);
      } else if (m.from !== currentUser.username) {
        dmUnread[m.from] = (dmUnread[m.from] || 0) + 1;
        renderDmList();
        updateBadge();
        notifyIncoming('💬 ' + m.from, m.text, {
          toastMsg: '📩 Yeni mesaj — ' + m.from + ': ' + m.text.slice(0, 40),
        });
      }
      loadDmList(); // son mesajı listede tazele
    }

    if (data.type === 'presence') {
      $('chatOnline').textContent = data.online + ' kişi çevrimiçi';
    }

    if (data.type === 'msg_deleted') {
      removeMsgFromUi(data.id);
    }

    if (data.type === 'error') toast(data.error, true);
  };
}

// ------------------------------------------------------------- Sohbet
function appendMsg(m, mine) {
  const box = $('chatMessages');
  const isMine = m.from === currentUser.username;
  const div = document.createElement('div');
  div.className = 'msg' + (isMine ? ' mine' : '');
  div.dataset.id = m.id;
  div.innerHTML = `<div class="bubble">${esc(m.text)}</div>
    <div class="msg-meta"><span>${esc(m.from)}</span><span>${timeAgo(m.createdAt)}</span>
    ${isMine
      ? `<button class="linkbtn danger" onclick="deleteMsg('${m.id}')" title="Mesajı sil">🗑 sil</button>`
      : `<button class="linkbtn" onclick="report('message','${m.id}')">bildir</button>`}</div>`;
  box.appendChild(div);
  scrollChat();
}

/** Kendi mesajını sil (KVKK hakkı) */
async function deleteMsg(id) {
  if (!confirm('Bu mesajı silmek istediğine emin misin?')) return;
  try {
    await api('/api/messages/' + id, { method: 'DELETE' });
    document.querySelectorAll(`.msg[data-id="${id}"]`).forEach((el) => el.remove());
    toast('Mesaj silindi 🗑');
  } catch (err) { toast(err.message, true); }
}
window.deleteMsg = deleteMsg;

/** Sunucudan gelen silme bildirimini uygula */
function removeMsgFromUi(id) {
  document.querySelectorAll(`.msg[data-id="${id}"]`).forEach((el) => el.remove());
  chatCache.global = chatCache.global.filter((m) => m.id !== id);
  for (const key of Object.keys(chatCache.dm)) {
    chatCache.dm[key] = chatCache.dm[key].filter((m) => m.id !== id);
  }
  if (currentUser) loadDmList(); // konuşma listesindeki son mesajı tazele
}

function scrollChat() {
  const box = $('chatMessages');
  box.scrollTop = box.scrollHeight;
}

function renderChat() {
  const box = $('chatMessages');
  box.innerHTML = '';
  const list = currentChat.type === 'global'
    ? chatCache.global
    : chatCache.dm[currentChat.name] || [];
  list.forEach((m) => appendMsg(m));
  scrollChat();
}

// WhatsApp tarzı konuşma listesi
let dmConvs = [];
let dmUnread = {}; // kullanıcı adı -> okunmamış sayı

async function loadDmList() {
  if (!currentUser) return;
  try {
    const d = await api('/api/dms');
    dmConvs = d.conversations || [];
  } catch (e) { /* sessizce geç */ }

  // Sunucudaki sayı ile yerel sayıyı birleştir (yerel olan büyükse onu kullan)
  for (const c of dmConvs) {
    if (dmUnread[c.username]) c.unread = Math.max(c.unread || 0, dmUnread[c.username]);
  }
  // Henüz mesajlaşmamış ama yerelde açılmış konuşmaları da ekle
  for (const name of Object.keys(dmUnread)) {
    if (!dmConvs.some((c) => c.username === name)) {
      dmConvs.unshift({ username: name, last: null, count: 0, unread: dmUnread[name] });
    }
  }

  renderDmList();
  updateBadge();
  fillUserDatalist();
}
window.loadDmList = loadDmList;

function fillUserDatalist() {
  const dl = $('userList');
  if (!dl) return;
  dl.innerHTML = dmConvs.map((c) => `<option value="${esc(c.username)}">`).join('');
}

function renderDmList() {
  const box = $('dmList');
  if (!box || !currentUser) return;

  const lastGlobal = chatCache.global.length ? chatCache.global[chatCache.global.length - 1] : null;
  const items = [];

  // 🌍 Genel sohbet her zaman ilk sırada
  items.push(`
    <div class="dm-item ${currentChat.type === 'global' ? 'active' : ''}" onclick="openChat('global')">
      <div class="dm-row">
        <span class="dm-avatar">🌍</span>
        <div class="dm-main">
          <div class="dm-top">
            <span class="dm-name">Genel Sohbet</span>
            <span class="dm-time">${lastGlobal ? timeAgo(lastGlobal.createdAt) : ''}</span>
          </div>
          <div class="dm-last">${lastGlobal ? esc(lastGlobal.from + ': ' + lastGlobal.text) : 'Herkesin katıldığı açık alan'}</div>
        </div>
        ${unread > 0 ? `<span class="dm-count">${unread}</span>` : ''}
      </div>
    </div>`);

  for (const c of dmConvs) {
    const un = dmUnread[c.username] || c.unread || 0;
    const last = c.last;
    const preview = !last
      ? 'Sohbeti başlat →'
      : (last.from === currentUser.username ? 'Sen: ' : '') + last.text;
    const active = currentChat.type === 'dm' && currentChat.name === c.username;

    items.push(`
      <div class="dm-item ${active ? 'active' : ''}" onclick="openChat('dm','${esc(c.username)}')">
        <div class="dm-row">
          <span class="dm-avatar">${esc(c.username[0].toUpperCase())}</span>
          <div class="dm-main">
            <div class="dm-top">
              <span class="dm-name">${esc(c.username)}</span>
              <span class="dm-time">${last ? timeAgo(last.createdAt) : ''}</span>
            </div>
            <div class="dm-last">${esc(preview)}</div>
          </div>
          ${un > 0 ? `<span class="dm-count">${un}</span>` : ''}
        </div>
      </div>`);
  }

  box.innerHTML = items.join('');
}
window.renderDmList = renderDmList;

async function openChat(type, name) {
  currentChat = { type, name };
  $('chatTitle').textContent = type === 'global' ? '🌍 Genel Sohbet' : '💬 ' + name;

  if (type === 'dm') {
    delete dmUnread[name]; // okundu
    try {
      const data = await api('/api/dm/' + encodeURIComponent(name));
      chatCache.dm[name] = data.messages;
    } catch (err) { toast(err.message, true); }
  } else {
    unread = 0; // genel sohbeti açınca okundu say
  }
  renderDmList();
  updateBadge();
  renderChat();
  $('chatText').focus();
}
window.openChat = openChat;

$('dmStartBtn').addEventListener('click', () => {
  const name = $('dmTarget').value.trim();
  if (!name) return;
  messageUser(name);
  $('dmTarget').value = '';
});

$('dmTarget').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('dmStartBtn').click();
  }
});

/** Tek tıkla özel mesaja git (WhatsApp gibi) */
async function messageUser(username) {
  if (!currentUser) return;
  if (username === currentUser.username) {
    toast('Kendine mesaj yazamazsın 😄', true);
    return;
  }
  navigate('chat');
  await openChat('dm', username);
}
window.messageUser = messageUser;

function messageCurrentProfile() {
  if (currentProfileUser) messageUser(currentProfileUser);
}
window.messageCurrentProfile = messageCurrentProfile;

// ------------------------------------------------------- KVKK Hakları (m.11)
/** Verilerinin bir kopyasını indir */
async function exportMyData() {
  try {
    const res = await fetch('/api/me/export', { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) throw new Error('İndirme başarısız');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mediascript-verilerim.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast('Verilerin indirildi ⬇');
  } catch (err) { toast(err.message, true); }
}
window.exportMyData = exportMyData;

/** Hesabını ve tüm verilerini kalıcı olarak sil */
async function deleteAccount() {
  const password = prompt(
    'Hesabını ve tüm verilerini kalıcı olarak sileceksin (KVKK m.11/6).\n\n' +
    '• Gönderilerin, yorumların, mesajların silinir\n' +
    '• Yüklediğin videolar ve oyunlar kaldırılır\n' +
    '• Bu işlem GERİ ALINAMAZ\n\n' +
    'Devam etmek için şifreni gir:'
  );
  if (password === null) return;
  if (!password) { toast('Şifre girilmedi', true); return; }
  try {
    await api('/api/me', { method: 'DELETE', json: { password } });
    localStorage.removeItem('ms_token');
    toast('Hesabın ve verilerin silindi 👋');
    setTimeout(() => location.reload(), 1200);
  } catch (err) { toast(err.message, true); }
}
window.deleteAccount = deleteAccount;

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chatText').value.trim();
  if (!text || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify(currentChat.type === 'global' ? { type: 'chat', text } : { type: 'dm', to: currentChat.name, text }));
  $('chatText').value = '';
});

// ------------------------------------------------------------- Profil
let currentProfileUser = null;

async function loadProfilePosts() {
  if (!currentProfileUser) return;
  try {
    const data = await api('/api/users/' + encodeURIComponent(currentProfileUser));
    $('profilePosts').innerHTML = data.posts.length
      ? data.posts.map(postHtml).join('')
      : `<div class="card muted">Bu kullanıcının gönderisi yok.</div>`;
  } catch (err) { toast(err.message, true); }
}
window.loadProfilePosts = loadProfilePosts;

function openProfile(username) {
  navigate('profile');
  currentProfileUser = username;
  api('/api/users/' + encodeURIComponent(username))
    .then((data) => {
      $('profileAvatar').textContent = data.user.username[0].toUpperCase();
      $('profileName').textContent = data.user.username;
      $('profileMeta').textContent = '@' + data.user.username + ' • Üye: ' + new Date(data.user.createdAt).toLocaleDateString('tr-TR');
      $('profileBio').value = data.user.bio || '';
      const isOwn = data.user.username === currentUser.username;
      $('profileBio').disabled = !isOwn;
      $('saveBioBtn').style.display = isOwn ? '' : 'none';
      $('msgBtn').style.display = isOwn ? 'none' : '';
      $('kvkkActions').style.display = isOwn ? '' : 'none';
      $('profilePosts').innerHTML = data.posts.length
        ? data.posts.map(postHtml).join('')
        : `<div class="card muted">Bu kullanıcının gönderisi yok.</div>`;
    })
    .catch((err) => toast(err.message, true));
}
window.openProfile = openProfile;

$('saveBioBtn').addEventListener('click', async () => {
  try {
    const data = await api('/api/me', { method: 'PUT', json: { bio: $('profileBio').value } });
    currentUser = data.user;
    toast('Profil güncellendi ✅');
  } catch (err) { toast(err.message, true); }
});

// ------------------------------------------------------------- Başlangıç
(async function init() {
  if (!token) return showAuth();
  try {
    const data = await api('/api/me');
    currentUser = data.user;
    enterApp();
    const chatData = await api('/api/chat').catch(() => ({ messages: [] }));
    chatCache.global = chatData.messages;
    renderChat();
  } catch {
    localStorage.removeItem('ms_token');
    token = null;
    showAuth();
  }
})();
