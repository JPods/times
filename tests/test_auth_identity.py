"""
Who a request is taken to be. Identity comes from a verified session, or from the
MM_LOCAL_USER desktop setting; never from an address or a header.

  python -m pytest mesh_mobility/tests/test_auth_identity.py -v
"""
import time

import pytest

from mesh_mobility.gui import auth as auth_mod
from mesh_mobility.gui import network_io, state
from mesh_mobility.gui.app import app

OWNER = "bill@jpods.com"
LOCAL = {"base_url": "http://localhost:5050", "environ_base": {"REMOTE_ADDR": "127.0.0.1"}}
SITE = {"base_url": "http://meshmobility.com", "environ_base": {"REMOTE_ADDR": "127.0.0.1"}}
TUNNEL_HEADERS = {"CF-Connecting-IP": "203.0.113.9", "CF-Ray": "test", "CDN-Loop": "cloudflare",
                  "X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https"}


@pytest.fixture
def client(monkeypatch, tmp_path):
    """A browser with no cookies. Profiles, the library and the logs are stand-ins."""
    monkeypatch.delenv("MM_LOCAL_USER", raising=False)
    monkeypatch.setenv("MM_PROFILE_DIR", str(tmp_path / "profiles"))
    auth_mod._pending_codes.clear()
    monkeypatch.setattr(network_io, "_maps_dir", lambda: str(tmp_path / "library"))
    monkeypatch.setattr(network_io, "_rt_dir", str(tmp_path))
    monkeypatch.setattr(network_io, "_NOELLE_LOG_DIR", str(tmp_path / "noelle"))
    monkeypatch.setattr(state, "_NOELLE_LOG_DIR", str(tmp_path / "noelle"))
    return app.test_client()


def status(client, where, headers=None):
    return client.get("/api/auth/status", headers=headers, **where).get_json()


def save(client, where, headers=None):
    client.post("/api/network/new", json={"network_id": "t"}, headers=headers, **where)
    return client.post("/api/network/save", json={"filename": "t.jpd"}, headers=headers, **where)


def sign_in(client, email, where, headers=None):
    auth_mod._pending_codes[email] = ["123456", time.time(), 0]
    return client.post("/api/auth/verify_code", json={"email": email, "code": "123456"},
                       headers=headers, **where)


def assert_nobody(client, tmp_path, where, headers=None):
    assert status(client, where, headers) == {"authenticated": False}
    assert save(client, where, headers).status_code == 401
    assert client.post("/api/network/save_drawn_lines", json={"lines": []},
                       headers=headers, **where).status_code == 401
    for path in ("/api/auth/profile", "/api/auth/config"):
        assert client.post(path, json={}, headers=headers, **where).status_code == 401
    assert not (tmp_path / "library").exists()
    assert not (tmp_path / "drawn_lines").exists()


def test_anonymous_through_the_tunnel(client, tmp_path):
    assert_nobody(client, tmp_path, SITE, TUNNEL_HEADERS)


def test_anonymous_from_this_machine_without_proxy_headers(client, tmp_path):
    assert_nobody(client, tmp_path, SITE)
    assert_nobody(client, tmp_path, LOCAL)


def test_a_header_gives_no_identity(client, tmp_path):
    claim = {"Cf-Access-Authenticated-User-Email": OWNER}
    assert_nobody(client, tmp_path, SITE, {**TUNNEL_HEADERS, **claim})
    assert_nobody(client, tmp_path, LOCAL, claim)


def test_real_sign_in_through_the_tunnel(client, tmp_path):
    assert sign_in(client, OWNER, SITE, TUNNEL_HEADERS).status_code == 200
    seen = status(client, SITE, TUNNEL_HEADERS)
    assert (seen["email"], seen["is_superuser"]) == (OWNER, True)
    assert save(client, SITE, TUNNEL_HEADERS).status_code == 200
    assert (tmp_path / "library" / "t.jpd").is_file()


def test_ordinary_sign_in_is_not_superuser(client, tmp_path):
    assert sign_in(client, "visitor@example.com", SITE, TUNNEL_HEADERS).status_code == 200
    assert status(client, SITE, TUNNEL_HEADERS)["is_superuser"] is False
    assert save(client, SITE, TUNNEL_HEADERS).status_code == 403
    assert not (tmp_path / "library").exists()


def test_wrong_code_gives_no_session(client):
    auth_mod._pending_codes[OWNER] = ["123456", time.time(), 0]
    r = client.post("/api/auth/verify_code", json={"email": OWNER, "code": "000000"}, **SITE)
    assert r.status_code == 400
    assert status(client, SITE) == {"authenticated": False}


def test_five_wrong_codes_end_the_code(client):
    auth_mod._pending_codes[OWNER] = ["123456", time.time(), 0]
    answer = lambda code: client.post("/api/auth/verify_code", json={"email": OWNER, "code": code}, **SITE)
    said = [answer("000000").get_json()["error"] for _ in range(5)]
    assert said[:4] == ["Wrong code. Try again."] * 4 and said[4].startswith("Too many")
    assert answer("123456").status_code == 400                       # the right one comes too late
    assert status(client, SITE) == {"authenticated": False}
    auth_mod._pending_codes[OWNER] = ["123456", time.time(), 4]      # four wrong ones still leave one
    assert answer("123456").status_code == 200


def test_desktop_setting_signs_in_this_machine_only(client, tmp_path, monkeypatch):
    monkeypatch.setenv("MM_LOCAL_USER", OWNER)
    assert status(client, LOCAL)["email"] == OWNER
    assert save(client, LOCAL).status_code == 200
    assert (tmp_path / "library" / "t.jpd").is_file()
    # The same setting left on by mistake on a server still gives a visitor nothing.
    visitor = app.test_client()
    assert status(visitor, SITE, TUNNEL_HEADERS) == {"authenticated": False}
    assert status(visitor, SITE) == {"authenticated": False}
    assert status(visitor, LOCAL, {"X-Forwarded-For": "203.0.113.9"}) == {"authenticated": False}
    other = {**LOCAL, "environ_base": {"REMOTE_ADDR": "192.168.1.50"}}
    assert status(visitor, other) == {"authenticated": False}


def test_when_mail_fails_the_visitor_is_told_and_no_code_is_kept_or_logged(client, caplog, monkeypatch):
    import smtplib
    codes = []

    class NoMail:
        def __init__(self, *a, **k):
            codes.append(auth_mod._pending_codes["ann@example.com"][0])
            raise smtplib.SMTPAuthenticationError(535, b"refused for ann@example.com")
    monkeypatch.setattr(smtplib, "SMTP", NoMail)
    caplog.set_level("DEBUG")
    r = client.post("/api/auth/send_code", json={"email": "ann@example.com"}, headers=TUNNEL_HEADERS, **SITE)
    assert r.status_code == 503 and set(r.get_json()) == {"error"}
    assert "could not be mailed: SMTPAuthenticationError 535" in caplog.text
    assert codes[0] not in caplog.text + r.get_data(as_text=True) and "ann@" not in caplog.text
    assert auth_mod._pending_codes == {}
