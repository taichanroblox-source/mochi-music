# mochi-music

アカウント登録なしで音楽を聴ける、小さな日本語の音楽ライブラリ。管理者が公開したMP3をブラウザで再生・ダウンロードできる。

- 曲名とアーティストで検索。曲一覧を切り替えても再生が続く。
- シーク、10秒送り・戻し、前後の曲、シャッフル、リピート、対応端末のメディア操作。
- お気に入り、プレイリスト、履歴、最後の再生位置、音量、テーマはブラウザの端末内に保存。別の端末へは同期されない。
- 「⇩」で曲をオフライン保存。「MP3」でファイルとしてダウンロード。ブラウザのサイトデータを消すと、端末内のライブラリとオフライン保存が消える。
- 管理画面では配信と再配布の許諾を確認したMP3（最大45 MiB）と任意のジャケット画像を登録できる。公開する画像にも利用許諾が必要。

## ローカルで起動

Python 3.11以上を使う。以下はmacOS / Linux用。

```sh
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
export SECRET_KEY="$(python -c 'import secrets; print(secrets.token_hex(32))')"
export ADMIN_PASSWORD_HASH="$(python -c 'from getpass import getpass; from werkzeug.security import generate_password_hash; print(generate_password_hash(getpass("Admin password: ")))')"
flask --app app run
```

[ホーム](http://localhost:5000)と[管理画面](http://localhost:5000/admin)を開く。ローカルでは、曲情報は `instance/catalog.sqlite`、MP3と画像は `instance/media/` に保存する。初期の曲一覧は空。

## Render・Neon・Cloudflare R2 にデプロイ

1. [NeonでPostgreSQLを作り](https://neon.com/docs/connect/connect-from-any-app)、Connect画面で接続文字列を控える。接続文字列に含まれるSSLのオプションを維持する。
2. [Cloudflare R2](https://developers.cloudflare.com/r2/get-started/) で非公開バケットを作る。そのバケットに限定した Object Read & Write の [APIトークン](https://developers.cloudflare.com/r2/api/tokens/) を作り、Access Key ID・Secret Access Key・S3 APIエンドポイントを控える。ブラウザはFlaskと通信するので、R2の公開アクセスやCORS設定は不要。
3. 上のコマンドで管理者パスワードのハッシュを作る。管理者アカウントは1つで、推測しにくい固有のパスワードを使う。
4. [Render Blueprint](https://render.com/docs/blueprint) を作成してこのリポジトリを選ぶ。以下の値をRenderの環境変数に登録する。起動時にテーブルがなければ自動作成される。

| 環境変数 | 値 |
| --- | --- |
| `ADMIN_PASSWORD_HASH` | 生成したハッシュ |
| `DATABASE_URL` | Neonの接続文字列 |
| `R2_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`（R2が表示したS3 APIエンドポイント） |
| `R2_BUCKET` | バケット名 |
| `R2_ACCESS_KEY_ID` | R2のAccess Key ID |
| `R2_SECRET_ACCESS_KEY` | R2のSecret Access Key |

5. RenderのHTTPS URLの `/admin` からログインして許諾済みの音源を登録する。ホームで検索・再生・シーク・ダウンロードを確認する。

管理者のCookieは本番でHTTPS専用。ログイン、登録、編集、削除、ログアウトのフォームにはCSRF検証がある。秘密情報は環境変数に置く。パスワード変更時に既存セッションも無効にするには、`SECRET_KEY` を再生成して再デプロイする。

## テスト

```sh
pip install pytest
python -m pytest
node --check static/app.js
node --check static/sw.js
```

実際のデプロイ後は曲IDを `/api/tracks` で確認し、公開URLで次のリクエストが `206 Partial Content` と `Content-Range` を返すことを確認する。

```sh
curl -sS -D - -o /dev/null -H 'Range: bytes=0-1023' \
  'https://YOUR-SERVICE.onrender.com/media/TRACK_ID/audio'
```

Chromeなどでホームを開いてService Workerが有効になったら、曲の「⇩」を押す。ブラウザをオフラインにしてホームを再読込し、「オフライン」から再生・シークできることを確認する。PWAのインストールは対応ブラウザのメニューから行える。公開後に曲を削除しても、利用者の端末にすでに保存されたMP3は残る。
