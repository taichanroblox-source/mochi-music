import hmac
import json
import os
import secrets
import shutil
import tempfile
from functools import wraps
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import BadZipFile, ZipFile
from uuid import uuid4

from flask import (
    Flask, Response, abort, jsonify, redirect, render_template, request,
    send_file, session, url_for,
)
from mutagen import MutagenError
from mutagen.mp3 import MP3
from PIL import Image
from werkzeug.security import check_password_hash

from backup import InvalidBackup, load_manifest, restore_track, write_backup
from storage import Catalog, LocalMedia, SupabaseMedia


def create_app(config=None):
    app = Flask(__name__)
    app.config.from_mapping(
        SECRET_KEY=os.getenv("SECRET_KEY") or secrets.token_hex(32),
        ADMIN_PASSWORD_HASH=os.getenv("ADMIN_PASSWORD_HASH", ""),
        SESSION_COOKIE_SECURE=os.getenv("MOCHI_PRODUCTION") == "1",
        SESSION_COOKIE_SAMESITE="Lax",
        PERMANENT_SESSION_LIFETIME=3600,
        MAX_CONTENT_LENGTH=52 * 1024 * 1024,
        DATA_DIR=os.getenv("DATA_DIR", app.instance_path),
        DATABASE_URL=os.getenv("DATABASE_URL"),
        SUPABASE_S3_ENDPOINT=os.getenv("SUPABASE_S3_ENDPOINT"),
        SUPABASE_S3_REGION=os.getenv("SUPABASE_S3_REGION"),
        SUPABASE_S3_ACCESS_KEY_ID=os.getenv("SUPABASE_S3_ACCESS_KEY_ID"),
        SUPABASE_S3_SECRET_ACCESS_KEY=os.getenv("SUPABASE_S3_SECRET_ACCESS_KEY"),
        SUPABASE_STORAGE_BUCKET=os.getenv("SUPABASE_STORAGE_BUCKET"),
    )
    app.config.update(config or {})
    storage_settings = (
        "SUPABASE_S3_ENDPOINT", "SUPABASE_S3_REGION", "SUPABASE_STORAGE_BUCKET",
        "SUPABASE_S3_ACCESS_KEY_ID", "SUPABASE_S3_SECRET_ACCESS_KEY",
    )
    use_supabase = any(app.config[key] for key in storage_settings)
    if use_supabase or app.config["SESSION_COOKIE_SECURE"]:
        missing = [key for key in storage_settings if not app.config[key]]
        if missing:
            raise RuntimeError("Missing Supabase Storage settings: " + ", ".join(missing))
    if app.config["SESSION_COOKIE_SECURE"] and not all(
        os.getenv(key) for key in ("SECRET_KEY", "ADMIN_PASSWORD_HASH", "DATABASE_URL")
    ):
        raise RuntimeError("Production configuration is incomplete.")
    data = Path(app.config["DATA_DIR"])
    if not app.config["DATABASE_URL"] or not use_supabase:
        data.mkdir(parents=True, exist_ok=True)
    catalog = Catalog(app.config["DATABASE_URL"], data / "catalog.sqlite")
    media = SupabaseMedia(app.config) if use_supabase else LocalMedia(data)
    app.cli.command("init-db")(catalog.initialize)
    if not app.config["DATABASE_URL"]:
        catalog.initialize()

    storage_origin = ""
    if use_supabase:
        endpoint = urlsplit(app.config["SUPABASE_S3_ENDPOINT"])
        if endpoint.scheme == "https" and endpoint.hostname:
            storage_origin = f" https://{endpoint.hostname}"
            if endpoint.port:
                storage_origin += f":{endpoint.port}"

    @app.after_request
    def security_headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' data:; object-src 'none'; "
            "base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
        )
        if request.path == "/sw.js":
            response.headers["Content-Security-Policy"] += f"; connect-src 'self'{storage_origin}"
        if request.path.startswith("/admin"):
            response.headers["Cache-Control"] = "no-store"
        return response

    def csrf_token():
        return session.setdefault("csrf", secrets.token_urlsafe(32))

    def check_csrf(submitted=None):
        token = session.get("csrf")
        if submitted is None:
            submitted = request.form.get("csrf", "")
        if not token or not hmac.compare_digest(token.encode(), submitted.encode()):
            abort(400, "フォームを開き直してね。")

    def admin_only(view):
        @wraps(view)
        def wrapped(*args, **kwargs):
            if not session.get("admin"):
                return redirect(url_for("login"))
            check_csrf()
            return view(*args, **kwargs)
        return wrapped

    @app.get("/")
    def home():
        return render_template("index.html")

    @app.get("/sw.js")
    def service_worker():
        return send_file(Path(app.static_folder) / "sw.js", max_age=0)

    @app.get("/health")
    def health():
        return {"status": "ok"}

    @app.get("/api/tracks")
    def tracks():
        response = jsonify(catalog.list_tracks())
        response.add_etag()
        response.cache_control.no_cache = True
        return response.make_conditional(request)

    def track_or_404(track_id):
        track = catalog.get(str(track_id))
        if not track:
            abort(404)
        return track

    @app.get("/media/<uuid:track_id>/<kind>")
    def serve_media(track_id, kind):
        track = track_or_404(track_id)
        if kind == "cover":
            if not track["cover"]:
                abort(404)
            version = request.args.get("v")
            if version is not None and version != track["cover"]:
                abort(404)
            response = media.response(f"{track_id}-{track['cover']}.jpg", "image/jpeg")
            if version is not None and response.status_code in (200, 304):
                response.headers["Cache-Control"] = "public, max-age=86400"
            return response
        if kind not in ("audio", "download"):
            abort(404)
        if kind == "audio" and request.args.get("delivery") == "direct":
            if not isinstance(media, SupabaseMedia):
                abort(404)
            expires = 300
            response = jsonify(url=media.playback_url(f"{track_id}.mp3", expires), expires_in=expires)
            response.headers["Cache-Control"] = "no-store"
            return response
        filename = track["title"] + ".mp3" if kind == "download" else None
        return media.response(f"{track_id}.mp3", "audio/mpeg", filename)

    @app.route("/admin/login", methods=["GET", "POST"])
    def login():
        error = None
        if request.method == "POST":
            check_csrf()
            password = request.form.get("password", "")
            password_hash = app.config["ADMIN_PASSWORD_HASH"]
            if password_hash and len(password) <= 256 and check_password_hash(password_hash, password):
                session.clear()
                session.permanent = True
                session["admin"] = True
                return redirect(url_for("admin"))
            error = "パスワードが違うか、管理者認証が未設定だよ。"
        return render_template("admin.html", login=True, csrf=csrf_token(), error=error), (401 if error else 200)

    @app.get("/admin")
    def admin():
        if not session.get("admin"):
            return redirect(url_for("login"))
        return render_template("admin.html", tracks=catalog.list_tracks(), csrf=csrf_token())

    @app.post("/admin/backup")
    @admin_only
    def download_backup():
        archive = tempfile.TemporaryFile()
        try:
            write_backup(archive, catalog.list_tracks(), media)
            size = archive.tell()
            archive.seek(0)
            response = send_file(
                archive, mimetype="application/zip", as_attachment=True,
                download_name="mochi-music-backup.zip",
            )
            response.content_length = size
            return response
        except Exception:
            archive.close()
            app.logger.exception("Could not export music backup")
            return jsonify(error="ZIPを作成できなかったよ。曲や画像がStorageにあるか確認してね。"), 500

    @app.post("/admin/restore")
    def restore_backup():
        if not session.get("admin"):
            return redirect(url_for("login"))
        request.max_content_length = 2 * 1024**3
        check_csrf(request.headers.get("X-CSRF-Token", ""))
        if request.mimetype != "application/zip":
            return jsonify(error="バックアップZIPを選んでね。"), 400
        uploaded_archive = tempfile.TemporaryFile()
        try:
            shutil.copyfileobj(request.stream, uploaded_archive, length=64 * 1024)
            uploaded_archive.seek(0)
        except Exception:
            uploaded_archive.close()
            raise

        def progress():
            restored = skipped = processed = total = 0

            def event(**fields):
                return json.dumps(dict(restored=restored, skipped=skipped,
                                       processed=processed, total=total, **fields),
                                  ensure_ascii=False) + "\n"

            try:
                with ZipFile(uploaded_archive) as archive:
                    tracks = load_manifest(archive)
                    total = len(tracks)
                    yield event()
                    for track in tracks:
                        if restore_track(archive, catalog, media, track):
                            restored += 1
                        else:
                            skipped += 1
                        processed += 1
                        yield event()
                yield event(done=True)
            except (InvalidBackup, BadZipFile) as error:
                yield event(error=str(error) if isinstance(error, InvalidBackup)
                            else "有効なバックアップZIPを選んでね。")
            except Exception:
                app.logger.exception("Could not restore music backup")
                yield event(error="復元中にエラーが起きたよ。同じZIPで再試行できるよ。")

        response = Response(progress(), mimetype="application/x-ndjson",
                            headers={"X-Accel-Buffering": "no"})
        response.call_on_close(uploaded_archive.close)
        return response

    @app.post("/admin/logout")
    @admin_only
    def logout():
        session.clear()
        return redirect(url_for("home"))

    def metadata():
        title = " ".join(request.form.get("title", "").split())
        artist = " ".join(request.form.get("artist", "").split())
        if not title or not artist or max(len(title), len(artist)) > 160 or "\x00" in title + artist:
            abort(400, "曲名とアーティスト名を160文字以内で入力してね。")
        return title, artist

    def prepare_cover(directory):
        cover = request.files.get("cover")
        if not cover or not cover.filename:
            return None
        path = Path(directory) / "cover.jpg"
        try:
            with Image.open(cover.stream, formats=["JPEG", "PNG", "WEBP"]) as image:
                if image.width * image.height > 16_000_000:
                    abort(400, "ジャケット画像は1600万画素以下にしてね。")
                image.thumbnail((1000, 1000))
                image.convert("RGB").save(path, "JPEG", quality=87)
        except (OSError, ValueError, Image.DecompressionBombError):
            abort(400, "JPEG、PNG、WebPの画像を選んでね。")
        return path

    @app.post("/admin/tracks")
    @admin_only
    def upload():
        title, artist = metadata()
        audio = request.files.get("audio")
        if not audio or not audio.filename.lower().endswith(".mp3") or request.form.get("rights") != "yes":
            abort(400, "MP3を選んで、配信・ダウンロードの許諾を確認してね。")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "track.mp3"
            audio.save(path)
            if path.stat().st_size > 45 * 1024 * 1024:
                abort(413, "MP3は45 MiBまで登録できるよ。")
            try:
                duration = MP3(path).info.length
            except MutagenError:
                abort(400, "再生可能なMP3を選んでね。")
            if duration <= 0:
                abort(400, "再生可能なMP3を選んでね。")
            cover = prepare_cover(directory)
            track_id = str(uuid4())
            cover_version = uuid4().hex if cover else None
            audio_key = f"{track_id}.mp3"
            cover_key = f"{track_id}-{cover_version}.jpg"
            media.put(audio_key, path, "audio/mpeg")
            try:
                if cover:
                    media.put(cover_key, cover, "image/jpeg")
                catalog.insert(track_id, title, artist, duration, cover_version)
            except Exception:
                media.delete(audio_key)
                if cover:
                    media.delete(cover_key)
                raise
        return redirect(url_for("admin"), code=303)

    @app.post("/admin/tracks/<uuid:track_id>/edit")
    @admin_only
    def edit(track_id):
        track_or_404(track_id)
        catalog.edit(str(track_id), *metadata())
        return redirect(url_for("admin"), code=303)

    @app.post("/admin/tracks/<uuid:track_id>/delete")
    @admin_only
    def delete(track_id):
        track = track_or_404(track_id)
        catalog.delete(str(track_id))
        media.delete(f"{track_id}.mp3")
        if track["cover"]:
            media.delete(f"{track_id}-{track['cover']}.jpg")
        return redirect(url_for("admin"), code=303)

    return app
