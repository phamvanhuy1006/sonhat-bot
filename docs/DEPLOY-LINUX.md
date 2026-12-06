# Bot Sơ Nhất trên server Linux (AWS EC2, Singapore)

**Đang chạy trên máy này (kiểm tra 06/12/2026).**

| | |
|---|---|
| Máy | AWS EC2 `t3.micro`, region `ap-southeast-1` (Singapore), zone `ap-southeast-1a`, on-demand |
| Instance | `i-0553fc8d7701e6c84` · AMI `ami-0e14a774e3e391488` |
| Hệ điều hành | Ubuntu 24.04.5 LTS, 2 vCPU, 909 MB RAM + 1 GB swap, 38 GB SSD |
| IP tĩnh | `54.179.109.120` |
| Vào server | `ssh -i certs/sonhat.pem ubuntu@54.179.109.120` (khoá nằm ở `certs/sonhat.pem` trong repo, đã gitignore) |
| Code | `/opt/sonhat`, branch `main`, chạy bằng user `sonhat` |
| Service | `sonhat.service` (systemd, `Restart=always`, `TZ=Asia/Ho_Chi_Minh`) |
| Node | v24.23.0 |
| Database | Aiven PostgreSQL 18.7 — `sonhat-db-huyredevil-8c87.f.aivencloud.com:26132`, ~9 MB |
| Log | `journalctl -u sonhat` và `/var/log/sonhat/` (giữ 14 ngày) |

Đặt ở Singapore vì database Aiven và Discord gateway đều gần đây. Đo 06/12 từ chính server (bắt tay TCP, 5 lần):

| Tới đâu | Độ trễ |
|---|---|
| Aiven PostgreSQL (cổng 26132) | ~5–7 ms |
| Discord (`discord.com:443`) | ~5–7 ms |

Nhập danh sách 150 thành viên chạy khoảng 300 query nối tiếp: ~4,5 giây trên server.

> **Repo GitHub `phamvanhuy1006/sonhat-bot` là PUBLIC.** Không bao giờ commit `.env`, `certs/`, `docs/demo/` hay bất kỳ key nào. `.gitignore` đã chặn sẵn, đừng dùng `git add -f`.
>
> **Chỉ được chạy MỘT bot cùng lúc.** Một token Discord = một process. Đừng bật lại bot trên máy Windows hay laptop cũ.

---

## Việc còn phải làm

### Kiểm tra trên Discord (bạn làm)

- Bảng điều khiển hiện số liệu, bấm 📌 vẽ lại được.
- Bấm thử: 👥 Chưa đăng ký, 🎮 Thành viên game, 📊 Báo cáo (báo cáo nặng nhất).
- Đăng ký bang chiến bằng một tài khoản thường, xem thẻ cập nhật.
- Cổng vào: nhập tên game + 🆔 ID game thử bằng một nick phụ.

---

## Vận hành hằng ngày

| Việc | Lệnh (trên server) |
|---|---|
| Trạng thái | `systemctl status sonhat` |
| Xem log đang chạy | `journalctl -u sonhat -f` |
| Log 1 giờ qua | `journalctl -u sonhat --since "1 hour ago"` |
| Log file của bot | `sudo ls /var/log/sonhat/` |
| Sức khoẻ | `curl -s localhost:3000/health` → `{"ok":true,"db":true,"bot":true}` |
| RAM | `free -h` và `systemctl show sonhat -p MemoryCurrent` |
| Khởi động lại | `sudo systemctl restart sonhat` |
| Tắt | `sudo systemctl stop sonhat` |

### Cập nhật code

```bash
cd /opt/sonhat
sudo -u sonhat git pull --ff-only
sudo -u sonhat npm ci --omit=dev
sudo systemctl restart sonhat
journalctl -u sonhat -f
```

### Quay về bản cũ

```bash
cd /opt/sonhat
sudo -u sonhat git log --oneline -10
sudo -u sonhat git checkout <commit>
sudo -u sonhat npm ci --omit=dev
sudo systemctl restart sonhat
```

### Cài lại từ đầu (khi dựng server mới)

`packaging/linux/server-setup.sh` làm hết phần máy chủ (Node 24, swap, user `sonhat`, clone, logrotate, systemd) và không chứa bí mật nào:

```bash
curl -fsSL https://raw.githubusercontent.com/phamvanhuy1006/sonhat-bot/main/packaging/linux/server-setup.sh -o /tmp/server-setup.sh
bash /tmp/server-setup.sh main
```

Rồi chép tay đúng hai file bí mật (`config/mailbox-public.pem` đã nằm trong git, không cần chép):

```powershell
# PowerShell, máy Windows, chạy trong thư mục repo
$KEY = "certs\sonhat.pem"
scp -i $KEY .env ubuntu@54.179.109.120:/tmp/env.new
scp -i $KEY certs\aiven-ca.pem ubuntu@54.179.109.120:/tmp/ca.new
```

```bash
# trên server
sudo install -o sonhat -g sonhat -m 600 /tmp/env.new /opt/sonhat/.env
sudo install -d -o sonhat -g sonhat -m 750 /opt/sonhat/certs
sudo install -o sonhat -g sonhat -m 600 /tmp/ca.new /opt/sonhat/certs/aiven-ca.pem
rm -f /tmp/env.new /tmp/ca.new
sudo systemctl start sonhat
```

`PG_CA=certs/aiven-ca.pem` trong `.env` là đường dẫn tương đối, đúng được là nhờ `WorkingDirectory=/opt/sonhat` — đừng đổi thành đường dẫn tuyệt đối.

---

## Sự cố thường gặp

**Service bật rồi tắt liên tục** (`Restart=always` nên nó thử lại mỗi 5 giây):

```bash
journalctl -u sonhat -n 50 --no-pager
```

- `DISCORD_TOKEN` sai hoặc thiếu → kiểm tra `.env`.
- Không nối được database → xem IP filter của Aiven (thêm `54.179.109.120/32` nếu đang bật), và `PG_CA` có trỏ đúng file không.
- `Cannot find module` → thiếu bước `npm ci --omit=dev`.

**Bot trả lời trùng, hai lần một câu**: còn một bot nữa đang chạy ở máy khác (máy Windows, hoặc cái laptop deploy hồi 11/10). Tắt nó.

**Hết RAM / OOM killer**: `journalctl -k | grep -i oom`. Bot ăn khoảng 120 MB lúc rảnh; nếu đụng trần thì tăng swap lên 2 GB hoặc đổi plan 2 GB RAM.

**Cảnh báo `sslmode 'require' treated as alias for 'verify-full'`** trong log: vô hại, pg đang xác thực chặt hơn mức `.env` yêu cầu. Muốn hết cảnh báo thì đổi `sslmode=require` thành `sslmode=verify-full` trong `PG_URL`.

**Mất SSH sau khi stop/start instance**: IP công khai hiện tại là `54.179.109.120` (đọc từ metadata của chính máy). Nếu instance bị stop rồi start và IP đổi, kiểm tra lại IP mới (AWS Console → Instances), và nhớ thêm IP mới vào IP filter của Aiven.

---

## Những gì KHÔNG cần nữa

- **Không cần key Google.** Google Sheet và Google Doc đã gỡ khỏi code ngày 28/11/2026 (commit `db01d91`). Báo cáo bây giờ là file HTML bot gửi thẳng vào Discord.
- Không cần mở port nào trên firewall/security group của EC2 ngoài SSH (22): `/health` chỉ bind `127.0.0.1`.
- Không cần nginx, Docker hay reverse proxy: bot là một process Node duy nhất, không nhận request từ ngoài.
