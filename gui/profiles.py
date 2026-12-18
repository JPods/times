"""
mesh_mobility.gui.profiles
==========================
Visitors' profiles: who they say they are and their settings. MeshMobility keeps them itself.

One JSON file per visitor in MM_PROFILE_DIR (default ~/.meshmobility/profiles), never in the
application's folder, where the map and library addresses read files. The folder is open to the
service's own account only (0700, files 0600). The file name is a hash of the email, so a name
typed by a visitor is never part of a path. Callers pass the email of the verified session.

Signing in writes a random "account" mark in the file and in the session, and a session counts only
while the two are the same. Deleting the file therefore ends every session of that visitor at once,
on every device, and an old session can never open an account made later with the same email.
"""

import hashlib
import json
import os
import secrets
import tempfile
import threading
from datetime import datetime, timezone

FIELDS = ("name_first", "name_last", "organization", "city_region", "interest")
MAX_FIELD = 500           # characters in one field
MAX_CONFIG = 64 * 1024    # bytes of settings for one visitor
_lock = threading.Lock()


def _dir():
    path = os.path.expanduser(os.environ.get("MM_PROFILE_DIR") or "~/.meshmobility/profiles")
    os.makedirs(path, mode=0o700, exist_ok=True)
    os.chmod(path, 0o700)
    return path


def _path(email):
    return os.path.join(_dir(), hashlib.sha256(email.strip().lower().encode()).hexdigest() + ".json")


def get(email):
    """The visitor's profile; an empty one when nothing was saved yet."""
    try:
        with open(_path(email), encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {"email": email, "config": {}}


class Gone(Exception):
    """The account of this session was deleted."""


def sign_in(email):
    """The visitor's profile after a sign-in; made now when there is none."""
    return _change(email, lambda p: p.setdefault("account", secrets.token_urlsafe(24)))


def is_open(email, account):
    """True while the account this session signed in to still exists."""
    mark = get(email).get("account")
    return bool(mark and account) and secrets.compare_digest(mark, account)


def delete(email):
    """Delete the visitor's own file. Nothing else."""
    with _lock:
        try:
            os.unlink(_path(email))
        except FileNotFoundError:
            pass


def _change(email, apply, account=None):
    """Read, change and replace the visitor's file in one step. With the account of a session, only
    while that account exists: a save that arrives during a deletion must not bring the file back."""
    with _lock:
        profile = get(email)
        if account is not None and profile.get("account") != account:
            raise Gone()
        apply(profile)
        profile["dt_modified"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        fd, temp = tempfile.mkstemp(dir=_dir(), suffix=".new")     # made with 0600
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(profile, f, ensure_ascii=False)
            os.replace(temp, _path(email))
        except BaseException:
            os.unlink(temp)
            raise
        return profile


def save(email, data, account=None):
    """Save the fields of the profile form. Anything else in data is ignored."""
    if not isinstance(data, dict):
        raise ValueError("A profile must be a list of names and values")
    fields = {k: str(data.get(k) or "").strip()[:MAX_FIELD] for k in FIELDS}
    return _change(email, lambda p: p.update(fields), account)


def save_config(email, new, account=None):
    """Merge settings into the visitor's own. ValueError when they are not settings, or too large."""
    if not isinstance(new, dict):
        raise ValueError("Settings must be a list of names and values")

    def apply(p):
        config = {**p.get("config", {}), **new}
        if len(json.dumps(config).encode()) > MAX_CONFIG:
            raise ValueError("Too many settings")
        p["config"] = config
    return _change(email, apply, account)


def needs_profile(profile):
    return not profile.get("name_first")


def full_name(profile):
    return f"{profile.get('name_first', '')} {profile.get('name_last', '')}".strip()
