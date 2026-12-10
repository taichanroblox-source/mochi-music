import shutil
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone

from flask import Response, abort, request, send_file
from werkzeug.exceptions import RequestedRangeNotSatisfiable
from werkzeug.http import parse_range_header
from werkzeug.utils import secure_filename


class Catalog:
    def __init__(self, url, path):
        self.url = url
        self.path = path

    @contextmanager
    def connect(self):
        if self.url:
            import psycopg
            from psycopg.rows import dict_row

            with psycopg.connect(self.url, row_factory=dict_row, connect_timeout=8) as db:
                yield db
        else:
            db = sqlite3.connect(self.path)
            db.row_factory = sqlite3.Row
            try:
                with db:
                    yield db
            finally:
                db.close()

    def sql(self, statement):
        return statement.replace("?", "%s") if self.url else statement

    @contextmanager
    def restore_slot(self, track_id):
        with self.connect() as db:
            if self.url:
                # All app workers serialize restores before checking the catalog or storage.
                db.execute("SELECT pg_advisory_xact_lock(719106028)")
            else:
                db.execute("BEGIN IMMEDIATE")
            exists = db.execute(self.sql("SELECT 1 FROM tracks WHERE id = ?"), (track_id,)).fetchone()
            yield None if exists else db

    def run(self, sql, args=(), fetch=False):
        with self.connect() as db:
            cursor = db.execute(self.sql(sql), args)
            if fetch:
                return [dict(row) for row in cursor.fetchall()]

    def initialize(self):
        self.run("""
            CREATE TABLE IF NOT EXISTS tracks (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                duration DOUBLE PRECISION NOT NULL,
                cover TEXT,
                created_at TEXT NOT NULL
            )
        """)

    def list_tracks(self):
        return self.run("SELECT * FROM tracks ORDER BY created_at DESC, id DESC", fetch=True)

    def get(self, track_id):
        rows = self.run("SELECT * FROM tracks WHERE id = ?", (track_id,), fetch=True)
        return rows[0] if rows else None

    def insert(self, track_id, title, artist, duration, cover):
        self.run(
            "INSERT INTO tracks (id,title,artist,duration,cover,created_at) VALUES (?,?,?,?,?,?)",
            (track_id, title, artist, duration, cover, datetime.now(timezone.utc).isoformat()),
        )

    def edit(self, track_id, title, artist):
        self.run("UPDATE tracks SET title = ?, artist = ? WHERE id = ?", (title, artist, track_id))

    def delete(self, track_id):
        self.run("DELETE FROM tracks WHERE id = ?", (track_id,))


class LocalMedia:
    def __init__(self, directory):
        self.directory = directory / "media"
        self.directory.mkdir(exist_ok=True)

    def open_read(self, key):
        return (self.directory / key).open("rb")

    def exists(self, key):
        return (self.directory / key).exists()

    def put_new(self, key, path, mime):
        target = self.directory / key
        with path.open("rb") as source:
            destination = target.open("xb")
            try:
                with destination:
                    shutil.copyfileobj(source, destination)
            except OSError:
                target.unlink()
                raise

    def put(self, key, path, mime):
        shutil.copyfile(path, self.directory / key)

    def delete(self, key):
        (self.directory / key).unlink(missing_ok=True)

    def response(self, key, mime, filename=None):
        path = self.directory / key
        if not path.is_file():
            abort(404)
        size = path.stat().st_size
        try:
            result = send_file(path, mimetype=mime, as_attachment=bool(filename),
                               download_name=filename, max_age=0)
        except RequestedRangeNotSatisfiable:
            return Response(status=416, headers={
                "Content-Range": f"bytes */{size}", "Accept-Ranges": "bytes",
            })
        result.headers["Accept-Ranges"] = "bytes"
        return result


class SupabaseMedia:
    def __init__(self, config):
        import boto3
        from botocore.config import Config

        self.bucket = config["SUPABASE_STORAGE_BUCKET"]
        self.client = boto3.client(
            "s3", endpoint_url=config["SUPABASE_S3_ENDPOINT"],
            region_name=config["SUPABASE_S3_REGION"],
            aws_access_key_id=config["SUPABASE_S3_ACCESS_KEY_ID"],
            aws_secret_access_key=config["SUPABASE_S3_SECRET_ACCESS_KEY"],
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
                connect_timeout=5,
                read_timeout=20,
            ),
        )

    def open_read(self, key):
        return self.client.get_object(Bucket=self.bucket, Key=key)["Body"]

    def exists(self, key):
        from botocore.exceptions import ClientError

        try:
            self.client.head_object(Bucket=self.bucket, Key=key)
        except ClientError as error:
            if error.response["Error"]["Code"] in {"404", "NoSuchKey", "NotFound"}:
                return False
            raise
        return True

    def put_new(self, key, path, mime):
        from botocore.exceptions import ClientError

        try:
            with path.open("rb") as source:
                self.client.put_object(Bucket=self.bucket, Key=key, Body=source,
                                       ContentType=mime, IfNoneMatch="*")
        except ClientError as error:
            if error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 412:
                raise FileExistsError(key) from error
            raise

    def put(self, key, path, mime):
        with path.open("rb") as source:
            self.client.put_object(Bucket=self.bucket, Key=key, Body=source, ContentType=mime)

    def delete(self, key):
        self.client.delete_object(Bucket=self.bucket, Key=key)

    def playback_url(self, key, expires):
        return self.client.generate_presigned_url(
            "get_object", Params={"Bucket": self.bucket, "Key": key}, ExpiresIn=expires,
        )

    def get_audio(self, params, raw_range, parsed):
        from botocore.exceptions import ClientError

        if raw_range and (
            not parsed or parsed.units != "bytes" or len(parsed.ranges) != 1 or parsed.ranges[0][0] < 0
        ):
            return None
        if raw_range:
            params = {**params, "Range": parsed.to_header()}
        try:
            result = self.client.get_object(**params)
        except ClientError as error:
            if raw_range and (
                error.response["Error"]["Code"] in {"InvalidRange", "RequestedRangeNotSatisfiable", "416"}
                or error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 416
            ):
                return None
            raise

        content_range = result.get("ContentRange")
        if raw_range and not content_range:
            result["Body"].close()
            return None
        headers = {
            "Content-Length": str(result["ContentLength"]), "Accept-Ranges": "bytes",
            "ETag": result["ETag"], "Cache-Control": "no-cache",
        }
        if content_range:
            headers["Content-Range"] = content_range
        return result["Body"], 206 if content_range else 200, headers

    def response(self, key, mime, filename=None):
        from urllib.parse import quote

        from botocore.exceptions import ClientError

        params = {"Bucket": self.bucket, "Key": key}
        raw_range = request.headers.get("Range")
        if_range = request.headers.get("If-Range")
        parsed = parse_range_header(raw_range)
        try:
            if request.method == "GET" and mime == "audio/mpeg" and not filename and not if_range:
                audio = self.get_audio(params, raw_range, parsed)
                if audio is not None:
                    body, status, headers = audio
                    return self.stream(body, status, headers, mime)

            meta = self.client.head_object(**params)
            size = meta["ContentLength"]
            start, end, status = 0, size, 200
            if raw_range and (not if_range or if_range == meta.get("ETag")):
                interval = parsed.range_for_length(size) if parsed else None
                if not interval:
                    return Response(status=416, headers={
                        "Accept-Ranges": "bytes", "Content-Range": f"bytes */{size}",
                    })
                start, end = interval
                params["Range"] = f"bytes={start}-{end - 1}"
                status = 206
            headers = {
                "Content-Length": str(end - start), "Accept-Ranges": "bytes",
                "ETag": meta["ETag"], "Cache-Control": "no-cache",
            }
            if status == 206:
                headers["Content-Range"] = f"bytes {start}-{end - 1}/{size}"
            if filename:
                fallback = secure_filename(filename.removesuffix(".mp3")) or "track"
                headers["Content-Disposition"] = (
                    f'attachment; filename="{fallback}.mp3"; filename*=UTF-8\'\'{quote(filename, safe="")}'
                )
            if request.method == "HEAD":
                response = Response(status=status, headers=headers, mimetype=mime)
                response.automatically_set_content_length = False
                return response
            body = self.client.get_object(**params)["Body"]
        except ClientError as error:
            if error.response["Error"]["Code"] in {"404", "NoSuchKey", "NotFound"}:
                abort(404)
            raise
        return self.stream(body, status, headers, mime)

    @staticmethod
    def stream(body, status, headers, mime):
        def chunks():
            first = body.read(16 * 1024)
            if first:
                yield first
                yield from body.iter_chunks(64 * 1024)

        response = Response(chunks(), status=status, headers=headers, mimetype=mime)
        response.call_on_close(body.close)
        return response
