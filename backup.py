"""Versioned backups of the public catalog and its original media bytes."""
import hashlib
import json
import math
import re
import shutil
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID
from zipfile import BadZipFile, ZipFile

from mutagen import MutagenError
from mutagen.mp3 import MP3
from PIL import Image

MANIFEST = "manifest.json"
MAX_AUDIO = 45 * 1024 * 1024
MAX_COVER = 8 * 1024 * 1024
MAX_MANIFEST = 8 * 1024 * 1024


class InvalidBackup(ValueError):
    pass


def media_paths(track):
    yield f"{track['id']}.mp3", "audio/mpeg", MAX_AUDIO
    if track["cover"]:
        yield f"{track['id']}-{track['cover']}.jpg", "image/jpeg", MAX_COVER


def write_backup(output, tracks, media):
    with ZipFile(output, "w") as archive:
        archive.writestr(MANIFEST, json.dumps({
            "format": "mochi-music", "version": 1, "tracks": tracks,
        }, ensure_ascii=False).encode("utf-8"))
        for track in tracks:
            for key, _, _ in media_paths(track):
                with media.open_read(key) as source, archive.open(f"media/{key}", "w") as destination:
                    shutil.copyfileobj(source, destination, length=64 * 1024)


def load_manifest(archive):
    names = archive.namelist()
    if len(names) != len(set(names)):
        raise InvalidBackup("ZIP内に同じ名前のファイルが複数あるよ。")
    try:
        if archive.getinfo(MANIFEST).file_size > MAX_MANIFEST:
            raise ValueError
        manifest = json.loads(archive.read(MANIFEST))
        tracks = manifest["tracks"]
        if manifest["format"] != "mochi-music" or manifest["version"] != 1 or not isinstance(tracks, list):
            raise ValueError
        expected = {MANIFEST}
        ids = set()
        for track in tracks:
            track_id = track["id"]
            if str(UUID(track_id)) != track_id or track_id in ids:
                raise ValueError
            ids.add(track_id)
            for field in ("title", "artist"):
                value = track[field]
                if not isinstance(value, str) or not value.strip() or len(value) > 160 or "\0" in value:
                    raise ValueError
            duration = track["duration"]
            if type(duration) not in (float, int) or not math.isfinite(duration) or duration <= 0:
                raise ValueError
            if datetime.fromisoformat(track["created_at"]).utcoffset() is None:
                raise ValueError
            cover = track["cover"]
            if cover is not None and not re.fullmatch(r"[a-f0-9]{32}", cover):
                raise ValueError
            for key, _, limit in media_paths(track):
                name = f"media/{key}"
                item = archive.getinfo(name)
                if not 0 < item.file_size <= limit or item.flag_bits & 1:
                    raise ValueError
                expected.add(name)
        if expected != set(names):
            raise ValueError
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError, BadZipFile) as error:
        raise InvalidBackup("mochi-musicのバックアップZIPを選んでね。曲情報やファイルの形式を確認してね。") from error
    return tracks


def media_digest(source):
    digest = hashlib.sha256()
    while chunk := source.read(64 * 1024):
        digest.update(chunk)
    return digest.digest()


def restore_track(archive, catalog, media, track):
    if catalog.get(track["id"]):
        return False
    created = []
    with TemporaryDirectory() as directory:
        files = []
        try:
            for key, mime, limit in media_paths(track):
                path = Path(directory) / key
                with archive.open(f"media/{key}") as source, path.open("wb") as destination:
                    remaining = limit
                    while chunk := source.read(64 * 1024):
                        remaining -= len(chunk)
                        if remaining < 0:
                            raise InvalidBackup("ZIP内のファイルが大きすぎるよ。")
                        destination.write(chunk)
                if mime == "audio/mpeg":
                    if MP3(path).info.length <= 0:
                        raise InvalidBackup("再生できないMP3が含まれているよ。")
                else:
                    with Image.open(path, formats=["JPEG"]) as image:
                        if image.width * image.height > 16_000_000:
                            raise InvalidBackup("ジャケット画像が大きすぎるよ。")
                        image.load()
                files.append((key, path, mime))
        except (BadZipFile, RuntimeError, NotImplementedError, MutagenError, OSError, Image.DecompressionBombError) as error:
            raise InvalidBackup("ZIP内のMP3やジャケット画像を読み取れないよ。") from error

        with catalog.restore_slot(track["id"]) as db:
            if db is None or any(media.exists(key) for key, _, _ in files):
                return False
            matches = db.execute(catalog.sql("SELECT id FROM tracks WHERE title = ? AND artist = ?"),
                                 (track["title"], track["artist"])).fetchall()
            if matches:
                with files[0][1].open("rb") as source:
                    incoming = media_digest(source)
                for match in matches:
                    with media.open_read(f"{match['id']}.mp3") as source:
                        if media_digest(source) == incoming:
                            return False
            try:
                for key, path, mime in files:
                    media.put_new(key, path, mime)
                    created.append(key)
                db.execute(catalog.sql(
                    "INSERT INTO tracks (id,title,artist,duration,cover,created_at) VALUES (?,?,?,?,?,?)"
                ), tuple(track[field] for field in ("id", "title", "artist", "duration", "cover", "created_at")))
            except Exception as error:
                for key in created:
                    media.delete(key)
                if isinstance(error, FileExistsError):
                    return False
                raise
    return True
