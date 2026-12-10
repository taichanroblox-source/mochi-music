import json
from io import BytesIO
from unittest.mock import Mock
from zipfile import ZipFile

from PIL import Image

from app import create_app
from storage import SupabaseMedia
from test_app import MP3_BYTES, login, upload


def restore(client, csrf, payload):
    response = client.post("/admin/restore", data=payload, content_type="application/zip",
                           headers={"X-CSRF-Token": csrf})
    assert response.mimetype == "application/x-ndjson"
    return [json.loads(line) for line in response.data.splitlines()]


def test_backup_round_trip_without_replacing_existing_tracks(tmp_path):
    from werkzeug.security import generate_password_hash

    def new_client(folder):
        return create_app({
            "TESTING": True,
            "SECRET_KEY": "test",
            "DATA_DIR": tmp_path / folder,
            "ADMIN_PASSWORD_HASH": generate_password_hash("test-password", method="pbkdf2:sha256"),
        }).test_client()

    source = new_client("source")
    assert source.post("/admin/backup").location == "/admin/login"
    assert source.post("/admin/restore").location == "/admin/login"
    csrf = login(source)
    assert "バックアップ・復元" in source.get("/admin").get_data(as_text=True)
    assert source.post("/admin/backup").status_code == 400
    image = BytesIO()
    Image.new("RGB", (20, 20), "orange").save(image, "JPEG")
    image.seek(0)
    assert source.post("/admin/tracks", data={
        "csrf": csrf, "title": "もち", "artist": "test", "rights": "yes",
        "audio": (BytesIO(MP3_BYTES), "source.mp3"), "cover": (image, "cover.jpg"),
    }).status_code == 303
    original = source.get("/api/tracks").json[0]
    track_url = f"/media/{original['id']}"
    cover = source.get(track_url + "/cover").data
    export = source.post("/admin/backup", data={"csrf": csrf})
    payload = export.data
    assert export.mimetype == "application/zip"
    assert int(export.headers["Content-Length"]) == len(payload)
    with ZipFile(BytesIO(payload)) as archive:
        assert archive.testzip() is None
        assert json.loads(archive.read("manifest.json"))["tracks"] == [original]

    destination = new_client("destination")
    csrf = login(destination)
    assert upload(destination, csrf).status_code == 303
    other = destination.get("/api/tracks").json[0]
    events = restore(destination, csrf, payload)
    assert [(event["processed"], event["total"]) for event in events] == [(0, 1), (1, 1), (1, 1)]
    assert events[-1]["done"] and events[-1]["restored"] == 1
    assert destination.get(track_url + "/audio").data == MP3_BYTES
    assert destination.get(track_url + "/cover").data == cover
    assert {track["id"]: track for track in destination.get("/api/tracks").json} == {
        original["id"]: original, other["id"]: other,
    }

    assert destination.post(f"/admin/tracks/{original['id']}/edit", data={
        "csrf": csrf, "title": "現在の曲名", "artist": original["artist"],
    }).status_code == 303
    assert restore(destination, csrf, payload)[-1]["skipped"] == 1
    assert next(track for track in destination.get("/api/tracks").json if track["id"] == original["id"])["title"] == "現在の曲名"
    assert destination.get(track_url + "/cover").data == cover

    orphan = new_client("orphan")
    orphan_csrf = login(orphan)
    existing = tmp_path / "orphan" / "media" / f"{original['id']}.mp3"
    existing.write_bytes(b"keep existing storage bytes")
    assert restore(orphan, orphan_csrf, payload)[-1]["skipped"] == 1
    assert existing.read_bytes() == b"keep existing storage bytes"
    assert orphan.get("/api/tracks").json == []

    duplicate = new_client("duplicate")
    duplicate_csrf = login(duplicate)
    assert duplicate.post("/admin/tracks", data={
        "csrf": duplicate_csrf, "title": original["title"], "artist": original["artist"],
        "rights": "yes", "audio": (BytesIO(MP3_BYTES), "duplicate.mp3"),
    }).status_code == 303
    assert restore(duplicate, duplicate_csrf, payload)[-1]["skipped"] == 1
    assert len(duplicate.get("/api/tracks").json) == 1
    assert restore(duplicate, duplicate_csrf, b"not a zip")[-1]["error"]
    assert len(duplicate.get("/api/tracks").json) == 1


def test_supabase_restore_upload_is_conditional(tmp_path):
    path = tmp_path / "song.mp3"
    path.write_bytes(MP3_BYTES)
    media = object.__new__(SupabaseMedia)
    media.bucket = "fixture"
    media.client = Mock()
    media.put_new("song.mp3", path, "audio/mpeg")
    assert media.client.put_object.call_args.kwargs["IfNoneMatch"] == "*"
