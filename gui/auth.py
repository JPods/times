"""
mesh_mobility.gui.auth
======================
Email-code sign-in and the visitor's own profile (kept by gui/profiles.py).

Guest access: browse library, view networks, run simulations.
Authenticated access: draw, build, save, clone, Noelle proposals.

Who a visitor is comes only from a session made by a verified email code. It is never taken
from a network address or a request header: behind a tunnel or proxy every visitor arrives
from 127.0.0.1, and a visitor can send any header.

Desktop convenience, off by default: MM_LOCAL_USER=<email> signs in the person at this
machine's own browser (see _local_user). Never set it on a server.
"""

import logging
import os
import secrets
import threading
import time
from functools import wraps

from flask import Blueprint, g, jsonify, request

from mesh_mobility.gui import profiles

logger = logging.getLogger(__name__)

auth = Blueprint("auth", __name__)

# Headers that a proxy or tunnel adds. A request that carries one did not start on this machine.
PROXY_HEADERS = {"forwarded", "via", "x-real-ip", "true-client-ip", "cdn-loop"}
PROXY_HEADER_PREFIXES = ("cf-", "x-forwarded-")

# Superusers — can save to library, publish networks, manage data
SUPERUSER_EMAILS = {
    "bill@jpods.com",
    "bill.james@jpods.com",
    "claude@jpods.com",
    "meshmobility@jpods.com",
}

# Only gate endpoints that persist to disk or external systems.
# In-memory editing (place stations, draw guideways, build) is free for guests.
SAVE_PREFIXES = (
    "/api/network/save",              # save .jpd to disk
    "/api/network/save_drawn_lines",  # save corridor lines to disk
    "/api/network/clone",             # clone from library to disk
)


def _local_user():
    """The MM_LOCAL_USER email, only for a browser on this same machine. Otherwise None.

    All must hold: the setting is on, the connection is from this machine, the address
    typed in the browser is this machine's, and no proxy or tunnel handled the request.
    """
    email = os.environ.get("MM_LOCAL_USER", "").strip().lower()
    if not email:
        return None
    if request.remote_addr not in ("127.0.0.1", "::1"):
        return None
    if request.host.lower().rsplit(":", 1)[0] not in ("localhost", "127.0.0.1", "[::1]"):
        return None
    for name in request.headers.keys():
        name = name.lower()
        if name in PROXY_HEADERS or name.startswith(PROXY_HEADER_PREFIXES):
            return None
    return email


def get_current_user():
    """Return the signed-in user's email: a verified session, or the desktop setting."""
    from flask import session
    email = session.get("verified_email")
    if email and profiles.is_open(email, session.get("account")):
        return email
    return _local_user()


def is_superuser(email=None):
    """Check if user is a superuser. Superusers can save to library and publish networks."""
    email = email or get_current_user()
    if not email:
        return False
    return email.lower() in SUPERUSER_EMAILS


def auth_required(f):
    """Decorator: reject requests without a verified email."""
    @wraps(f)
    def decorated(*args, **kwargs):
        email = get_current_user()
        if not email:
            return jsonify({
                "error": "Authentication required",
                "detail": "Please verify your email to use this feature.",
            }), 401
        g.user_email = email
        return f(*args, **kwargs)
    return decorated


def superuser_required(f):
    """Decorator: reject requests from non-superusers."""
    @wraps(f)
    def decorated(*args, **kwargs):
        email = get_current_user()
        if not email or not is_superuser(email):
            return jsonify({
                "error": "Superuser access required",
                "detail": "Only superusers can save to the library.",
            }), 403
        g.user_email = email
        return f(*args, **kwargs)
    return decorated


@auth.before_app_request
def _inject_user():
    """Set g.user_email on every request. Keep session permanent."""
    from flask import session
    email = session.get("verified_email")
    if email and not profiles.is_open(email, session.get("account")):
        session.clear()           # the account was deleted: keep nothing of it here
    elif email:
        session.permanent = True  # refresh 30-day expiry on every visit
    g.user_email = get_current_user()


@auth.before_app_request
def _check_write_auth():
    """Refuse unauthenticated write requests before they run."""
    if request.method in ("POST", "PUT"):
        path = request.path
        if any(path.startswith(p) for p in SAVE_PREFIXES):
            if not g.get("user_email"):
                return jsonify({
                    "error": "Authentication required",
                    "detail": "Please verify your email to save networks.",
                }), 401
    return None


# --- Auth API endpoints ---

@auth.get("/api/auth/status")
def auth_status():
    """Return current auth state for the client."""
    email = get_current_user()
    if not email:
        return jsonify({"authenticated": False})

    profile = profiles.get(email)
    return jsonify({
        "authenticated": True,
        "email": email,
        "name": profiles.full_name(profile),
        "needs_profile": profiles.needs_profile(profile),
        "is_superuser": is_superuser(email),
        "config": profile["config"],
    })


def _account():
    """The account mark of a verified session; None for the desktop setting, which has no account."""
    from flask import session
    return session.get("account") if session.get("verified_email") else None


@auth.post("/api/auth/profile")
def save_profile():
    """Save the signed-in visitor's own profile."""
    email = get_current_user()
    if not email:
        return jsonify({"error": "Not authenticated"}), 401
    try:
        profiles.save(email, request.json or {}, _account())
    except profiles.Gone:
        return jsonify({"error": "Not authenticated"}), 401
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify({"ok": True})


@auth.post("/api/auth/config")
def save_config():
    """Save the signed-in visitor's own settings (last city, overlays)."""
    email = get_current_user()
    if not email:
        return jsonify({"error": "Not authenticated"}), 401
    try:
        profile = profiles.save_config(email, request.json or {}, _account())
    except profiles.Gone:
        return jsonify({"error": "Not authenticated"}), 401
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify({"ok": True, "config": profile["config"]})


@auth.post("/api/auth/delete_account")
def delete_account():
    """Delete the signed-in visitor's own account: the profile file, and with it every sign-in."""
    from flask import session
    email = get_current_user()
    if not email:
        return jsonify({"error": "Not authenticated"}), 401
    data = request.json
    if not isinstance(data, dict) or data.get("confirm") is not True:
        return jsonify({"error": "Confirm the deletion"}), 400
    profiles.delete(email)
    _pending_codes.pop(email, None)
    session.clear()
    logger.info("An account was deleted by its owner")       # no personal details
    return jsonify({"ok": True})


# --- Email verification ---

_pending_codes = {}  # email → [code, timestamp, wrong tries]
_codes_lock = threading.Lock()
CODE_EXPIRY = 600    # 10 minutes
CODE_TRIES = 5       # wrong tries before a code is dropped

@auth.post("/api/auth/send_code")
def send_verification_code():
    """Send a 6-digit verification code to the provided email."""
    data = request.json or {}
    email = (data.get("email") or "").strip().lower()
    if not email or "@" not in email:
        return jsonify({"error": "Valid email required"}), 400

    code = str(100000 + secrets.randbelow(900000))
    _pending_codes[email] = [code, time.time(), 0]

    # Send via SMTP (Gmail or any provider)
    try:
        import smtplib
        from email.mime.text import MIMEText
        smtp_host = os.environ.get("SMTP_HOST", "localhost")
        smtp_port = int(os.environ.get("SMTP_PORT", "587"))
        smtp_user = os.environ.get("SMTP_USER", "")
        smtp_pass = os.environ.get("SMTP_PASS", "")
        smtp_from = os.environ.get("SMTP_FROM", "noreply@meshmobility.com")
        msg = MIMEText(
            f"Your MeshMobility verification code is: {code}\n\n"
            f"Enter this code in MeshMobility to save your network designs.\n"
            f"This code expires in 10 minutes.\n\n"
            f"MeshMobility — meshmobility.com\n"
            f"JPods — Building the Physical Internet",
            "plain"
        )
        msg["Subject"] = f"MeshMobility verification code: {code}"
        msg["From"] = smtp_from
        msg["To"] = email
        with smtplib.SMTP(smtp_host, smtp_port, timeout=10) as s:
            s.starttls()
            if smtp_user and smtp_pass:
                s.login(smtp_user, smtp_pass)
            s.send_message(msg)
        logger.info("Verification code sent")
    except Exception as e:
        # Neither the code nor the address: whoever reads the log must not be able to sign in with it.
        # On a machine without mail, MM_LOCAL_USER signs in its own user.
        _pending_codes.pop(email, None)
        logger.error("A sign-in code could not be mailed: %s %s", type(e).__name__, getattr(e, "smtp_code", ""))
        return jsonify({"error": "We could not send the code by email. Please try again later."}), 503

    return jsonify({"ok": True})


@auth.post("/api/auth/verify_code")
def verify_code():
    """Verify the 6-digit code and establish session."""
    from flask import session
    data = request.json or {}
    email = (data.get("email") or "").strip().lower()
    code = (data.get("code") or "").strip()

    if not email or not code:
        return jsonify({"error": "Email and code required"}), 400

    with _codes_lock:
        pending = _pending_codes.get(email)
        if not pending:
            return jsonify({"error": "No code pending for this email. Request a new one."}), 400
        stored_code, timestamp, _ = pending
        if time.time() - timestamp > CODE_EXPIRY:
            del _pending_codes[email]
            return jsonify({"error": "Code expired. Request a new one."}), 400
        if not secrets.compare_digest(code.encode(), stored_code.encode()):
            pending[2] += 1
            if pending[2] >= CODE_TRIES:
                del _pending_codes[email]
                return jsonify({"error": "Too many wrong codes. Request a new one."}), 400
            return jsonify({"error": "Wrong code. Try again."}), 400
        del _pending_codes[email]

    # Success — establish session
    profile = profiles.sign_in(email)
    session["verified_email"] = email
    session["account"] = profile["account"]
    session.permanent = True

    logger.info("Email verified")
    return jsonify({
        "ok": True,
        "authenticated": True,
        "email": email,
        "needs_profile": profiles.needs_profile(profile),
    })
