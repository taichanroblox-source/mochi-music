# mochi-music

アカウント登録なしで音楽を聴ける、小さな日本語の音楽ライブラリ。管理者が公開したMP3をブラウザで再生・ダウンロードできる。

- 曲名とアーティストで検索。曲一覧を切り替えても再生が続く。
- シーク、10秒送り・戻し、前後の曲、シャッフル、リピート、対応端末のメディア操作。
- お気に入り、プレイリスト、履歴、最後の再生位置、音量、テーマはブラウザの端末内に保存。別の端末へは同期されない。
- 全曲をオフライン用に自動保存。「MP3」でファイルとしてダウンロード。ブラウザのサイトデータを消すと、端末内のライブラリとオフライン保存が消える。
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

## Render・Neon・Supabase Storage にデプロイ

1. [NeonでPostgreSQLを作り](https://neon.com/docs/connect/connect-from-any-app)、Connect画面で接続文字列を控える。接続文字列に含まれるSSLのオプションを維持する。
2. [Supabase Storageで非公開バケットを作る](https://supabase.com/docs/guides/storage/buckets/creating-buckets)。Storage SettingsでS3接続を有効にし、[S3アクセスキーを作る](https://supabase.com/docs/guides/storage/s3/authentication)。画面に表示されるエンドポイント・リージョン・Access Key ID・Secret Access Keyを控える。MP3とジャケットを両方保存するので、ファイル形式を制限する場合は `audio/mpeg` と `image/jpeg` を許可する。45 MiBの音源を登録する場合は、プロジェクトとバケットの上限を45 MiB以上に設定する。PWAが有効なブラウザでは、初回の音声をFlask経由ですぐ取得し、その裏で対象のMP3だけのS3署名URLを準備する。署名URLが準備できた場合は、シークなどの次の取得に直接配信を使う。期限は5分で、期限切れやCORSの制限で取得できない場合はFlask経由に切り替わる。直接配信にはStorageがサイトのオリジンからのCORS取得を許可し、Range応答で `Content-Range` を公開している必要がある。
3. 上のコマンドで管理者パスワードのハッシュを作る。管理者アカウントは1つで、推測しにくい固有のパスワードを使う。
4. [Render Blueprint](https://render.com/docs/blueprint) を作成してこのリポジトリを選ぶ。以下の値をRenderの環境変数に登録する。起動時にテーブルがなければ自動作成される。

| 環境変数 | 値 |
| --- | --- |
| `ADMIN_PASSWORD_HASH` | 生成したハッシュ |
| `DATABASE_URL` | Neonの接続文字列 |
| `SUPABASE_S3_ENDPOINT` | `https://<PROJECT_REF>.storage.supabase.co/storage/v1/s3`（Storage Settingsに表示されるエンドポイント） |
| `SUPABASE_S3_REGION` | Storage Settingsに表示されるリージョン |
| `SUPABASE_STORAGE_BUCKET` | 非公開バケット名 |
| `SUPABASE_S3_ACCESS_KEY_ID` | Supabase StorageのS3 Access Key ID |
| `SUPABASE_S3_SECRET_ACCESS_KEY` | Supabase StorageのS3 Secret Access Key |

5. RenderのHTTPS URLの `/admin` からログインして許諾済みの音源を登録する。ホームで検索・再生・シーク・ダウンロードを確認する。

管理者のCookieは本番でHTTPS専用。ログイン、登録、編集、削除、ログアウトのフォームにはCSRF検証がある。秘密情報は環境変数に置く。パスワード変更時に既存セッションも無効にするには、`SECRET_KEY` を再生成して再デプロイする。

## 既存のR2から切り替える場合

既存の曲がある場合は、管理画面での登録・削除を一時停止し、MP3とジャケットを同じオブジェクトキーのままSupabaseのバケットへコピーする。Neonの接続先と曲情報は引き継げる。Renderに新しい環境変数を登録して再デプロイし、既存曲の再生とダウンロードを確認してから旧設定を外す。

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

Chromeなどでホームを開き、オフライン保存が「同期完了」になるまで待つ。ブラウザをオフラインにしてホームを再読込し、「オフライン」から再生・シークできることを確認する。PWAのインストールは対応ブラウザのメニューから行える。公開後に曲を削除しても、利用者の端末にすでに保存されたMP3は残る。

### 再読み込みとオフライン

- 2回目以降はPWAの画面と直近の曲一覧を端末から表示し、曲一覧は裏で更新する。画面のファイルを変更して配信するときは `static/sw.js` の `shell` のバージョンを上げる。
- 初回は曲一覧・MP3・ジャケットを端末に自動保存する。保存中も再生でき、未保存の曲を選ぶと再生用の通信を優先する。
- ページを開いている間は約1分ごとに曲一覧を確認し、再接続時にも同期する。「今すぐ同期」で手動確認できる。保存済みMP3と変更のないジャケットは再取得しない。
- 保存済みの曲は、Renderの起動待ちやオフライン中も再生・シークできる。ブラウザに永続ストレージをリクエストする。保存できる容量やデータの保持はブラウザの設定に依存する。

### 楽曲のバックアップと復元

管理画面の「バックアップ・復元」から、曲情報と元のMP3・ジャケットをまとめたZIPを取得できる。同じ画面で、mochi-musicが作成したZIP（最大2 GiB）を復元できる。

復元では、同じ曲ID、同じ曲名・アーティストでMP3の内容も同一の曲、対象のStorageキーがすでに使われている曲をスキップする。途中で通信が切れたら、同じZIPを選び直して続けられる。お気に入り・プレイリスト・履歴は各ブラウザに保存される。
