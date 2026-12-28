# TEN

持ち点10・ライフ3の同時出し数字対戦ゲーム。大きい数字が勝ち、負けた側のライフが1減ります。出した分だけ両者の持ち点が減ります。

- ランダムマッチ（相手が見つかるまではCPU戦）
- 4桁の数字の部屋（同じ数字を入れた相手と対戦）
- 連勝ランキング上位10（名前は英字3文字、オンライン対戦のみ集計）

依存パッケージなしのNode.js（標準ライブラリのみ）で動きます。通信はSSE + POSTです。

## ローカルで起動

Node.js 18以上が必要です。

```bash
node server.js
```

ブラウザで http://localhost:3000 を開いてください。スマホとPCの両方で遊べます。同じURLを開いた人同士で対戦できます。

ポートを変える場合は環境変数 `PORT` を指定します。

```bash
PORT=8080 node server.js
```

## 外部ホスティングに置く

このフォルダ一式をそのまま置けば動きます。ビルド不要、`npm install` も不要です。起動コマンドは `node server.js`（または `npm start`）で、ポートはホスティング側が渡す環境変数 `PORT` を自動で使います。

### Render（無料枠）— 推奨

`render.yaml` を同梱しているので、設定入力はほぼ不要です。

1. [Render](https://render.com) でアカウント作成（GitHubアカウントでサインアップが最速）
2. このフォルダをGitHubリポジトリに上げる（`render.yaml` がルートにあること）
3. Renderダッシュボードで「New +」→「Blueprint」→ そのリポジトリを選択 →「Apply」
4. 数分で `https://ten-xxxx.onrender.com` のようなURLが発行される。そのURLを配布すれば誰でも遊べます

手動で作る場合は「New +」→「Web Service」→ リポジトリ選択 → Runtime: Node / Build Command: 空欄 / Start Command: `node server.js` / Instance Type: Free。

無料枠の注意:
- アクセスがないとスリープし、最初のアクセスに30〜60秒ほどかかることがあります（2人目以降は速いです）
- ファイルが永続化されないため、連勝ランキングは再起動・再デプロイでリセットされます
- 対戦状態はメモリ上なので、スリープ復帰や再起動で進行中の対戦は消えます

### Railway

1. GitHubリポジトリを接続して「Deploy」
2. Start Command に `node server.js` を指定（`package.json` の `start` でも可）

### VPS / 自前サーバー

```bash
# Node.js 18以上を入れた上で
cd TEN
PORT=3000 node server.js
```

常駐させる場合は `systemd` や `pm2` などを使ってください。HTTPSにする場合は前段にリバースプロキシ（nginx / Caddy等）を置いてください。SSEを使うため、プロキシではバッファリングを無効にしてください（nginxなら `proxy_buffering off;`）。

## 注意

- 対戦状態はメモリ上にあるため、サーバーを再起動すると進行中の対戦は消えます。
- 連勝ランキングは同じフォルダの `rankings.json` に保存されます。無料ホスティングの多くはファイルが永続化されないため、再デプロイや再起動でランキングがリセットされることがあります。永続化したい場合はディスク付きプランやVPSを使ってください。
- インスタンスは1台で運用してください（複数台に分けるとマッチングが成立しません）。

## ファイル構成

- `server.js` — サーバー本体（対戦・CPU・マッチング・ランキング）
- `public/index.html` — ゲーム画面（HTML/CSS/JS一式）
- `package.json` — 起動設定
- `rankings.json` — 連勝ランキング（自動生成）
