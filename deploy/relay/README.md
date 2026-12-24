# 自建公网中继

在使用 systemd 的 Ubuntu 或 Debian 云服务器上，先放行证书校验端口 TCP 80 和 HTTPS/WSS 端口 TCP 18444（可改）。

## 从公开 GitHub 仓库安装

将打包生成的 `install.sh` 放到公开 fork 的根目录并推送。在 GitHub 打开该文件，点击 **Raw** 并复制链接。在服务器终端运行这一行，即可安装中继、申请证书、启动中继并启用自动续期。

```bash
curl -fsSL 'https://raw.githubusercontent.com/你的用户名/dsh-pocket/main/install.sh' | sudo bash
```

同一台服务器重跑时会沿用已配置的公网地址、端口和接入密钥，复用有效证书，并在新配置校验后重启中继。换服务器时在新机器上运行同一行，脚本会检测新 IPv4 并申请独立证书、生成新配对链接。需要手动指定地址时，把命令末尾的 `sudo bash` 改成 `sudo bash -s -- --ip 你的公网IPv4`，也可传入 `--port 18445`。

首次安装且未指定 `--ip` 时，脚本依次查询 `api.ipify.org`、`ifconfig.me/ip` 和 `checkip.amazonaws.com`，使用第一个有效 IPv4。全部失败或出站地址与公网入口不同时，请用云控制台里的公网 IPv4 或弹性公网 IP 显式传入。

安装会以 root 权限注册并启动服务。使用分支名可沿用同一条命令获取更新；需要固定为已经审核的版本时，用完整的 40 位提交 SHA 替换 `main`。两种链接都指向已打包的根目录 `install.sh`。

需要生成或更新单文件安装包时，从仓库根目录运行以下命令。

```bash
bash deploy/relay/build-installer.sh > install.sh
```

也可以从源码目录安装。使用 `--from-github` 时，应提供指向 `deploy/relay/install.sh` 且包含完整 40 位提交 SHA 的 Raw 链接，脚本会另行下载同目录的中继程序。

## 从本地文件安装

如果服务器无法访问 GitHub Raw，将本目录复制或解压到服务器后执行：

```bash
sudo bash install.sh --ip 新服务器公网IP
# 可选：--port 23456 --email 你的邮箱
```

脚本完成后自动安装、启动并在终端打印：

`https://新IP:端口/#key=接入密钥`

在电脑的「设置 → 手机访问 → 地址模式 → 自建服务器访问」粘贴完整配对链接，保存后开启公网访问。手机扫描 Pocket 二维码，输入 Pocket 公网 PIN。配对链接含电脑端接入密钥，只在设置页使用。

## 文件

- `install.sh`：下载、安装、原地更新、显示配对链接和 Certbot 续期部署共用入口。
- `build-installer.sh`：把安装入口和中继程序打包成可以直接通过 Raw 链接运行的单文件。
- `dsh_pocket_relay.py`：aiohttp HTTPS/WSS 中继，也可以单独提供 HTTP-01 校验。

## 新服务器的前提

- Ubuntu 或 Debian、systemd、root 权限，以及可达的系统软件源和官方 PyPI。建议用 `--ip` 指定公网 IPv4。
- 首次安装时，80 和公网入口端口（默认 18444）需空闲。原地更新可以沿用现有中继正在监听的端口。
- 云安全组和防火墙放行 TCP **80**（ACME HTTP-01 首次签发和续期）及所选 HTTPS 端口。首次签发和日常运行时，80 都只提供 HTTP-01 校验文件，其他路径返回 `404`。
- TLS 使用 Let's Encrypt 的 IP 地址证书（shortlived 160 小时）。`dsh-pocket-certbot.timer` 每天两次检查续期。检查成功后，同一个 `install.sh` 会同步最新证书，证书有变化时才重启中继。
- 安装结束后服务已 `enable`，服务器重启后自动启动；电脑的 Pocket 客户端仍只在 DSH 运行时连接。
- 迁移后保存新配对链接，关闭并重新开启 Pocket 公网访问。换用新二维码后，可停用旧服务器的 `dsh-pocket-relay.service` 和 `dsh-pocket-certbot.timer`。
- 需要再查看配对链接时，运行 `sudo /opt/dsh-pocket-relay/install.sh --pairing`。
- 若已有可信 HTTPS 证书，可单独运行 `dsh_pocket_relay.py` 并传入证书、私钥和接入密钥文件。HTTP 监听默认关闭。运行 `python3 dsh_pocket_relay.py --help` 查看参数。
- 建议设置固定的强公网 PIN，并仅使用自己管理的中继。HTTPS 在中继服务器终止，中继可以看到通过它转发的 DSH 流量。
- 电脑端诊断日志可用 `DSH_POCKET_RELAY_LOG=1` 开启，写入 `$DSH_HOME/dsh-pocket/logs`。
