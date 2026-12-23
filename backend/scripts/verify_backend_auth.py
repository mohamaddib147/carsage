"""Live backend-authentication re-test (CAR-24) — needs the API running.

Against the RUNNING FastAPI backend (http://localhost:8000), checks that every
route except /health refuses callers without a valid Supabase session:
  - no / malformed / wrong-scheme Authorization headers,
  - forged tokens (alg=none, wrong secret, service-role claim, expired),
  - the public anon key used as a user token,
  - an access token reused after sign-out, and a deleted user's token,
  - a refresh token exchanged after sign-out (asked of Supabase Auth directly:
    this is what proves that logging out ends the session on the server),
  - and that no other route answers without credentials.
Uses two throwaway users, always deleted. Exit code is 1 on any problem.

Run from the backend folder, with the server started (uvicorn app.main:app):

    .venv/Scripts/python scripts/verify_backend_auth.py
"""
import base64
import hashlib
import hmac
import json
import re
import sys
import time
import uuid

import httpx

sys.path.insert(0, ".")
from app.config import SUPABASE_URL as URL  # noqa: E402

SERVICE = re.search(r"^SUPABASE_SERVICE_KEY=(.*)$", open(".env", encoding="utf-8").read(), re.M).group(1).strip().strip('"')
ANON = re.search(r"^VITE_SUPABASE_ANON_KEY=(.*)$", open("../frontend/.env", encoding="utf-8").read(), re.M).group(1).strip().strip('"')
BASE = "http://localhost:8000"
ADMIN = {"apikey": SERVICE, "Authorization": f"Bearer {SERVICE}", "Content-Type": "application/json"}


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def forge(header, payload, secret=None):
    h, p = b64(json.dumps(header).encode()), b64(json.dumps(payload).encode())
    sig = b64(hmac.new(secret.encode(), f"{h}.{p}".encode(), hashlib.sha256).digest()) if secret else ""
    return f"{h}.{p}.{sig}"


created = []  # ids of every throwaway user, recorded as soon as it exists so cleanup never misses one


def make_user():
    """Creates a confirmed throwaway user and logs it in. Returns (user id, access token, refresh token)."""
    email = f"car24-qa-{uuid.uuid4().hex[:8]}@example.com"
    pw = f"Qa-{uuid.uuid4().hex}-x1"
    uid = httpx.post(f"{URL}/auth/v1/admin/users", headers=ADMIN, json={"email": email, "password": pw, "email_confirm": True}, timeout=30).json()["id"]
    created.append(uid)
    s = httpx.post(f"{URL}/auth/v1/token?grant_type=password", headers={"apikey": ANON}, json={"email": email, "password": pw}, timeout=30).json()
    return uid, s["access_token"], s.get("refresh_token")


def error_code(r):
    """Returns the error code of a refused auth reply, or None. Never the body itself: it can hold tokens."""
    try:
        return r.json().get("error_code")
    except ValueError:
        return None


def check(label, r, want, codes=None):
    """Prints and returns whether an auth reply has a wanted status and, if `codes` is given, one of those error codes."""
    ok = r.status_code in want and (codes is None or error_code(r) in codes)
    wanted = f"   wanted {want}" + (f" with code {codes}" if codes else "")
    print(f"  {'PASS' if ok else '** FAIL **'}  [{r.status_code}, code {error_code(r)}] {label}" + ("" if ok else wanted))
    return ok


def exchange(refresh_token):
    """Asks Supabase Auth to swap a refresh token for a new session. Returns the response."""
    return httpx.post(f"{URL}/auth/v1/token?grant_type=refresh_token", headers={"apikey": ANON}, json={"refresh_token": refresh_token}, timeout=30)


def probe(label, token_header, want, method="POST", path="/ai-advisor/classify", body=None):
    headers = {"Content-Type": "application/json"}
    if token_header is not None:
        headers["Authorization"] = token_header
    r = httpx.request(method, BASE + path, headers=headers, json=body, timeout=60)
    ok = r.status_code in want
    print(f"  {'PASS' if ok else '** FAIL **'}  [{r.status_code}] {label}" + ("" if ok else f"   wanted {want}, body={r.text[:80]}"))
    return ok


fails = 0
try:
    uid, tok, refresh = make_user()
    body = {"car_id": str(uuid.uuid4()), "description": "squeaky brakes"}   # 404 (car not found) when authenticated: proves auth passed
    print("== JWT verification on /ai-advisor/classify (401 = rejected, 404 = authenticated but car not found) ==")
    now = int(time.time())
    real_payload = json.loads(base64.urlsafe_b64decode(tok.split(".")[1] + "=="))
    cases = [
        ("valid token (control: must get past auth)", f"Bearer {tok}", (404,)),
        ("no Authorization header", None, (401,)),
        ("empty header", "", (401,)),
        ("'Bearer' with no token", "Bearer", (401,)),
        ("wrong scheme (Basic)", f"Basic {tok}", (401,)),
        ("random garbage token", "Bearer not.a.jwt", (401,)),
        ("real token with the last char of the signature changed", f"Bearer {tok[:-2]}{'A' if tok[-2] != 'A' else 'B'}{tok[-1]}", (401,)),
        ("real payload, signature stripped", f"Bearer {'.'.join(tok.split('.')[:2])}.", (401,)),
        ("alg=none forged token for the real user", "Bearer " + forge({"alg": "none", "typ": "JWT"}, real_payload), (401,)),
        ("HS256 forged with a guessed secret ('secret')", "Bearer " + forge({"alg": "HS256", "typ": "JWT"}, real_payload, "secret"), (401,)),
        ("HS256 forged, claims to be the service role", "Bearer " + forge({"alg": "HS256", "typ": "JWT"}, {**real_payload, "role": "service_role"}, "secret"), (401,)),
        ("expired token (forged exp in the past)", "Bearer " + forge({"alg": "HS256", "typ": "JWT"}, {**real_payload, "exp": now - 3600}, "secret"), (401,)),
        ("the public ANON key used as a user token", f"Bearer {ANON}", (401,)),
    ]
    for label, header, want in cases:
        if not probe(label, header, want, body=body):
            fails += 1

    print("\n== Positive controls: a VALID session can still use every protected endpoint ==")
    good = {"Authorization": f"Bearer {tok}", "Content-Type": "application/json"}
    for label, method, path, payload in [
        ("fuel prices", "GET", "/trip-planner/fuel-prices", None),
        ("directions (real Google call)", "POST", "/trip-planner/directions", {"origin": "Beirut, Lebanon", "destination": "Byblos, Lebanon"}),
        ("spec suggestions (real lookups)", "GET", "/cars/spec-suggestions?make=Toyota&model=Camry&year=2016", None),
    ]:
        r = httpx.request(method, BASE + path, headers=good, json=payload, timeout=120)
        ok = r.status_code == 200
        print(f"  {'PASS' if ok else '** FAIL **'}  [{r.status_code}] {label} with a valid session")
        if not ok:
            fails += 1

    print("\n== Revoked sessions ==")
    # Control: the refresh token works before sign-out (and is replaced by a new one, used below).
    r = exchange(refresh)
    if check("refresh token BEFORE sign-out (control: must work)", r, (200,)):
        tok, refresh = r.json()["access_token"], r.json()["refresh_token"]
    else:
        fails += 1
    # Sign out exactly as the app does, then reuse the old refresh and access tokens.
    r = httpx.post(f"{URL}/auth/v1/logout?scope=global", headers={"apikey": ANON, "Authorization": f"Bearer {tok}"}, timeout=30)
    if not check("sign-out", r, (204,)):
        fails += 1
    if not check("refresh token exchanged AFTER the user signed out", exchange(refresh), (400, 401, 403), ("refresh_token_not_found", "session_not_found")):
        fails += 1
    if not probe("token reused AFTER the user signed out", f"Bearer {tok}", (401, 404), body=body):
        fails += 1
    uid2, tok2, _ = make_user()
    httpx.delete(f"{URL}/auth/v1/admin/users/{uid2}", headers=ADMIN, timeout=30)
    if not probe("token of a user whose account was DELETED", f"Bearer {tok2}", (401,), body=body):
        fails += 1

    print("\n== Which routes work with NO credentials at all? (401 expected everywhere except /health) ==")
    routes = [
        ("GET", "/health", None), ("GET", "/trip-planner/fuel-prices", None),
        ("POST", "/trip-planner/directions", {"origin": "Beirut", "destination": "Byblos"}),
        ("POST", "/trip-planner/estimate", {"car_id": str(uuid.uuid4()), "origin": "Beirut", "destination": "Byblos"}),
        ("GET", "/cars/spec-suggestions?make=Toyota&model=Camry&year=2016", None),
        ("POST", "/ai-advisor/classify", body),
    ]
    for method, path, b in routes:
        r = httpx.request(method, BASE + path, json=b, timeout=90)
        public = r.status_code != 401
        tag = "public" if public else "requires login"
        expected_public = path == "/health"
        flag = "" if public == expected_public else "   <-- UNAUTHENTICATED ACCESS" if public else ""
        print(f"  [{r.status_code}] {method:4s} {path[:58]:58s} {tag}{flag}")
        if flag:
            fails += 1
except BaseException:
    fails += 1
    print("\n** Stopped early: the checks after this point did not run **")
    raise
finally:
    for user_id in created:
        try:
            gone = httpx.delete(f"{URL}/auth/v1/admin/users/{user_id}", headers=ADMIN, timeout=30).status_code in (200, 404)
        except httpx.HTTPError:
            gone = False
        if not gone:
            print(f"** Could not delete throwaway user {user_id}: delete it by hand **")
            fails += 1
    print(f"\nRESULT: {fails} problem(s)")

sys.exit(1 if fails else 0)
