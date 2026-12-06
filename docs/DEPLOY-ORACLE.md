# Deploy bot Sơ Nhất lên Oracle Cloud Always Free

Bản ghi chú để dựng bot trên gói **Always Free** của Oracle Cloud (không mất tiền sau khi hết credit như Lightsail).
Khác với `docs/DEPLOY-LINUX.md` (server Lightsail cũ, không còn quản lý được): ở đây là máy mới, token mới, database mới.

> Chỉ được chạy **MỘT** bot cho mỗi token. Trước khi bật bản mới, kick bot cũ khỏi server Discord
> (Server Settings → Integrations → bot cũ → Remove). Không cần tắt server cũ: bot không còn guild nào thì vô hại.

---

## 1. Tạo ứng dụng Discord mới

1. <https://discord.com/developers/applications> → **New Application**.
2. Tab **Bot** → **Reset Token** → copy token (giữ kín).
3. Tab **Bot** → **Privileged Gateway Intents**: bật **SERVER MEMBERS INTENT** (bắt buộc, thiếu là chết mã 4014)
   và **MESSAGE CONTENT INTENT** (cho 🎉 Sự kiện tự mở từ bài đăng; không bật vẫn chạy, chỉ tắt phần đó).
4. Tab **General Information** → copy **Application ID** = `CLIENT_ID`.
5. Tab **OAuth2 → URL Generator**: scopes `bot` + `applications.commands`; permissions:
   View Channels, Send Messages, Embed Links, Attach Files, Read Message History,
   **Manage Roles** (nếu dùng 🚪 Cổng vào), **Connect** (nếu dùng 🎧 Treo voice). Mở URL, chọn server, Authorize.
6. Server Settings → Roles: kéo role của bot **cao hơn** các role nó cần cấp.

## 2. PostgreSQL

Aiven free (1 GB, 20 connection là đủ) hoặc Neon free:

- Tạo service, tải **CA certificate** (`aiven-ca.pem` / `neon-ca.pem`).
- Copy **Service URI**: `postgres://user:pass@host:port/defaultdb?sslmode=require`.

`config/pg.js` **bắt buộc** có `PG_CA` (đường dẫn tới file CA) hoặc `PG_CA_PEM` (nội dung chứng chỉ),
vì nó luôn xác thực TLS. Đây là lý do không dựng PostgreSQL local không có TLS.

## 3. Tạo instance

Lúc **signup**, chọn home region gần Ấn Độ nếu có (India West / Singapore) — home region không đổi được sau này.

Console → **Compute → Instances → Create instance**:

| Mục | Chọn |
|---|---|
| Name | `sonhat-bot` |
| Image | **Canonical Ubuntu 24.04** (22.04 cũng chạy được) |
| Shape | **Ampere → VM.Standard.A1.Flex**, **2 OCPU / 12 GB** (Always Free cho tới 4 OCPU / 24 GB) |
| Networking | VCN mặc định, **Assign a public IPv4 address = Yes** |
| SSH keys | **Generate a key pair** → Save private key + public key |

Nếu A1 báo hết capacity: thử availability domain khác, hoặc dùng **VM.Standard.E2.1.Micro** (x86, 1 GB RAM).
Dùng **Reserved public IP** để IP không đổi khi restart.

## 4. Dựng server

```bash
chmod 600 sonhat.key
ssh -i sonhat.key ubuntu@<public-ip>

curl -fsSL https://raw.githubusercontent.com/phamvanhuy1006/sonhat-bot/main/packaging/linux/server-setup.sh -o /tmp/server-setup.sh
bash /tmp/server-setup.sh main
```

Script cài Node 24, tạo swap 1 GB, user `sonhat`, clone `main` vào `/opt/sonhat`, logrotate và
`sonhat.service` (systemd, `Restart=always`, `TZ=Asia/Ho_Chi_Minh`). Không chứa bí mật.

Chỉ cần mở SSH 22. Không mở 3000: `/health` chỉ bind `127.0.0.1`.

## 5. Chép bí mật

Từ máy Windows (trong repo):

```powershell
copy .env.example .env
notepad .env
scp -i sonhat.key .env ubuntu@<public-ip>:/tmp/env.new
scp -i sonhat.key aiven-ca.pem ubuntu@<public-ip>:/tmp/ca.new
```

Trên server:

```bash
sudo install -o sonhat -g sonhat -m 600 /tmp/env.new /opt/sonhat/.env
sudo install -d -o sonhat -g sonhat -m 750 /opt/sonhat/certs
sudo install -o sonhat -g sonhat -m 600 /tmp/ca.new /opt/sonhat/certs/aiven-ca.pem
rm -f /tmp/env.new /tmp/ca.new
```

`PG_CA=certs/aiven-ca.pem` là đường dẫn **tương đối**, đúng được nhờ `WorkingDirectory=/opt/sonhat`.

## 6. Chạy và kiểm tra

```bash
sudo -u sonhat bash -c 'cd /opt/sonhat && node app.js --selftest'   # config + canvas/fonts + DB, không đăng nhập Discord
sudo systemctl restart sonhat
journalctl -u sonhat -f
curl -s localhost:3000/health     # {"ok":true,"db":true,"bot":true}
```

Database trống thì bot tự tạo bảng theo `db/schema.sql`. Sau đó trong Discord gõ `/setup`, chọn kênh / role,
bấm **📌 Đăng tất cả**.

`DEV_GUILD_ID` có giá trị thì slash command đăng ở server đó và cập nhật ngay; để trống thì global (chờ tới 1 giờ).
Đăng ký lại bằng: `sudo -u sonhat bash -c 'cd /opt/sonhat && npm run deploy'`.

## 7. Vận hành

| Việc | Lệnh (trên server) |
|---|---|
| Trạng thái | `systemctl status sonhat` |
| Log đang chạy | `journalctl -u sonhat -f` |
| Log file của bot | `sudo ls /var/log/sonhat/` |
| Sức khoẻ | `curl -s localhost:3000/health` |
| Khởi động lại | `sudo systemctl restart sonhat` |
| Cập nhật code | `cd /opt/sonhat && sudo -u sonhat git pull --ff-only && sudo -u sonhat npm ci --omit=dev && sudo systemctl restart sonhat` |

## Sự cố thường gặp

- **Service bật rồi tắt liên tục**: `journalctl -u sonhat -n 50 --no-pager`. Thường là token sai, `PG_CA` sai đường dẫn,
  hoặc thiếu `npm ci --omit=dev`.
- **`@napi-rs/canvas` lỗi khi `npm ci` trên ARM**: cài `@napi-rs/canvas-linux-arm64-gnu`, hoặc đổi sang shape x86 `E2.1.Micro`.
- **Hết RAM / OOM**: gói Micro 1 GB dễ OOM khi vẽ ảnh 📊 Báo cáo. Dùng A1.Flex, hoặc tăng swap 2 GB.
- **Aiven/Neon từ chối kết nối**: kiểm tra IP filter (thêm `<public-ip>/32`) và `PG_CA` trỏ đúng file.
