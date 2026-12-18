"""
A visitor's profile: kept by MeshMobility, private on disk, and only the visitor's own.

  python -m pytest mesh_mobility/tests/test_profiles.py -v
"""
import json
import os
import stat

import pytest

from mesh_mobility.gui import network_io, profiles
from mesh_mobility.gui.app import app
from mesh_mobility.tests.test_auth_identity import SITE, TUNNEL_HEADERS, client, sign_in, status  # noqa: F401

ANN, BEN = "ann@example.com", "ben@example.com"
FORM = {"name_first": " Ann ", "name_last": "Lee", "organization": "City", "city_region": "Tulsa, OK", "interest": "x"}


def post(c, path, body):
    return c.post(path, json=body, headers=TUNNEL_HEADERS, **SITE)


def test_a_profile_is_saved_and_read_back(client):
    assert sign_in(client, ANN, SITE, TUNNEL_HEADERS).get_json()["needs_profile"] is True
    assert post(client, "/api/auth/profile", FORM).get_json() == {"ok": True}
    assert post(client, "/api/auth/config", {"last_city": "Tulsa"}).status_code == 200
    assert post(client, "/api/auth/config", {"overlays": ["a"]}).status_code == 200
    seen = status(client, SITE, TUNNEL_HEADERS)
    assert (seen["name"], seen["needs_profile"]) == ("Ann Lee", False)
    assert seen["config"] == {"last_city": "Tulsa", "overlays": ["a"]}
    assert profiles.get(ANN)["city_region"] == "Tulsa, OK"
    assert profiles.get("ANN@Example.com")["name_first"] == "Ann"        # one person, however typed


def test_a_visitor_reaches_only_his_own(client):
    sign_in(client, ANN, SITE, TUNNEL_HEADERS)
    post(client, "/api/auth/profile", FORM)
    ben = app.test_client()
    sign_in(ben, BEN, SITE, TUNNEL_HEADERS)
    assert "Lee" not in json.dumps(status(ben, SITE, TUNNEL_HEADERS))
    # Naming another person in the request changes nothing of theirs.
    post(ben, "/api/auth/profile", {"name_first": "Ben", "email": ANN, "id": 1, "config": {"x": 1}})
    post(ben, "/api/auth/config", {"email": ANN})
    assert profiles.get(ANN)["name_first"] == "Ann" and profiles.get(ANN)["config"] == {}
    assert profiles.get(BEN)["name_first"] == "Ben" and profiles.get(BEN)["email"] == BEN
    assert ben.get(f"/api/auth/status?email={ANN}", headers=TUNNEL_HEADERS, **SITE).get_json()["email"] == BEN


def test_without_sign_in_nothing_is_read_or_written(client, tmp_path):
    assert post(client, "/api/auth/profile", FORM).status_code == 401
    assert post(client, "/api/auth/config", {"a": 1}).status_code == 401
    assert status(client, SITE, TUNNEL_HEADERS) == {"authenticated": False}
    assert not (tmp_path / "profiles").exists()


def test_the_files_are_private_and_out_of_reach_of_the_map_addresses(client, tmp_path):
    old = os.umask(0)
    try:
        profiles.save("../../x/y@example.com", FORM)
    finally:
        os.umask(old)
    folder = tmp_path / "profiles"
    files = list(folder.iterdir())
    assert len(files) == 1 and files[0].suffix == ".json" and len(files[0].stem) == 64
    assert stat.S_IMODE(folder.stat().st_mode) == 0o700 and stat.S_IMODE(files[0].stat().st_mode) == 0o600
    with pytest.raises(ValueError):
        network_io._validate_path("/opt/andi/data/meshmobility/profiles/a.json", "read")
    with pytest.raises(ValueError):
        network_io._validate_path("~/.meshmobility/profiles/a.json", "read")


def test_what_is_not_a_profile_is_refused_and_leaves_the_old_one(client, tmp_path):
    sign_in(client, ANN, SITE, TUNNEL_HEADERS)
    post(client, "/api/auth/profile", {**FORM, "interest": "y" * 9000})
    before = profiles.get(ANN)
    assert len(before["interest"]) == profiles.MAX_FIELD
    assert post(client, "/api/auth/config", {"a": "z" * 70000}).status_code == 400
    assert post(client, "/api/auth/config", ["a"]).status_code == 400
    assert post(client, "/api/auth/profile", ["a"]).status_code == 400
    assert profiles.get(ANN) == before and len(list((tmp_path / "profiles").iterdir())) == 1
