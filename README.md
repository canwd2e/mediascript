# 🎬 Mediascript

Video, oyun paylaşımı ve gerçek zamanlı sohbet platformu (MVP).

## Özellikler

- **🎥 Video paylaşımı** — mp4 / webm /ogg, maks. 200MB, doğrulanmış MIME türü
- **🎮 Oyun paylaşımı** — HTML5 oyunlarını yükle, `sandbox` iframe içinde güvenle oyna
- **💬 Gerçek zamanlı sohbet** — WebSocket ile genel sohbet + özel mesaj (DM)
- **❤️ Sosyal akış** — beğeni, yorum, profil, gönderi akışı
- **🛡️ Moderasyon** — otomatik içerik filtresi, bildirim (report) sistemi (3 bildirim → içerik gizlenir)
- **⚡ Hız sınırı** — kullanıcı bazlı rate limiting (spam koruması)
- **🌐 WiFi/LAN erişimi** — sunucu `0.0.0.0` üzerinde dinler, aynı ağdaki cihazlardan erişilebilir

## Kurulum

```bash
cd mediascript
npm install
npm start
```

Ardından tarayıcıda **http://localhost:3000** adresini açın.

### WiFi üzerinden erişim

Aynı ağdaki diğer cihazlardan:

```
http://<bilgisayarın-yerel-IP>:3000
```

Yerel IP'yi öğrenmek için: `ipconfig` → "IPv4 Adresi"

## Teknoloji

| Katman    | Teknoloji              |
| --------- | ---------------------- |
| Sunucu    | Node.js + Express 5    |
| Gerçek zamanlı | WebSocket (`ws`)  |
| Kimlik    | bcryptjs + token       |
| Depolama  | JSON dosya (`data/db.json`) |
| Yükleme   | multer                 |

## Yasal Sınırlar

- 13 yaş altı hesap kabul edilmez, içerik kuralları kayıtta kabul edilir (`/api/rules`)
- Yasadışı içerik, telif ihlali, hakaret ve kişisel veri paylaşımı engellenir
- 3 farklı kullanıcı tarafından bildirilen içerik otomatik gizlenir
- Oyunlar `sandbox` + CSP kısıtlarıyla çalışır, sunucu dosya sistemine erişemez
- Yüklenen dosya türleri sunucuda doğrulanır, path traversal koruması vardır

## API Özeti

```
POST /api/register | /api/login | /api/logout
GET  /api/me            PUT /api/me
GET  /api/posts         POST /api/posts        (multipart: video veya game)
POST /api/posts/:id/like
POST /api/posts/:id/comments
POST /api/posts/:id/report | /api/comments/:id/report | /api/messages/:id/report
GET  /api/games
GET  /api/users/:username
GET  /api/dm/:username
GET  /api/chat | /api/rules
WS   /ws?token=<token>   {type:"chat"|"dm", text, to?}
```
