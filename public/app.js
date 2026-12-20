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
  loadFeed();
  loadGames();
  connectWs();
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
    $('authSubmit').textContent = tab.dataset.auth === 'login' ? 'Giriş Yap' : 'Kayıt Ol';
    $('authError').classList.add('hidden');
  });
});

$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = document.querySelector('.tab.active').dataset.auth;
  try {
    const data = await api('/api/' + mode, {
      method: 'POST',
      json: { username: $('authUser').value.trim(), password: $('authPass').value },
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
  if (view === 'chat') { unread = 0; updateBadge(); scrollChat(); }
}
document.querySelectorAll('.navbtn').forEach((b) =>
  b.addEventListener('click', () => {
    if (b.dataset.view === 'profile' && currentUser) openProfile(currentUser.username);
    else navigate(b.dataset.view);
  })
);

function updateBadge() {
  const badge = $('chatBadge');
  badge.textContent = unread;
  badge.classList.toggle('hidden', unread === 0 || currentChat.type !== 'global' && document.querySelector('#view-chat').classList.contains('hidden'));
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
  if (!confirm('Bu içeriği topluluk moderasyonuna bildirmek istiyor musunuz?')) return;
  try {
    await api(`/api/${type}s/${id}/report`, { method: 'POST', json: { reason: 'kullanıcı bildirimi' } });
    toast('Bildirimin alındı, 24 saat içinde incelenecek.');
  } catch (err) { toast(err.message, true); }
}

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
        unread++;
        updateBadge();
        notifyIncoming('💬 ' + m.from, m.text, {
          toastMsg: '📩 Yeni mesaj — ' + m.from + ': ' + m.text.slice(0, 40),
        });
      }
    }

    if (data.type === 'presence') {
      $('chatOnline').textContent = data.online + ' kişi çevrimiçi';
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
  div.innerHTML = `<div class="bubble">${esc(m.text)}</div>
    <div class="msg-meta"><span>${esc(m.from)}</span><span>${timeAgo(m.createdAt)}</span>
    ${!isMine ? `<button class="linkbtn" onclick="report('message','${m.id}')">bildir</button>` : ''}</div>`;
  box.appendChild(div);
  scrollChat();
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

async function openChat(type, name) {
  currentChat = { type, name };
  $('chatTitle').textContent = type === 'global' ? '🌍 Genel Sohbet' : '💬 ' + name;
  document.querySelectorAll('.dm-item').forEach((el) => el.classList.toggle('active', el.dataset.name === name));

  if (type === 'dm') {
    try {
      const data = await api('/api/dm/' + encodeURIComponent(name));
      chatCache.dm[name] = data.messages;
    } catch (err) { toast(err.message, true); }
  }
  renderChat();
  $('chatText').focus();
}
window.openChat = openChat;

$('dmStartBtn').addEventListener('click', () => {
  const name = $('dmTarget').value.trim();
  if (!name) return;
  addDmToList(name);
  openChat('dm', name);
});

function addDmToList(name) {
  if (document.querySelector(`.dm-item[data-name="${name}"]`)) return;
  const div = document.createElement('div');
  div.className = 'dm-item';
  div.dataset.name = name;
  div.textContent = '@' + name;
  div.onclick = () => openChat('dm', name);
  $('dmList').appendChild(div);
}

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
      $('profileBio').disabled = data.user.username !== currentUser.username;
      $('saveBioBtn').style.display = data.user.username === currentUser.username ? '' : 'none';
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
