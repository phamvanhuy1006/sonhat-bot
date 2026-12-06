# Chạy bot Sơ Nhất trên máy local (Windows)

Dành cho lúc muốn thử bot trên máy mình trước khi dựng server. Không cần cài PostgreSQL:
đặt `SONHAT_LOCAL_DB` trong `.env` là bot chạy trên **PGlite** — PostgreSQL chạy ngay trong Node,
lưu ra một thư mục trên đĩa nên dữ liệu vẫn còn sau khi tắt bot.

> Không dựng server nào khác cùng lúc. Một token Discord = một process.
> Bot thật đang chạy trên server AWS (xem `docs/DEPLOY-LINUX.md`): tắt nó (hoặc kick bot khỏi Discord server) trước khi chạy bản local.

---

## 1. Cài đặt

Node 24 trở lên (`node -v`):

```powershell
npm install
copy .env.example .env
```

## 2. Tạo Discord app

1. <https://discord.com/developers/applications> → **New Application**.
2. Tab **Bot** → **Reset Token** → copy token.
3. Tab **Bot** → bật **SERVER MEMBERS INTENT** (bắt buộc) và **MESSAGE CONTENT INTENT** (cho 🎉 Sự kiện tự mở từ bài đăng).
4. Tab **General Information** → copy **Application ID** (= `CLIENT_ID`).
5. Tab **OAuth2 → URL Generator**: scopes `bot` + `applications.commands`; permissions:
   View Channels, Send Messages, Embed Links, Attach Files, Read Message History,
   **Manage Roles** (Cổng vào), **Connect** (Treo voice). Mở URL, chọn server, Authorize.

## 3. Sửa `.env`

```ini
PORT=3000
SONHAT_LOCAL_DB=data/localdb
DISCORD_TOKEN=<token vừa copy>
CLIENT_ID=<application id>
DEV_GUILD_ID=<id server của bạn>
```

- `SONHAT_LOCAL_DB`: thư mục chứa database local, tự tạo. Đổi thư mục khác = database khác.
- `DEV_GUILD_ID` nên đặt khi test: slash command đăng ở server đó và **cập nhật ngay**.
  Để trống thì đăng global, có thể chờ tới 1 giờ.
- `PG_URL` / `PG_CA` để trống khi đã đặt `SONHAT_LOCAL_DB`.

## 4. Đăng ký lệnh và chạy

```powershell
npm run deploy     # đăng ký /setup (chạy lại mỗi khi set DEV_GUILD_ID mới)
npm start          # hoặc npm run dev để tự chạy lại khi sửa code
```

Lần đầu vào thư mục DB trống, bot tự tạo bảng. Kiểm tra:

```powershell
node app.js --selftest       # config + canvas/fonts + DB, không đăng nhập Discord
curl http://127.0.0.1:3000/health
```

## 5. Kích hoạt trong Discord

Gõ **`/setup`** trong server: chọn kênh thông báo, kênh admin, role quản lý, role thành viên,
bật các tính năng cần dùng, bấm **📌 Đăng tất cả**.

## 6. Dữ liệu

- Database local nằm ở `SONHAT_LOCAL_DB` (mặc định `data/localdb`), đã có trong `.gitignore`.
- Xong việc muốn làm lại từ đầu: tắt bot rồi xoá thư mục đó.
- Khi chuyển lên server thật, bỏ `SONHAT_LOCAL_DB` và điền `PG_URL` / `PG_CA` như `docs/DEPLOY-ORACLE.md`.

## Khác biệt so với PostgreSQL thật

PGlite chạy cùng dialect PostgreSQL và cùng file `db/schema.sql`, nên hành vi giống nhau.
Chỉ dùng một process, không có connection pool — quá đủ cho một bang hội. Đừng dùng cách này cho server thật.
