from io import BytesIO
from unittest.mock import Mock

import pytest
from botocore.response import StreamingBody
from werkzeug.security import generate_password_hash

from app import create_app
from storage import SupabaseMedia

# MPEG-1 Layer III, 128 kbps, 44.1 kHz frames with silent main data.
MP3_BYTES = (bytes.fromhex("fffb9064") + bytes(413)) * 50


@pytest.fixture
def app(tmp_path):
    return create_app({
        "TESTING": True,
        "SECRET_KEY": "testing-only",
        "DATA_DIR": tmp_path,
        "ADMIN_PASSWORD_HASH": generate_password_hash("test-password", method="pbkdf2:sha256"),
    })


@pytest.fixture
def client(app):
    return app.test_client()


def token(client):
    with client.session_transaction() as session:
        return session["csrf"]


def login(client):
    assert client.get("/admin/login").status_code == 200
    assert client.post("/admin/login", data={
        "csrf": token(client), "password": "test-password",
    }).status_code == 302
    client.get("/admin")
    return token(client)


def upload(client, csrf, *, audio=MP3_BYTES, rights="yes"):
    return client.post("/admin/tracks", data={
        "csrf": csrf,
        "title": "おもちの朝",
        "artist": "mochi",
        "rights": rights,
        "audio": (BytesIO(audio), "example.mp3"),
    })


def test_public_shell(client):
    assert "mochi-music" in client.get("/").get_data(as_text=True)
    assert client.get("/api/tracks").json == []
    assert client.get("/sw.js").status_code == 200
    for size in (192, 512):
        assert client.get(f"/static/icon-{size}.png").mimetype == "image/png"


def test_catalog_etag_changes_when_track_metadata_changes(client):
    csrf = login(client)
    assert upload(client, csrf).status_code == 303
    first = client.get("/api/tracks")
    headers = {"If-None-Match": first.headers["ETag"]}
    assert client.get("/api/tracks", headers=headers).status_code == 304

    track_id = first.json[0]["id"]
    updated = client.post(f"/admin/tracks/{track_id}/edit", data={
        "csrf": csrf, "title": "新しい曲名", "artist": "mochi",
    })
    assert updated.status_code == 303
    second = client.get("/api/tracks", headers=headers)
    assert second.status_code == 200
    assert second.json[0]["title"] == "新しい曲名"
    assert second.headers["ETag"] != headers["If-None-Match"]


def test_auth_and_csrf(client):
    assert client.post("/admin/tracks").location == "/admin/login"
    login_page = client.get("/admin/login")
    assert login_page.headers["Cache-Control"] == "no-store"
    assert client.post("/admin/login", data={"password": "test-password"}).status_code == 400
    assert client.post("/admin/login", data={"csrf": token(client), "password": "wrong"}).status_code == 401
    csrf = login(client)
    assert client.post("/admin/tracks", data={"csrf": "wrong"}).status_code == 400
    assert client.post("/admin/logout", data={"csrf": csrf}).status_code == 302
    assert client.get("/admin").location == "/admin/login"


def test_upload_requires_mp3_and_rights(client):
    csrf = login(client)
    assert upload(client, csrf, audio=b"not mp3").status_code == 400
    assert upload(client, csrf, rights="no").status_code == 400
    assert client.get("/api/tracks").json == []


def test_catalog_media_edit_and_delete(client):
    csrf = login(client)
    assert upload(client, csrf).status_code == 303
    [track] = client.get("/api/tracks").json
    assert track["title"] == "おもちの朝"
    root = "/media/" + track["id"]
    assert client.get(root + "/audio").data == MP3_BYTES
    headers = client.head(root + "/audio").headers
    assert headers["Content-Length"] == str(len(MP3_BYTES))
    assert headers["Accept-Ranges"] == "bytes"
    for value, data in (("bytes=4-9", MP3_BYTES[4:10]), ("bytes=-4", MP3_BYTES[-4:])):
        partial = client.get(root + "/audio", headers={"Range": value})
        assert partial.status_code == 206
        assert partial.data == data
        assert partial.headers["Content-Range"].endswith(f"/{len(MP3_BYTES)}")
    unsatisfiable = client.get(root + "/audio", headers={"Range": "bytes=50000-"})
    assert unsatisfiable.status_code == 416
    assert unsatisfiable.headers["Content-Range"] == f"bytes */{len(MP3_BYTES)}"
    download = client.get(root + "/download")
    assert download.headers["Content-Disposition"].startswith("attachment;")
    assert "filename*=" in download.headers["Content-Disposition"]
    assert download.data == MP3_BYTES
    assert client.post(f"/admin/tracks/{track['id']}/edit", data={
        "csrf": csrf, "title": "夕方", "artist": "mochi",
    }).status_code == 303
    assert client.get("/api/tracks").json[0]["title"] == "夕方"
    assert client.post(f"/admin/tracks/{track['id']}/delete", data={"csrf": csrf}).status_code == 303
    assert client.get(root + "/audio").status_code == 404


def test_supabase_requests_only_the_requested_range(app):
    media = SupabaseMedia.__new__(SupabaseMedia)
    media.bucket = "private"
    media.client = Mock()
    media.client.head_object.return_value = {"ContentLength": 10, "ETag": '"one"'}
    media.client.get_object.return_value = {"Body": StreamingBody(BytesIO(b"789"), 3)}
    with app.test_request_context(headers={"Range": "bytes=-3"}):
        response = media.response("id.mp3", "audio/mpeg")
        assert response.status_code == 206
        assert response.headers["Content-Range"] == "bytes 7-9/10"
        assert response.get_data() == b"789"
        response.close()
    media.client.get_object.assert_called_once_with(Bucket="private", Key="id.mp3", Range="bytes=7-9")
    with app.test_request_context(method="HEAD"):
        response = media.response("id.mp3", "audio/mpeg")
        assert response.headers["Content-Length"] == "10"
    assert media.client.get_object.call_count == 1


def test_supabase_client_configuration(tmp_path):
    config = {
        "DATA_DIR": tmp_path,
        "SUPABASE_S3_ENDPOINT": "https://example.storage.supabase.co/storage/v1/s3",
        "SUPABASE_S3_REGION": "ap-northeast-1",
        "SUPABASE_STORAGE_BUCKET": "private",
        "SUPABASE_S3_ACCESS_KEY_ID": "test-key",
        "SUPABASE_S3_SECRET_ACCESS_KEY": "test-secret",
    }
    media = SupabaseMedia(config)
    assert media.bucket == "private"
    assert media.client.meta.endpoint_url == config["SUPABASE_S3_ENDPOINT"]
    assert media.client.meta.region_name == "ap-northeast-1"
    assert media.client.meta.config.s3["addressing_style"] == "path"
    assert media.client.meta.config.request_checksum_calculation == "when_required"
    assert create_app(config).test_client().get("/api/tracks").json == []
    del config["SUPABASE_S3_REGION"]
    with pytest.raises(RuntimeError, match="SUPABASE_S3_REGION"):
        create_app(config)


def test_playback_signature_is_scoped_to_existing_audio(app, monkeypatch):
    from urllib.parse import parse_qs, urlsplit

    config = {
        "DATA_DIR": app.config["DATA_DIR"],
        "TESTING": True,
        "SECRET_KEY": app.config["SECRET_KEY"],
        "ADMIN_PASSWORD_HASH": app.config["ADMIN_PASSWORD_HASH"],
        "SUPABASE_S3_ENDPOINT": "https://example.storage.supabase.co/storage/v1/s3",
        "SUPABASE_S3_REGION": "ap-northeast-1",
        "SUPABASE_STORAGE_BUCKET": "private",
        "SUPABASE_S3_ACCESS_KEY_ID": "test-key",
        "SUPABASE_S3_SECRET_ACCESS_KEY": "test-secret",
    }

    # Keep the catalog and uploaded bytes local while exercising real URL signing.
    monkeypatch.setattr(SupabaseMedia, "put", lambda *args: None)
    with create_app(config).test_client() as client:
        assert upload(client, login(client)).status_code == 303
        [track] = client.get("/api/tracks").json
        assert "url" not in track
        assert "connect-src 'self' https://example.storage.supabase.co" in (
            client.get("/sw.js").headers["Content-Security-Policy"]
        )
        root = "/media/" + track["id"]
        response = client.get(root + "/audio?delivery=direct")
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        assert response.json["expires_in"] == 300
        url = urlsplit(response.json["url"])
        query = parse_qs(url.query)
        assert url.scheme == "https"
        assert url.path == "/storage/v1/s3/private/" + track["id"] + ".mp3"
        assert query["X-Amz-Expires"] == ["300"]
        assert "X-Amz-Signature" in query
        assert "test-secret" not in response.json["url"]
        assert client.get("/media/00000000-0000-0000-0000-000000000000/audio?delivery=direct").status_code == 404


@pytest.mark.parametrize(("range_header", "content_range", "expected_status"), [
    (None, None, 200),
    ("bytes=0-", "bytes 0-9/10", 206),
    ("bytes=0-9", "bytes 0-9/10", 206),
])
def test_supabase_playback_streams_with_one_storage_request(app, range_header, content_range, expected_status):
    media = SupabaseMedia.__new__(SupabaseMedia)
    media.bucket = "private"
    media.client = Mock()
    data = {"Body": StreamingBody(BytesIO(b"0123456789"), 10), "ContentLength": 10, "ETag": '"one"'}
    params = {"Bucket": "private", "Key": "id.mp3"}
    headers = {}
    if range_header:
        headers["Range"] = range_header
        params["Range"] = range_header
        data["ContentRange"] = content_range
    media.client.get_object.return_value = data

    with app.test_request_context(headers=headers):
        response = media.response("id.mp3", "audio/mpeg")
        assert response.status_code == expected_status
        assert response.headers.get("Content-Range") == content_range
        assert response.headers["Content-Length"] == "10"
        assert response.get_data() == b"0123456789"
        response.close()

    media.client.get_object.assert_called_once_with(**params)
    media.client.head_object.assert_not_called()


def test_supabase_invalid_range_reports_object_length(app):
    from botocore.exceptions import ClientError

    media = SupabaseMedia.__new__(SupabaseMedia)
    media.bucket = "private"
    media.client = Mock()
    media.client.get_object.side_effect = ClientError({"Error": {"Code": "InvalidRange"}}, "GetObject")
    media.client.head_object.return_value = {"ContentLength": 10, "ETag": '"one"'}
    with app.test_request_context(headers={"Range": "bytes=20-"}):
        response = media.response("id.mp3", "audio/mpeg")
        assert response.status_code == 416
        assert response.headers["Content-Range"] == "bytes */10"
    media.client.get_object.assert_called_once_with(Bucket="private", Key="id.mp3", Range="bytes=20-")
    media.client.head_object.assert_called_once_with(Bucket="private", Key="id.mp3")
