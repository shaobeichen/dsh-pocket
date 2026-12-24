<p align="center">
  <img src="docs/banner.jpg" alt="DSH Pocket" width="100%">
</p>

<h1 align="center">DSH Pocket</h1>

<p align="center"><a href="README.en.md">English</a> | <a href="README.md">中文</a> | <a href="README.ja.md">日本語</a></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-pocket"><img alt="npm" src="https://img.shields.io/npm/v/dsh-pocket?color=4d6bfe&label=npm"></a>
  <a href="https://www.npmjs.com/package/dsh-pocket"><img alt="downloads" src="https://img.shields.io/npm/dm/dsh-pocket?color=4d6bfe"></a>
  <a href="https://github.com/shaobeichen/dsh-pocket/actions"><img alt="CI" src="https://github.com/shaobeichen/dsh-pocket/actions/workflows/release.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-GPL--2.0-red.svg"></a>
  <a href="https://github.com/shaobeichen/dsh-pocket/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/shaobeichen/dsh-pocket"></a>
  <a href="https://awesome-dsh-plugin.com/zh/"><img alt="Awesome DSH Plugin" src="https://awesome-dsh-plugin.com/badge.svg"></a>
</p>

> **DeepSeek Harness をポケットに**：パッケージひとつ、設定画面ひとつ。QR コードをスキャンするだけで、スマホに PC とまったく同じ画面がリアルタイムで映ります。外出先でも使えます。

<p align="center">
  ⭐ スターを付けてもらえると作者は一日中うれしいです &nbsp;·&nbsp; <a href="https://github.com/shaobeichen/dsh-pocket">スターを付ける</a>
</p>

## これは何

**PC の前にいなくても、PC 上の DeepSeek Harness を使いたい。**

- 帰り道、エージェントが PC でタスクを実行中。スマホを取り出して、進捗と結果を確認したい
- 外出先で、PC のエージェントに資料を調べさせたりコードを書かせたい。リモートデスクトップも SSH もない
- PC は寝室やオフィス、自分は外にいる。スマホから **DeepSeek Harness を操作**したい——タスク投入、出力確認、承認クリック

DSH Pocket はまさにそれのためのツールです：**インストールして QR をスキャンするだけで、スマホに PC の DeepSeek Harness 画面がリアルタイムで映り、操作もできます**。外出先でも使えます。

実際の見え方——スマホの画面は PC とまったく同じで、リアルタイムに同期します：

<p align="center">
  <img src="docs/interface.jpg" alt="スマホ上の DSH 画面" width="100%">
</p>

## ❤️ スポンサー

> [あなたのブランドをここに掲載しませんか？](mailto:shaobeichen@outlook.com) · WeChat：**shaobeichen01**

<details open>
<summary>クリックで折りたたむ</summary>

dsh-pocket の継続的な開発を支援してくださっているスポンサーの皆様に感謝します：

<!-- スポンサーを追加するには：下のサンプル行をコピーし、[LOGO] を <img src="docs/sponsors/your-brand.png" alt="ブランド名" width="96" height="96"> に置き換え、紹介文とリンクを記入してください -->

| スポンサー | 紹介 |
| --- | --- |
| `[LOGO]` | **ブランド名**<br>一言紹介（何をしているか、誰向けか）。**[詳細を見る →](https://example.com)** |

</details>

## ✨ 機能

| 機能 | 説明 |
|---|---|
| 📶 LAN QR アクセス | インストールするだけですぐ使えます：設定 → スマホアクセス を開くと LAN QR が表示され、同じ Wi-Fi でスキャンするだけ（LAN IP を自動検出、**WSL 環境では Windows 物理 NIC の IP を自動取得**） |
| 🚪 LAN スイッチ | 設定ページで **LAN アクセスをワンクリックでオン/オフ**（切り替え時に確認ダイアログ）：オフにすると LAN QR とリンクは即座に無効になり、公開アクセスのみ利用可能 |
| 🌐 公開アクセス QR（外出先から） | 「公開アクセスアクセスを有効化」→ cloudflared トンネル → 公開アクセス QR が表示され、4G／どのネットワークからでもアクセス可能 |
| 🏷️ 固定公開アクセスドメイン | 任意の「**名前付きトンネル**」モード：Cloudflare Tunnel Token と自分のドメインを入力すると、公開アクセスアドレスが**再起動しても変わらず固定**されます（下記参照） |
| 🔐 アクセスパスワード | 公開アクセスリンクは **8 桁のパスワード**が必要（デフォルトは公開アクセス開設ごとに自動で新しいものに交換、**固定パスワードにカスタマイズ可**）；LAN は別の **8 桁パスワード**（デフォルト有効、設定ページで**ワンクリックでオフ**にすると LAN スキャンは直接接続） |
| 🔑 カスタムパスワード | 公開アクセス・LAN ともに設定ページで**自分専用の固定 8〜64 文字のパスワード（半角英数字・記号（空白なし））に設定可能**（カスタム後は公開アクセスも自動交換されません） |
| 🧘 セッション維持 | スマホで一度パスワードを入れると**長期間再入力不要**（ログイン状態は PC の dsh web プロセスに紐づき、起動中は再入力不要。**dsh web の再起動／更新後は再入力が必要**） |
| ⚡ リアルタイム同期 | ストリーミング出力は WebSocket をそのまま透過——**PC で出力されているものがスマホでもリアルタイムにスクロール**、双方向操作可。WS ハートビート維持を内蔵（ルーターの NAT／省電力による黙っての切断を自動再接続で防ぐ） |
| 📱 モバイル適応レイアウト | 狭い画面では自動的にドロワーレイアウトに（dsh-web-mobile 移植、MIT）：サイドバー、会話全幅、セーフエリア対応、タッチ最適化 |
| 📁 ファイルブラウザ | モバイルの「ファイルブラウザ」入口にはホスト側の explorer パネル（dsh-web-ui コンポーネント）が必要。公式 DSH に内蔵されていない場合は入口が自動的に非表示になり、「タップしても何も起きない」状態になりません |
| 🗜️ 転送圧縮 | 大きな JSON レスポンスを gzip/brotli で自動圧縮（長い会話 17MB → 約 1MB、brotli 品質 6：高速で省通信量）、スマホの読み込みが速く、通信量も節約 |
| 🔁 トンネル自動復元 | DSH 再起動後、前に開いていた公開アクセストンネルが自動的に再起動（手動で再度開く必要なし） |
| 🧩 依存ゼロインストール | npm パッケージひとつ、設定画面ひとつ。コアとアダプターの分離不要、アカウントもサーバーも不要 |

## 🚀 使い方

**入口**：インストール後に `dsh web` を再起動し、**設定**を開くと、左サイドバーに **「スマホアクセス」** が表示されます（「一般設定」「モデル」と同じ階層）：

<p align="center">
  <img src="docs/entry.jpg" alt="スマホアクセス入口" width="70%">
</p>

**前提**：[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) が PC にインストール済みであること。ターミナルで `dsh: command not found` と出る場合は先にインストール：

```sh
npm install -g @deepseek-ai/dsh     # グローバルインストール；確認：dsh --version
# グローバルに入れたくない場合：各コマンドの前に npx を付ける：npx @deepseek-ai/dsh <コマンド>
```

```sh
# 1. プラグインをインストール（すべてこのパッケージに含まれています）
dsh plugin --profile web add dsh-pocket -w

# 2. dsh web を再起動
npx @deepseek-ai/dsh web
```

### LAN（同じ Wi-Fi）

設定 → **スマホアクセス** → 「📶 LAN」QR コードをスキャン → リンクを開き**LAN パスワードを入力**（設定ページの LAN セクションに表示。「更新」で新しいものに、「カスタム」で自分の固定 8〜64 文字のパスワードに設定可——半角英数字・記号（空白なし））→ 開くのは PC とまったく同じ DSH で、リアルタイム同期です。

> 「**LAN アクセス**」スイッチはデフォルトで**オン**。ワンクリックで**オフ／オン**に切り替えられます（切り替え時に確認ダイアログ）：オフにすると LAN QR とリンクは即座に無効（スマホから開けなくなり）、**公開アクセスは影響を受けません**。復元したいときは再度「オン」を押してください。
>
> LAN パスワードは**デフォルトで有効**（セキュリティ優先）。自分だけが使う場合で毎回の入力が面倒なら、設定ページの LAN セクションで「LAN アクセスパスワード」を**オフ**に——以降 LAN スキャンはパスワードなしで直接接続（同じ LAN 内のデバイスのみ。**公開アクセスは常にパスワードが必要**で、影響なし）。
>
> スマホで一度ログインすると**長期間再入力不要**：PC の dsh web が起動し続けている限り、再度開いても入力不要（**dsh web の再起動／更新後は再入力が必要**）。
>
> 詳細オプション：Tailscale／VPN などの環境では自動検出で到達可能なアドレスが選べない場合があります。「LAN アドレス」ドロップダウンから検出済み IP を手動選択できます。通常は変更不要です。

### 公開アクセス（外出先から）

同じページで「**公開アクセスアクセスを有効化**」→ **毎回セキュリティ免責事項がポップアップし、「承知しました」にチェックしないと有効化できません**（会社／機密ネットワークでは事前にコンプライアンスを確認）→ トンネル確立を待つ（初回は cloudflared をダウンロード、macOS/Linux は清华ミラーで数秒）→ 「🌐 公開アクセス」QR をスキャン → リンクを開き**8 桁のアクセスパスワードを入力**（設定ページの公開アクセスセクションに表示。デフォルトは**公開アクセス開設ごとに新しくなる**。 「カスタム」で固定パスワード——半角英数字・記号（空白なし）——にすると自動交換されなくなります）→ 外出先（4G／社内ネットワーク）からもアクセスできます。

> 新版への更新：`dsh plugin --profile web update dsh-pocket --latest -w`（メジャーバージョンをまたぐ場合 `--latest` は必須。`^0.x` 範囲では 1.x に自動アップしません）。

### 固定公開アクセスドメイン（名前付きトンネル、任意）

デフォルトの「クイックトンネル」は再起動ごとに公開アクセスアドレスが変わります（プレフィックスがランダム）。**固定公開アクセスアドレス**が欲しい場合は Cloudflare の**名前付きトンネル**を使います（Cloudflare アカウントと自分のドメインが必要）：

1. [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Networks → Tunnels** で Tunnel を作成し、**Tunnel Token** をコピー
2. その Tunnel の **Public Hostname** で、自分のドメイン（例：`pocket.example.com`）の Service を `http://127.0.0.1:3081` に向ける
3. 設定ページの公開アクセスセクションに戻り、モードを「**名前付きトンネル**」に切り替え、Tunnel Token と固定ドメインを貼り付けて保存
4. 「公開アクセスアクセスを有効化」を押す → 公開アクセスアドレスは自分のドメインに固定され、**再起動しても変わりません**

注意：名前付きトンネルモードでは公開アクセスパスワードは**自動ローテーションしません**（アドレスが固定なので再起動後もパスワードはそのまま）。「カスタムパスワード」で積極的に管理してください。Tunnel Token はローカルにのみ保存され（`$DSH_HOME/dsh-pocket/settings.json`、そのユーザーしか読み取れません）、設定ページには再表示されません。

## ⚠️ セキュリティ（必読）

- **DSH は PC 上のコードを実行できます**。**LAN** QR／URL と専用の **8 桁パスワード**が鍵です（パスワードは**デフォルト有効**、オフにすると LAN スキャン直接接続、同じネットワーク内のデバイスのみ）。**LAN の QR、URL、パスワードは他人に送らないでください**
- **公開アクセスアクセスを有効化する前に免責事項を読み、チェックしてください**（有効化のたびにダイアログが表示され、サーバー側で強制検証されるため回避できません）：公開アクセス ＝ コード実行が可能な DSH をインターネットに晒すこと。強いパスワードを使い、使い終わったらオフにし、機密ネットワークでは使用しないでください
- **公開アクセス**は **8 桁パスワード**で保護：リンクはランダム、デフォルトは有効化ごとにパスワードが新しくなり、古いリンクは即座に無効——漏れても入れず、パスワード変更／再開で無効化できます。**カスタムパスワードにすると自動で新しくならなくなります**（設定値がそのまま固定パスワード。半角英数字・記号（空白なし））
- スマホのログイン状態は PC の dsh web プロセスに紐づきます：**PC の dsh web が起動中なら再入力不要、再起動／更新後は再入力が必要**
- **ログインレート制限**：同じ IP から **60 秒以内**に **5 回**間違えると、その IP からの新規ログインを **60 秒間**制限します。他の IP と認証済みセッションは引き続き利用できます。
- 公開アクセス URL は cloudflared がランダムに割り当て、**再起動ごとに変わります**（古いリンクは自動無効＝自然な鍵ローテーション）。**名前付きトンネル固定ドメイン**モードではアドレスは不変でパスワードも自動ローテーションしません。カスタムパスワードで管理してください
- **公開アクセス判定は fail closed**（issue #66）：ループバックと LAN プライベートアドレス以外は、**すべて公開アクセスとして扱いパスワードを強制**（自分で建てたトンネル／リバースプロキシで固定ドメインをローカルポートに向けている場合も含む）。「ドメインを変えてパスワードを回避」はできません
- LAN モードは公開アクセスに露出しません。同じネットワーク内のデバイスしかアクセスできません
- 個人利用向け。公開アクセスパスワードはローカル `$DSH_HOME/dsh-pocket/token`（デフォルトは公開アクセス開設ごとに自動で新しくなる。**カスタム後は不変**）、LAN パスワードは `$DSH_HOME/dsh-pocket/token-lan`（設定ページで手動更新）、スイッチ／カスタムフラグは `$DSH_HOME/dsh-pocket/settings.json` に保存
- **CLI モード（`dsh-pocket` を直接コマンド実行）にもパスワードがあります**（issue #90 修正前はこの経路に認証がありませんでした）：デフォルトでランダムな 8 桁を生成し、ターミナルに表示し、QR にも埋め込みます（**スキャン体験は不変**）。手入力で URL を開く場合は必要、ローカルアクセスはパスワード不要。`--pin <値>` または `DSH_POCKET_PIN=<値>` でカスタマイズ（6 桁以上）。`--no-auth` でオフにできますが**非推奨**——コード実行が可能な DSH をそのポートに接続できる人に丸ごと晒すことになります

## 💻 DSH Desktop（デスクトップ版）

- デスクトップ版でも dsh-pocket の**QR ミラーリング**は正常に動作します。**更新／再起動はデスクトップ版が管理**（プラグイン内では自動的に無効化）
- ⚠️ デスクトップの **advanced モード**ではスマホアクセス未対応（ウェブレイアウトが無効になり、スマホが layout サービスを取得できず白画面になります）。**compatibility** モードに戻して再起動してください。advanced モードで開くと明確な通知が表示されます

## 🩹 よくある問題（つまずきどころ）

| 現象 | 原因と解決 |
|---|---|
| `dsh: command not found` / DSH が定義されていない | dsh CLI が未インストール：`npm install -g @deepseek-ai/dsh`、またはコマンドの前に `npx @deepseek-ai/dsh` を付ける |
| `ERR_PNPM_ADDING_TO_ROOT` | pnpm 9 の workspace ルート制限：インストール／更新コマンドの**末尾に `-w`**（`--workspace-root`）を付ける |
| インストール／更新したのに画面が変わらない | **`dsh web` の再起動が必要**です。実行中のプロセスは古いコードを読み込んだまま |
| `listen EADDRINUSE ... :3081` | 古い dsh-pocket プロセスがポートを占有：macOS/Linux `lsof -ti :3081 \| xargs kill -9`、Windows `netstat -ano \| findstr :3081`（LISTENING の PID を確認）→ `taskkill /PID <PID> /F`、してから再試行 |
| ポートを変更したい（issue #70） | プラグインモード：`$DSH_HOME/dsh-pocket/settings.json` に `"proxyPort": 3082` を書き、`dsh web` を再起動。CLI モード：`dsh-pocket --port 3082`。ポートが使用中だと `EADDRINUSE` が出るので、古いプロセスを殺すか別のポートに変更 |
| 来訪者に一時パスワードを渡したい | 未対応：issue #69 の「一時アクセス PIN」機能は 2.6.x で削除されました（取り消すとクラッシュ）。現在はマスターパスワードか `?token=<マスターパスワード>` リンクを送り、使い終わったら設定ページで「更新」を押して変更してください |
| Linux サーバーに cloudflared をインストールできない（issue #45） | リモート Linux で国内／企業ネットワークからすべての CDN ソース（GitHub/ghproxy/gh.ddlc/gh-proxy）に接続できない場合：サーバーに `cloudflared` を手動インストール（`apt install cloudflared`、`dnf install cloudflared`、または tgz をダウンロードして展開）し、`$DSH_HOME/dsh-pocket/settings.json` に `"cloudflaredPath": "/path/to/cloudflared"` を追加して `dsh web` を再起動。プラグインはそのバイナリを直接呼び、**自動ダウンロードしなくなります** |
| バージョンが 0.x のまま上がらない | `^0.x` 範囲は 1.x にアップできません。`--latest` で更新（`dsh plugin --profile web update dsh-pocket --latest -w`） |
| 公開アクセス `error 1033` | 下の「公開アクセストンネルのよくある問題」参照——多くはローカルのプロキシ／VPN（Clash などの TUN モード）がトンネルを切っています |
| 「dsh web を再起動」を押すとプロセスがバックグラウンドで動いていると表示される | ページ内再起動の新しいプロセスは detached バックグラウンドプロセス（ターミナルにぶら下がらない）。ページ内更新の標準的な方法です。停止：macOS/Linux `lsof -ti :3080 \| xargs kill -9`、Windows `netstat -ano \| findstr :3080` → `taskkill /PID <PID> /F`（ログは `$DSH_HOME` 配下の `dsh-pocket-restart-*.log`） |

## ⚠️ 公開アクセストンネルのよくある問題（必読）

**現象**：「公開アクセスアクセスを有効化」を押した後、スマホで公開アクセス URL を開くと `error 1033`（Tunnel error）になります。

**最も多い原因：ローカルのプロキシ／VPN（Clash、Surge、v2ray、sing-box など、特に TUN モード）**。
これらのツールは全トラフィックを引き継ぎ、cloudflared のトンネルエッジ接続
（`*.argotunnel.com`、Cloudflare エッジ IP）を切ることが多く、トンネルは登録されるもののデータプレーンが接続しません。

**解決策（軽い順に試してください）**：

1. まず**プロキシの TUN モードだけをオフ**に——プロキシソフトを終了する必要はありません。多くの場合これで解決：
   - Clash：設定で「**TUN モード**」スイッチをオフ（またはメニューバーアイコンを右クリック → TUN モードのチェックを外す）
   - Surge：「**拡張モード**」をオフ。v2ray/sing-box：「**仮想 NIC／ルート乗っ取り**」をオフ
   - 設定ページに戻り、「公開アクセスアクセスを有効化」を再度押す
2. だめなら**プロキシソフトを完全に終了**（ウィンドウを閉じるだけではなく：Clash はメニューバーアイコンから終了。バックグラウンドサービスが入っている場合はサービスマネージャーで停止し、`ps aux | grep clash` でプロセスが消えたことを確認）、してから再試行
3. プロキシに**DIRECT ルール**を追加し、トンネルドメインと Cloudflare エッジを通す（Clash ルール例）：
   ```yaml
   - DOMAIN-SUFFIX,argotunnel.com,DIRECT
   - DOMAIN-SUFFIX,trycloudflare.com,DIRECT
   - IP-CIDR,198.41.192.0/24,DIRECT,no-resolve
   ```
4. どうしてもネットワークが通らない場合は**LAN モード**に切り替え：スマホのテザリングをオン → PC をそのテザリングに接続 → LAN QR をスキャン。効果はまったく同じ（外出先でも使えます）

**その他の原因**：企業ファイアウォール／キャンパスネットワークが outbound をブロック。この場合は IT に許可を依頼するか、テザリングを使ってください。

**初回の「cloudflared のダウンロード」が失敗／停止する場合**：
- **macOS/Linux**：まず**清华ミラー**からダウンロード（実測約 3MB/s、数秒で完了）。失敗すると公式 GitHub＋アクセラレーションミラーに自動フォールバック。
- **Windows**：清华ミラーなし（Homebrew は Windows 非対応）、公式 GitHub から直接ダウンロード（約 50MB、**シングルスレッドで遅いのは正常**）。数分待つか、プロキシで加速してください。
- すべて失敗した場合、設定ページにヒントが表示されます。代替手段（いずれかひとつ）：
1. `cloudflared` コマンドを手動インストールしてから再試行（インストール後は dsh-pocket が PATH のバイナリを使い、ダウンロードしません）：
   - macOS：`brew install cloudflared`；Linux：`sudo apt install cloudflared` または公式サイトから
   - Windows：`winget install cloudflared` または公式サイトから
   - すべてのプラットフォーム：`npm i -g cloudflared`
2. プロキシ（システムプロキシ／Clash など）を有効にして「公開アクセスアクセスを有効化」を再度押す
3. バイナリを `$DSH_HOME/dsh-pocket/bin/` に手動配置（`$DSH_HOME` は通常 `~/.dsh`、Windows は `%USERPROFILE%\.dsh`。ファイル名は `cloudflared`（Windows は `.exe` 付き）**または**リリースアセット名のどちらでも認識されます）

## 🗂 アーキテクチャ（単一パッケージ）

| ファイル | 役割 |
|---|---|
| `lib/index.js` | プラグイン入口：プロキシ自動起動＋RPC 登録＋アクセスパスワード管理（公開アクセス 8 桁は開設ごとに更新、LAN は別の 8 桁で手動更新／オンオフ可）＋LAN アクセスマスタースイッチ＋デスクトップ版環境対応 |
| `lib/settings.mjs` | 設定の永続化：LAN アクセスマスタースイッチ（デフォルトオン）＋LAN パスワードスイッチ（デフォルトオン）を `$DSH_HOME/dsh-pocket/settings.json` に保存 |
| `lib/service.mjs` | サービス：プロキシライフサイクル（ポート自動フォールバック）、公開アクセストンネル（自動復元）、状態スナップショット（QR 含む） |
| `lib/proxy.mjs` | ヘッダー書き換えリバースプロキシ：Host/Origin → loopback、HTTP＋WebSocket 透過＋polyfill 注入＋gzip/brotli 圧縮＋Host 別トークン認証（公開アクセスは常に必須、LAN はスイッチ次第）＋LAN オフ時に LAN Host をブロック |
| `lib/tunnel.mjs` | cloudflared：マルチミラーダウンロード（清华優先）／アダプティブ並列／起動／公開アクセス URL 解析（HTTP/2） |
| `lib/web-rpc.js` | loopback RPC：`status` / `tunnel.start` / `tunnel.stop` / `lan.setEnabled` / `version` / `update` / `restart` |
| `client/` | 設定ページ「スマホアクセス」＋モバイル適応（dsh-web-mobile 移植） |
| `bin/dsh-pocket.mjs` | CLI：LAN／公開アクセスモード、URL と QR を出力 |

## 🛠 開発

```sh
npm install
node client/build.mjs   # client/ を編集したら再ビルド
npm test                # プロキシ／認証／圧縮／トンネル／サービス／RPC／設定（109 テスト）
```

**発版せずにローカルで試したい？** インストール済みプラグインをローカルリポジトリへのシンボリックリンクに差し替え、dsh web を再起動すればローカルコードになります。完全な手順（npm 公式版に戻す方法含む）は [LOCAL-DEV.md](./LOCAL-DEV.md) を参照。

## 🤝 謝辞

- モバイル適応は [mexiaosqwq/dsh-web-mobile](https://github.com/mexiaosqwq/dsh-web-mobile)（MIT）から移植
- 公開アクセストンネルは [cloudflared](https://github.com/cloudflare/cloudflared) を利用

## 📄 License

[GPL-2.0](LICENSE) —— 自由ソフトウェアライセンス：自由に使用・改変・再配布できますが、**改変版も GPL で公開**し、著作権表示を保持する必要があります。商用利用も可。

> 補足：モバイル適応部分は [dsh-web-mobile](https://github.com/mexiaosqwq/dsh-web-mobile)（MIT ライセンス、GPL 互換）から移植しており、その著作権表示は `client/mobile/LICENSE.dsh-web-mobile` に保持されています。

---

**質問・フィードバック歓迎**：バグ、アイデア、機能リクエストは [GitHub Issues](https://github.com/shaobeichen/dsh-pocket/issues) まで 🙏
