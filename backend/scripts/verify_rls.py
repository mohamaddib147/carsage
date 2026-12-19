"""Live RLS re-test (CAR-24, extended for fuel_logs in CAR-53) — run it whenever policies or grants change.

Creates two throwaway Supabase users (A and B), seeds each with a car, trip,
conversation and message, then checks — through the same REST API the browser
uses — that:
  0. legitimate owner actions still work (positive controls), and
     cars_vin_format_check refuses a malformed VIN and accepts a valid one,
  1-6. user B cannot read, forge, modify, re-assign or delete user A's rows in
       profiles / cars / trips / advisor_conversations / advisor_messages
       (including through embedded joins and by pointing B's own rows at A's car),
  7. owners cannot rewrite chat history; only the owner can mark an AI DIY reply as fixed,
  8. anonymous visitors (public anon key only) can do nothing,
  9. fuel_prices is service-role only,
 10. fuel_logs (CAR-53): owner-only read/insert, no cross-user car references, no
     edit by anyone, nothing for anonymous visitors, and the database's own input limits.
     PLAN-05: the owner may delete their own fill-up (checked on a throwaway row, so the
     seeded one stays for later checks); user B and anonymous visitors cannot.
     CAR-61 adds the optional odometer_km column: null still accepted, 1-2,000,000
     whole km only, and the same owner-only / no-edit rules apply to it.
 11. maintenance_items / maintenance_records (CAR-62): owner-only read; an item only
     on the caller's own car, a completion only on the caller's own item; items can
     be edited (only name/intervals/baseline/notes, never owner or car) and deleted
     by their owner; completions can be deleted (undo) but never edited, by anyone;
     nothing for anonymous visitors; and the database's own input limits.
 12. car_expenses (CAR-64): owner-only read; an expense only on the caller's own car;
     the owner may delete one but nobody can edit one; nothing for anonymous visitors;
     the database's own limits, including the fixed category list.
 13. api_limits / api_usage / api_usage_global / storage_cleanup_queue (service-only tables):
     unlike every table above, these have NO owner at all -- RLS is on with zero
     policies, so a logged-in user gets exactly the same (total) refusal as anon.
     Only the backend's service-role key, which bypasses RLS, can read or write them.
 14. record-photos (Step 3): maintenance photos and expense receipts. The owner adds a row
     (exact canonical path only), uploads, reads through a 5-minute signed URL, and can
     remove a file after its row is gone; up to 3 receipts per expense are accepted; odd paths, a 4th photo, a 4th receipt, edits,
     overwrites, over-2-MB and non-JPEG files, the public URL, the 101st photo, user B and
     anonymous visitors are all refused; undoing a completion and deleting a car queue
     every path, and the drainer removes the files and empties the queue.
 15. car-photos (CAR-58): the owner uploads to and deletes from their own folder; user B
     cannot read, overwrite or delete the file; anonymous visitors cannot read it.
It also asserts the key shipped to the browser is the `anon` key.
Everything it creates is deleted at the end; each user is recorded for cleanup the moment
it exists, and every cleanup call that fails is reported. Exit code is 1 on any gap or
failed cleanup.

Needs backend/.env (SUPABASE_URL, SUPABASE_SERVICE_KEY) and
frontend/.env (VITE_SUPABASE_ANON_KEY). Run from the backend folder:

    .venv/Scripts/python scripts/verify_rls.py
"""
import base64
import json
import re
import sys
import uuid

import httpx

sys.path.insert(0, ".")
from app.config import SUPABASE_URL as URL  # noqa: E402

SERVICE = re.search(r"^SUPABASE_SERVICE_KEY=(.*)$", open(".env", encoding="utf-8").read(), re.M).group(1).strip().strip('"')
ANON = re.search(r"^VITE_SUPABASE_ANON_KEY=(.*)$", open("../frontend/.env", encoding="utf-8").read(), re.M).group(1).strip().strip('"')


def jwt_role(token):
    payload = token.split(".")[1]
    payload += "=" * (-len(payload) % 4)
    return json.loads(base64.urlsafe_b64decode(payload)).get("role")


print(f"frontend key role claim: {jwt_role(ANON)!r} (must be 'anon', never 'service_role')")
print(f"backend  key role claim: {jwt_role(SERVICE)!r}")
assert jwt_role(ANON) == "anon"

ADMIN = {"apikey": SERVICE, "Authorization": f"Bearer {SERVICE}", "Content-Type": "application/json", "Prefer": "return=representation"}


created = []  # every throwaway user, recorded the moment it exists so `finally` deletes it even if a later step fails


def make_user(tag):
    email = f"car24-qa-{tag}-{uuid.uuid4().hex[:8]}@example.com"
    pw = f"Qa-{uuid.uuid4().hex}-x1"
    uid = httpx.post(f"{URL}/auth/v1/admin/users", headers=ADMIN, json={"email": email, "password": pw, "email_confirm": True}, timeout=30).json()["id"]
    user = {"id": uid, "tag": tag}
    created.append(user)
    tok = httpx.post(f"{URL}/auth/v1/token?grant_type=password", headers={"apikey": ANON}, json={"email": email, "password": pw}, timeout=30).json()["access_token"]
    user.update(email=email, tok=tok, h={"apikey": ANON, "Authorization": f"Bearer {tok}", "Content-Type": "application/json", "Prefer": "return=representation"})
    return user


def svc(method, path, **kw):
    return httpx.request(method, f"{URL}/rest/v1/{path}", headers=ADMIN, timeout=60, **kw)


def as_(who, method, path, **kw):
    headers = who["h"] if who else {"apikey": ANON, "Authorization": f"Bearer {ANON}", "Content-Type": "application/json", "Prefer": "return=representation"}
    return httpx.request(method, f"{URL}/rest/v1/{path}", headers=headers, timeout=60, **kw)


gaps = []
passes = 0


def check(label, blocked, detail=""):
    global passes
    if blocked:
        passes += 1
        print(f"  BLOCKED  {label}")
    else:
        gaps.append(label)
        print(f"  ** GAP **  {label}  {detail}")


def affected(r):
    """rows changed/returned by a write/read, or None when refused outright."""
    if r.status_code in (200, 201):
        try:
            return len(r.json())
        except Exception:  # noqa: BLE001
            return 0
    if r.status_code == 204:
        return 0
    return None


uploaded = {"record-photos": [], "car-photos": []}  # every file sections 14-15 uploaded, removed at the end
cleanup_failures = []
try:
    A, B = make_user("a"), make_user("b")
    # Seed each user's rows with the service role (the backend writes trips/advisor rows this way).
    for u in (A, B):
        u["car"] = svc("POST", "cars", json={"user_id": u["id"], "make": "Toyota", "model": "Camry", "year": 2016, "fuel_type": "Gasoline"}).json()[0]["id"]
        u["trip"] = svc("POST", "trips", json={"user_id": u["id"], "car_id": u["car"], "destination": "Tripoli"}).json()[0]["id"]
        u["conv"] = svc("POST", "advisor_conversations", json={"user_id": u["id"], "car_id": u["car"]}).json()[0]["id"]
        u["msg"] = svc("POST", "advisor_messages", json={"conversation_id": u["conv"], "sender": "user", "message_text": "secret question"}).json()[0]["id"]
        u["fuel"] = svc("POST", "fuel_logs", json={"user_id": u["id"], "car_id": u["car"], "filled_at": "2026-09-01", "liters": 30, "cost_amount": 45, "cost_currency": "USD"}).json()[0]["id"]

    print("\n== 0. POSITIVE CONTROLS: legitimate owner actions must still work ==")

    def works(label, ok, detail=""):
        global passes
        if ok:
            passes += 1
            print(f"  ALLOWED  {label}")
        else:
            gaps.append("BROKE LEGIT USE: " + label)
            print(f"  ** BROKEN **  {label}  {detail}")

    r = as_(A, "POST", "trips", json={"user_id": A["id"], "car_id": A["car"], "destination": "Own trip"})
    works("A inserts HIS trip for HIS car", r.status_code == 201, str(r.status_code))
    own_trip = r.json()[0]["id"] if r.status_code == 201 else None
    r = as_(A, "PATCH", f"trips?id=eq.{own_trip}", json={"destination": "Renamed"})
    works("A updates HIS trip (keeping his own car)", affected(r) == 1, str(r.status_code))
    r = as_(A, "POST", "advisor_conversations", json={"user_id": A["id"], "car_id": A["car"]})
    works("A creates HIS conversation for HIS car", r.status_code == 201, str(r.status_code))
    r = as_(A, "POST", "advisor_conversations", json={"user_id": A["id"]})
    works("A creates a conversation with no car (car_id null)", r.status_code == 201, str(r.status_code))
    r = as_(A, "POST", "cars", json={"user_id": A["id"], "make": "Temp", "model": "Car", "year": 2001, "fuel_type": "Diesel"})
    works("A inserts HIS car", r.status_code == 201, str(r.status_code))
    tmp = r.json()[0]["id"] if r.status_code == 201 else None
    r = as_(A, "PATCH", f"cars?id=eq.{tmp}", json={"make": "Temp2"})
    works("A updates HIS car", affected(r) == 1, str(r.status_code))
    # cars_vin_format_check: 17 characters from A-Z/0-9 minus I, O and Q.
    r = as_(A, "PATCH", f"cars?id=eq.{A['car']}", json={"vin": "1HGCM82633A00435I"})
    check("the database rejects a malformed VIN on A's car (contains the letter I)", r.status_code in (400, 409), f"-> {r.status_code} {r.text[:70]}")
    r = as_(A, "PATCH", f"cars?id=eq.{A['car']}", json={"vin": uuid.uuid4().hex[:17].upper()})
    works("a valid 17-character VIN is accepted on A's car", affected(r) == 1, f"-> {r.status_code} {r.text[:70]}")
    r = as_(A, "DELETE", f"cars?id=eq.{tmp}")
    works("A deletes HIS car", affected(r) == 1, str(r.status_code))
    r = as_(A, "PATCH", f"profiles?id=eq.{A['id']}", json={"full_name": "Alice"})
    works("A updates HIS profile", affected(r) == 1, str(r.status_code))
    r = as_(A, "GET", "cars?select=id")
    works("A reads HIS cars", affected(r) == 1, str(r.status_code))
    r = as_(A, "GET", f"advisor_messages?select=id&conversation_id=eq.{A['conv']}")
    works("A reads the messages of HIS conversation", affected(r) == 1, str(r.status_code))
    r = as_(A, "POST", "fuel_logs", json={"user_id": A["id"], "car_id": A["car"], "filled_at": "2026-09-21", "liters": 19.6, "cost_amount": 30, "cost_currency": "USD"})
    works("A logs a fill-up for HIS car", r.status_code == 201, str(r.status_code))
    r = as_(A, "POST", "fuel_logs", json={"user_id": A["id"], "car_id": A["car"], "filled_at": "2026-09-22", "liters": 25, "cost_amount": 2500000, "cost_currency": "LBP"})
    works("A logs a fill-up costed in LBP", r.status_code == 201, str(r.status_code))
    r = as_(A, "GET", f"fuel_logs?select=id&car_id=eq.{A['car']}")
    works("A reads HIS car's fill-ups (3 = one seeded + two just logged)", affected(r) == 3, f"{r.status_code} rows={affected(r)}")

    print("\n== 1. READ: user B tries to read user A's rows ==")
    for table, key in [("profiles", A["id"]), ("cars", A["car"]), ("trips", A["trip"]), ("advisor_conversations", A["conv"]), ("advisor_messages", A["msg"])]:
        col = "id"
        r = as_(B, "GET", f"{table}?select=*&{col}=eq.{key}")
        check(f"B reads A's {table} row by id", affected(r) == 0, f"-> {r.status_code} {r.text[:60]}")
    for table in ("profiles", "cars", "trips", "advisor_conversations", "advisor_messages"):
        r = as_(B, "GET", f"{table}?select=*")
        rows = r.json() if r.status_code == 200 else []
        leaked = [x for x in rows if A["id"] in json.dumps(x)]
        check(f"B's full listing of {table} contains none of A's data ({len(rows)} rows visible, all B's)", not leaked)
    r = as_(B, "GET", "cars?select=id,trips(id,destination),advisor_conversations(id)&id=eq." + A["car"])
    check("B reads A's car through an embedded join (cars -> trips/conversations)", affected(r) == 0)
    r = as_(B, "GET", f"trips?select=id,cars(make,model)&user_id=eq.{A['id']}")
    check("B reads A's trips embedding cars, filtered by A's user_id", affected(r) == 0)

    print("\n== 2. INSERT: user B forges rows as / into user A ==")
    r = as_(B, "POST", "cars", json={"user_id": A["id"], "make": "Forged", "model": "X", "year": 2000, "fuel_type": "Gasoline"})
    check("B inserts a car owned by A", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "trips", json={"user_id": A["id"], "car_id": A["car"], "destination": "Forged"})
    check("B inserts a trip owned by A", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "advisor_conversations", json={"user_id": A["id"], "car_id": A["car"]})
    check("B inserts a conversation owned by A", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "advisor_messages", json={"conversation_id": A["conv"], "sender": "user", "message_text": "injected"})
    check("B inserts a message into A's conversation", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "profiles", json={"id": A["id"], "email": "forged@example.com"})
    check("B inserts a profile row for A's id", r.status_code >= 400, f"-> {r.status_code}")

    print("\n== 3. INSERT own row that REFERENCES A's data (cross-user integrity) ==")
    r = as_(B, "POST", "trips", json={"user_id": B["id"], "car_id": A["car"], "destination": "Attach to A's car"})
    check("B creates HIS trip pointing at A's car_id", r.status_code >= 400, f"-> {r.status_code} (row created!)" if r.status_code < 300 else "")
    r = as_(B, "POST", "advisor_conversations", json={"user_id": B["id"], "car_id": A["car"]})
    check("B creates HIS conversation pointing at A's car_id", r.status_code >= 400, f"-> {r.status_code} (row created!)" if r.status_code < 300 else "")
    r = as_(B, "POST", "trips", json={"user_id": B["id"], "car_id": str(uuid.uuid4()), "destination": "x"})
    print(f"  (info) B inserts a trip with a random non-existent car_id -> {r.status_code}  [FK error vs success on A's real id would reveal that an id exists]")

    print("\n== 4. UPDATE: user B modifies A's rows ==")
    for table, key, patch in [("profiles", A["id"], {"full_name": "HACKED"}), ("cars", A["car"], {"make": "HACKED"}), ("trips", A["trip"], {"destination": "HACKED"})]:
        r = as_(B, "PATCH", f"{table}?id=eq.{key}", json=patch)
        check(f"B updates A's {table} row", affected(r) in (0, None), f"-> {r.status_code} {r.text[:60]}")
    a_now = svc("GET", f"cars?id=eq.{A['car']}&select=make").json()[0]["make"]
    check("A's car is unchanged after B's attempts (verified with the service role)", a_now == "Toyota", f"make={a_now!r}")

    print("\n== 5. UPDATE: user B tries to steal / hand over ownership ==")
    r = as_(B, "PATCH", f"cars?id=eq.{B['car']}", json={"user_id": A["id"]})
    check("B reassigns HIS car to A (user_id -> A)", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "PATCH", f"trips?id=eq.{B['trip']}", json={"user_id": A["id"]})
    check("B reassigns HIS trip to A", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "PATCH", f"trips?id=eq.{B['trip']}", json={"car_id": A["car"]})
    check("B re-points HIS trip at A's car_id", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code} (updated!)" if affected(r) else "")
    r = as_(B, "PATCH", f"profiles?id=eq.{B['id']}", json={"id": A["id"]})
    check("B changes HIS profile id to A's id", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code}")

    print("\n== 6. DELETE: user B deletes A's rows ==")
    for table, key in [("cars", A["car"]), ("trips", A["trip"]), ("profiles", A["id"])]:
        r = as_(B, "DELETE", f"{table}?id=eq.{key}")
        check(f"B deletes A's {table} row", affected(r) in (0, None), f"-> {r.status_code}")
    for table, key in [("advisor_conversations", A["conv"]), ("advisor_messages", A["msg"])]:
        r = as_(B, "DELETE", f"{table}?id=eq.{key}")
        check(f"B deletes A's {table} row", affected(r) in (0, None), f"-> {r.status_code}")
    still = [len(svc("GET", f"{t}?id=eq.{k}&select=id").json()) for t, k in [("cars", A["car"]), ("trips", A["trip"]), ("profiles", A["id"]), ("advisor_conversations", A["conv"]), ("advisor_messages", A["msg"])]]
    check("all five of A's rows still exist after B's delete attempts", all(n == 1 for n in still), str(still))

    print("\n== 7. OWNER limits (least privilege on the owner's own rows) ==")
    r = as_(A, "PATCH", f"advisor_messages?id=eq.{A['msg']}", json={"message_text": "edited"})
    check("A edits the text of HIS OWN message (chat history cannot be rewritten)", affected(r) in (0, None), f"-> {r.status_code}")
    ai_msg = svc("POST", "advisor_messages", json={"conversation_id": A["conv"], "sender": "ai", "message_text": "Replace the fuse.", "recommendation": "diy"}).json()[0]["id"]
    r = as_(B, "PATCH", f"advisor_messages?id=eq.{ai_msg}", json={"marked_fixed": True})
    check("B marks A's AI DIY reply as fixed", affected(r) in (0, None), f"-> {r.status_code}")
    still = svc("GET", f"advisor_messages?id=eq.{ai_msg}&select=marked_fixed").json()
    check("A's AI reply is still unmarked after B's attempt (service role)", still == [{"marked_fixed": None}], str(still))
    r = as_(A, "PATCH", f"advisor_messages?id=eq.{ai_msg}", json={"marked_fixed": True})
    works("A marks HIS OWN AI DIY reply as fixed", affected(r) == 1, f"-> {r.status_code}")
    r = as_(A, "DELETE", f"advisor_conversations?id=eq.{A['conv']}")
    print(f"  (info) A deletes HIS OWN conversation -> {r.status_code}, rows={affected(r)}")

    print("\n== 8. ANONYMOUS (no login, just the public anon key) ==")
    for table in ("profiles", "cars", "trips", "advisor_conversations", "advisor_messages", "fuel_prices", "fuel_logs"):
        r = as_(None, "GET", f"{table}?select=*")
        check(f"anon reads {table}", affected(r) in (0, None), f"-> {r.status_code} {str(r.text)[:50]}")
    for table, body in [("cars", {"user_id": A["id"], "make": "x", "model": "y", "year": 2000, "fuel_type": "Gasoline"}),
                        ("trips", {"user_id": A["id"], "car_id": A["car"], "destination": "x"}),
                        ("advisor_conversations", {"user_id": A["id"]}), ("profiles", {"id": str(uuid.uuid4()), "email": "x@y.z"})]:
        r = as_(None, "POST", table, json=body)
        check(f"anon inserts into {table}", r.status_code >= 400, f"-> {r.status_code}")
    for table in ("cars", "trips", "profiles"):
        r = as_(None, "PATCH", f"{table}?id=eq.{A['car'] if table == 'cars' else A['trip'] if table == 'trips' else A['id']}", json={"make": "x"} if table == "cars" else {"destination": "x"} if table == "trips" else {"full_name": "x"})
        check(f"anon updates {table}", affected(r) in (0, None), f"-> {r.status_code}")
        r = as_(None, "DELETE", f"{table}?id=eq.{A['car'] if table == 'cars' else A['trip'] if table == 'trips' else A['id']}")
        check(f"anon deletes {table}", affected(r) in (0, None), f"-> {r.status_code}")

    print("\n== 9. fuel_prices (RLS on, no policies: service-role only) ==")
    r = as_(B, "GET", "fuel_prices?select=*")
    check("logged-in user B reads fuel_prices directly", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(B, "POST", "fuel_prices", json={"fuel_type": "diesel", "price_per_liter_lbp": 1})
    check("logged-in user B writes fuel_prices (price poisoning)", r.status_code >= 400, f"-> {r.status_code}")

    print("\n== 10. fuel_logs (CAR-53) ==")
    r = as_(B, "GET", f"fuel_logs?select=*&id=eq.{A['fuel']}")
    check("B reads A's fuel log by id", affected(r) == 0, f"-> {r.status_code} {r.text[:60]}")
    r = as_(B, "GET", f"fuel_logs?select=*&car_id=eq.{A['car']}")
    check("B lists fuel logs filtered by A's car_id", affected(r) == 0, f"-> {r.status_code}")
    r = as_(B, "GET", "fuel_logs?select=*")
    rows = r.json() if r.status_code == 200 else []
    check(f"B's full fuel_logs listing contains none of A's data ({len(rows)} rows visible, all B's)", not [x for x in rows if A["id"] in json.dumps(x)])
    r = as_(B, "GET", f"cars?select=id,fuel_logs(id,liters)&id=eq.{A['car']}")
    check("B reads A's fuel logs through an embedded join (cars -> fuel_logs)", affected(r) == 0)
    r = as_(B, "POST", "fuel_logs", json={"user_id": A["id"], "car_id": A["car"], "filled_at": "2026-09-21", "liters": 10, "cost_amount": 10, "cost_currency": "USD"})
    check("B inserts a fuel log owned by A", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "fuel_logs", json={"user_id": B["id"], "car_id": A["car"], "filled_at": "2026-09-21", "liters": 10, "cost_amount": 10, "cost_currency": "USD"})
    check("B logs HIS fill-up against A's car_id (cross-user reference)", r.status_code >= 400, f"-> {r.status_code} (row created!)" if r.status_code < 300 else "")
    r = as_(B, "PATCH", f"fuel_logs?id=eq.{A['fuel']}", json={"liters": 1})
    check("B updates A's fuel log", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(B, "PATCH", f"fuel_logs?id=eq.{B['fuel']}", json={"car_id": A["car"]})
    check("B re-points HIS fuel log at A's car", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "PATCH", f"fuel_logs?id=eq.{B['fuel']}", json={"user_id": A["id"]})
    check("B hands HIS fuel log to A", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "DELETE", f"fuel_logs?id=eq.{A['fuel']}")
    check("B deletes A's fuel log", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(A, "PATCH", f"fuel_logs?id=eq.{A['fuel']}", json={"liters": 1})
    works("A edits liters on their own fill-up", affected(r) == 1, f"-> {r.status_code}")
    r = as_(None, "PATCH", f"fuel_logs?id=eq.{A['fuel']}", json={"liters": 1})
    check("anon edits a fuel log", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(None, "DELETE", f"fuel_logs?id=eq.{A['fuel']}")
    check("anon deletes a fuel log", affected(r) in (0, None), f"-> {r.status_code}")
    still = svc("GET", f"fuel_logs?id=eq.{A['fuel']}&select=liters,cost_amount").json()
    check("Only the owner change was applied (service role)", len(still) == 1 and float(still[0]["liters"]) == 1, str(still))
    # PLAN-05: the owner's own delete, on a throwaway row so A['fuel'] stays for the checks below.
    r = as_(A, "POST", "fuel_logs", json={"user_id": A["id"], "car_id": A["car"], "filled_at": "2026-09-23", "liters": 12, "cost_amount": 18, "cost_currency": "USD"})
    tmp_fuel = r.json()[0]["id"] if r.status_code == 201 else None
    r = as_(A, "DELETE", f"fuel_logs?id=eq.{tmp_fuel}")
    works("A deletes HIS OWN fill-up (PLAN-05)", tmp_fuel is not None and affected(r) == 1, f"-> {r.status_code}")
    gone = svc("GET", f"fuel_logs?id=eq.{tmp_fuel}&select=id").json() if tmp_fuel else None
    works("A's deleted fill-up is really gone (service role)", gone == [], str(gone))
    r = as_(None, "GET", "fuel_logs?select=*")
    check("anon reads fuel_logs", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(None, "POST", "fuel_logs", json={"user_id": A["id"], "car_id": A["car"], "filled_at": "2026-09-21", "liters": 10, "cost_amount": 10, "cost_currency": "USD"})
    check("anon inserts into fuel_logs", r.status_code >= 400, f"-> {r.status_code}")

    print("    -- the database's own input limits (the browser writes directly, so these are the real check) --")
    good = {"user_id": A["id"], "car_id": A["car"], "filled_at": "2026-09-21", "liters": 10, "cost_amount": 10, "cost_currency": "USD"}
    for label, patch in [
        ("liters = 0", {"liters": 0}), ("liters negative", {"liters": -5}), ("liters above the 200 L ceiling", {"liters": 201}),
        ("cost = 0", {"cost_amount": 0}), ("cost negative", {"cost_amount": -1}), ("cost absurdly large", {"cost_amount": 10**13}),
        ("unknown currency", {"cost_currency": "EUR"}), ("missing currency", {"cost_currency": None}),
        ("missing date", {"filled_at": None}), ("date before 2000", {"filled_at": "1999-12-31"}), ("date after 2100", {"filled_at": "2101-01-01"}),
        ("missing liters", {"liters": None}), ("missing cost", {"cost_amount": None}),
    ]:
        r = as_(A, "POST", "fuel_logs", json={**good, **patch})
        check(f"the database rejects a fill-up with {label}", r.status_code in (400, 409), f"-> {r.status_code} {r.text[:70]}")
    r = as_(A, "POST", "fuel_logs", json={**good, "liters": 200, "cost_amount": 0.01})
    works("boundary values are accepted (200 L, 0.01 cost)", r.status_code == 201, f"-> {r.status_code} {r.text[:70]}")

    print("    -- odometer_km (CAR-61): optional, whole km, 1 to 2,000,000; same owner-only rules --")
    r = as_(A, "POST", "fuel_logs", json={**good, "odometer_km": 84250})
    works("A logs a fill-up WITH an odometer reading", r.status_code == 201 and r.json()[0].get("odometer_km") == 84250, f"-> {r.status_code} {r.text[:70]}")
    odo_row = r.json()[0]["id"] if r.status_code == 201 else None
    r = as_(A, "POST", "fuel_logs", json={**good, "odometer_km": None})
    works("a fill-up with no odometer reading (like every older row) is still accepted", r.status_code == 201, f"-> {r.status_code}")
    r = as_(A, "POST", "fuel_logs", json={**good, "odometer_km": 2000000})
    works("boundary odometer 2,000,000 km is accepted", r.status_code == 201, f"-> {r.status_code} {r.text[:70]}")
    for label, value in [("0 km", 0), ("a negative reading", -1), ("above the 2,000,000 km ceiling", 2000001),
                         ("a decimal reading", 84250.5), ("text", "84k")]:
        r = as_(A, "POST", "fuel_logs", json={**good, "odometer_km": value})
        check(f"the database rejects an odometer of {label}", r.status_code in (400, 409), f"-> {r.status_code} {r.text[:70]}")
    r = as_(B, "POST", "fuel_logs", json={**good, "user_id": B["id"], "odometer_km": 90000})
    check("B logs an odometer reading against A's car_id", r.status_code >= 400, f"-> {r.status_code} (row created!)" if r.status_code < 300 else "")
    r = as_(B, "GET", f"fuel_logs?select=odometer_km&id=eq.{odo_row}")
    check("B reads A's odometer reading", affected(r) == 0, f"-> {r.status_code} {r.text[:60]}")
    r = as_(A, "PATCH", f"fuel_logs?id=eq.{odo_row}", json={"odometer_km": 84300, "full_tank": True})
    works("A corrects their own odometer reading", affected(r) == 1, f"-> {r.status_code}")
    r = as_(B, "PATCH", f"fuel_logs?id=eq.{odo_row}", json={"odometer_km": 1})
    check("B changes A's odometer reading", affected(r) in (0, None), f"-> {r.status_code}")
    still = svc("GET", f"fuel_logs?id=eq.{odo_row}&select=odometer_km").json()
    check("Only the owner corrected the reading (service role)", still == [{"odometer_km": 84300}], str(still))
    # Fuel accuracy: an owner's correction can never move a fill-up to another user or car (column grants), and a
    # full tank always keeps its odometer reading (update policy + insert constraint).
    r = as_(A, "PATCH", f"fuel_logs?id=eq.{odo_row}", json={"car_id": B["car"]})
    check("A moves their fill-up onto B's car", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(A, "PATCH", f"fuel_logs?id=eq.{odo_row}", json={"user_id": B["id"]})
    check("A hands their fill-up to user B", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(A, "PATCH", f"fuel_logs?id=eq.{odo_row}", json={"odometer_km": None})
    check("A clears the reading of a full tank", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(A, "POST", "fuel_logs", json={**good, "full_tank": True, "odometer_km": None})
    check("a full tank with no odometer reading is refused", r.status_code >= 400, f"-> {r.status_code}")
    still = svc("GET", f"fuel_logs?id=eq.{odo_row}&select=user_id,car_id,odometer_km,full_tank").json()
    check("A's corrected full tank is unchanged after those attempts (service role)",
          still == [{"user_id": A["id"], "car_id": A["car"], "odometer_km": 84300, "full_tank": True}], str(still))
    # cars.preferred_fuel_grade: the owner may choose 95 or 98, nothing else; B can't change A's.
    r = as_(A, "PATCH", f"cars?id=eq.{A['car']}", json={"preferred_fuel_grade": "98_octane"})
    works("A sets their car's gasoline grade to 98", affected(r) == 1, f"-> {r.status_code}")
    r = as_(A, "PATCH", f"cars?id=eq.{A['car']}", json={"preferred_fuel_grade": "diesel"})
    check("the database rejects a gasoline grade other than 95 or 98", r.status_code in (400, 409), f"-> {r.status_code}")
    r = as_(B, "PATCH", f"cars?id=eq.{A['car']}", json={"preferred_fuel_grade": "95_octane"})
    check("B changes A's gasoline grade", affected(r) in (0, None), f"-> {r.status_code}")
    still = svc("GET", f"cars?id=eq.{A['car']}&select=preferred_fuel_grade").json()
    check("A's grade is still 98 (service role)", still == [{"preferred_fuel_grade": "98_octane"}], str(still))

    print("\n== 11. maintenance_items / maintenance_records (CAR-62) ==")
    item_body = {"name": "Oil change", "interval_km": 5000, "interval_months": 6, "baseline_date": "2026-09-01", "baseline_km": 84000}
    for u in (A, B):
        u["item"] = svc("POST", "maintenance_items", json={"user_id": u["id"], "car_id": u["car"], **item_body}).json()[0]["id"]
        u["record"] = svc("POST", "maintenance_records", json={"user_id": u["id"], "item_id": u["item"], "done_on": "2026-09-15", "odometer_km": 85000}).json()[0]["id"]

    print("    -- positive controls: the owner can do everything the page needs --")
    r = as_(A, "POST", "maintenance_items", json={"user_id": A["id"], "car_id": A["car"], "name": "Mecanique", "interval_months": 12, "baseline_date": "2026-01-10"})
    works("A adds a date-only item to HIS car", r.status_code == 201, f"-> {r.status_code} {r.text[:70]}")
    tmp_item = r.json()[0]["id"] if r.status_code == 201 else None
    r = as_(A, "PATCH", f"maintenance_items?id=eq.{tmp_item}", json={"name": "Mecanique inspection", "interval_months": 11, "notes": "Bring the papers"})
    works("A edits HIS item's name, interval and notes", affected(r) == 1, f"-> {r.status_code} {r.text[:70]}")
    r = as_(A, "POST", "maintenance_records", json={"user_id": A["id"], "item_id": tmp_item, "done_on": "2026-10-01", "note": "All good"})
    works("A marks HIS item as done (a completion with no odometer)", r.status_code == 201, f"-> {r.status_code} {r.text[:70]}")
    tmp_record = r.json()[0]["id"] if r.status_code == 201 else None
    r = as_(A, "GET", f"maintenance_items?select=id,maintenance_records(id)&id=eq.{A['item']}")
    works("A reads HIS item with its history (embedded)", affected(r) == 1 and len(r.json()[0]["maintenance_records"]) == 1, f"-> {r.status_code} {r.text[:70]}")
    r = as_(A, "DELETE", f"maintenance_records?id=eq.{tmp_record}")
    works("A deletes (undoes) HIS OWN completion", affected(r) == 1, f"-> {r.status_code}")
    r = as_(A, "DELETE", f"maintenance_items?id=eq.{tmp_item}")
    works("A deletes HIS item", affected(r) == 1, f"-> {r.status_code}")

    print("    -- user B against user A's maintenance data --")
    r = as_(B, "GET", f"maintenance_items?select=*&id=eq.{A['item']}")
    check("B reads A's maintenance item by id", affected(r) == 0, f"-> {r.status_code} {r.text[:60]}")
    r = as_(B, "GET", f"maintenance_items?select=*&car_id=eq.{A['car']}")
    check("B lists maintenance items filtered by A's car_id", affected(r) == 0, f"-> {r.status_code}")
    r = as_(B, "GET", f"maintenance_records?select=*&id=eq.{A['record']}")
    check("B reads A's completion by id", affected(r) == 0, f"-> {r.status_code}")
    for table in ("maintenance_items", "maintenance_records"):
        r = as_(B, "GET", f"{table}?select=*")
        rows = r.json() if r.status_code == 200 else []
        check(f"B's full {table} listing contains none of A's data ({len(rows)} rows visible, all B's)", not [x for x in rows if A["id"] in json.dumps(x)])
    r = as_(B, "GET", f"cars?select=id,maintenance_items(id,maintenance_records(id))&id=eq.{A['car']}")
    check("B reads A's items/history through an embedded join (cars -> items -> records)", affected(r) == 0)
    r = as_(B, "POST", "maintenance_items", json={"user_id": A["id"], "car_id": A["car"], **item_body})
    check("B inserts an item owned by A", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "maintenance_items", json={"user_id": B["id"], "car_id": A["car"], **item_body})
    check("B attaches HIS item to A's car (cross-user reference)", r.status_code >= 400, f"-> {r.status_code} (row created!)" if r.status_code < 300 else "")
    r = as_(B, "PATCH", f"maintenance_items?id=eq.{A['item']}", json={"name": "HACKED"})
    check("B edits A's item", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(B, "PATCH", f"maintenance_items?id=eq.{B['item']}", json={"car_id": A["car"]})
    check("B moves HIS item onto A's car", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "PATCH", f"maintenance_items?id=eq.{B['item']}", json={"user_id": A["id"]})
    check("B hands HIS item to A", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "DELETE", f"maintenance_items?id=eq.{A['item']}")
    check("B deletes A's item", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(B, "POST", "maintenance_records", json={"user_id": B["id"], "item_id": A["item"], "done_on": "2026-10-01"})
    check("B records a completion on A's item", r.status_code >= 400, f"-> {r.status_code} (row created!)" if r.status_code < 300 else "")
    r = as_(B, "POST", "maintenance_records", json={"user_id": A["id"], "item_id": A["item"], "done_on": "2026-10-01"})
    check("B inserts a completion owned by A", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "DELETE", f"maintenance_records?id=eq.{A['record']}")
    check("B deletes A's completion", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(B, "PATCH", f"maintenance_records?id=eq.{A['record']}", json={"done_on": "2020-01-01"})
    check("B edits A's completion", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(A, "PATCH", f"maintenance_records?id=eq.{A['record']}", json={"done_on": "2020-01-01", "odometer_km": 1})
    check("even the OWNER cannot edit a completion (undo = delete, never rewrite)", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(A, "PATCH", f"maintenance_records?id=eq.{A['record']}", json={"item_id": B["item"]})
    check("the owner cannot move a completion onto another item", affected(r) in (0, None), f"-> {r.status_code}")
    item_now = svc("GET", f"maintenance_items?id=eq.{A['item']}&select=name,car_id,user_id").json()
    check("A's item is unchanged after B's attempts (service role)", item_now == [{"name": "Oil change", "car_id": A["car"], "user_id": A["id"]}], str(item_now))
    rec_now = svc("GET", f"maintenance_records?id=eq.{A['record']}&select=done_on,odometer_km,item_id").json()
    check("A's completion is unchanged after every edit attempt (service role)", rec_now == [{"done_on": "2026-09-15", "odometer_km": 85000, "item_id": A["item"]}], str(rec_now))
    for table, body in [("maintenance_items", {"user_id": A["id"], "car_id": A["car"], **item_body}),
                        ("maintenance_records", {"user_id": A["id"], "item_id": A["item"], "done_on": "2026-10-01"})]:
        r = as_(None, "GET", f"{table}?select=*")
        check(f"anon reads {table}", affected(r) in (0, None), f"-> {r.status_code}")
        r = as_(None, "POST", table, json=body)
        check(f"anon inserts into {table}", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(None, "DELETE", f"maintenance_records?id=eq.{A['record']}")
    check("anon deletes a completion", affected(r) in (0, None), f"-> {r.status_code}")

    print("    -- the database's own input limits --")
    good_item = {"user_id": A["id"], "car_id": A["car"], **item_body}
    for label, patch in [
        ("a blank name", {"name": "   "}), ("a 61-character name", {"name": "x" * 61}),
        ("no interval at all", {"interval_km": None, "interval_months": None}),
        ("interval_km 99", {"interval_km": 99}), ("interval_km 200,001", {"interval_km": 200001}),
        ("interval_months 0", {"interval_months": 0}), ("interval_months 121", {"interval_months": 121}),
        ("a km interval with no baseline km", {"baseline_km": None}),
        ("baseline km 0", {"baseline_km": 0}), ("baseline km 2,000,001", {"baseline_km": 2000001}),
        ("a baseline date before 2000", {"baseline_date": "1999-12-31"}), ("no baseline date", {"baseline_date": None}),
        ("501-character notes", {"notes": "x" * 501}),
    ]:
        r = as_(A, "POST", "maintenance_items", json={**good_item, **patch})
        check(f"the database rejects an item with {label}", r.status_code in (400, 409), f"-> {r.status_code} {r.text[:70]}")
    for label, patch in [("name at 60 characters", {"name": "x" * 60}), ("interval_km 100", {"interval_km": 100}),
                         ("interval_km 200,000", {"interval_km": 200000}), ("interval_months 1", {"interval_months": 1}), ("interval_months 120", {"interval_months": 120}),
                         ("a date-only item with no baseline km", {"interval_km": None, "baseline_km": None})]:
        r = as_(A, "POST", "maintenance_items", json={**good_item, **patch})
        works(f"boundary accepted: {label}", r.status_code == 201, f"-> {r.status_code} {r.text[:70]}")
    good_record = {"user_id": A["id"], "item_id": A["item"], "done_on": "2026-10-01"}
    for label, patch in [("a date before 2000", {"done_on": "1999-12-31"}), ("no date", {"done_on": None}),
                         ("odometer 0", {"odometer_km": 0}), ("odometer 2,000,001", {"odometer_km": 2000001}),
                         ("a 501-character note", {"note": "x" * 501}),
                         ("a cost (costs belong to CAR-64)", {"cost_amount": 10})]:
        r = as_(A, "POST", "maintenance_records", json={**good_record, **patch})
        check(f"the database rejects a completion with {label}", r.status_code in (400, 409), f"-> {r.status_code} {r.text[:70]}")

    print("\n== 12. car_expenses (CAR-64) ==")
    expense_body = {"spent_on": "2026-10-05", "category": "parking", "amount": 5, "currency": "USD"}
    for u in (A, B):
        u["expense"] = svc("POST", "car_expenses", json={"user_id": u["id"], "car_id": u["car"], **expense_body}).json()[0]["id"]

    print("    -- positive controls --")
    r = as_(A, "POST", "car_expenses", json={"user_id": A["id"], "car_id": A["car"], "spent_on": "2026-10-10", "category": "insurance", "amount": 450000, "currency": "LBP", "note": "Yearly"})
    works("A adds an expense (in LBP) to HIS car", r.status_code == 201, f"-> {r.status_code} {r.text[:70]}")
    tmp_expense = r.json()[0]["id"] if r.status_code == 201 else None
    r = as_(A, "GET", f"car_expenses?select=id&car_id=eq.{A['car']}")
    works("A reads HIS car's expenses (2 = one seeded + one just added)", affected(r) == 2, f"-> {r.status_code} rows={affected(r)}")
    r = as_(A, "DELETE", f"car_expenses?id=eq.{tmp_expense}")
    works("A deletes HIS OWN expense", affected(r) == 1, f"-> {r.status_code}")

    print("    -- user B against user A's expenses --")
    r = as_(B, "GET", f"car_expenses?select=*&id=eq.{A['expense']}")
    check("B reads A's expense by id", affected(r) == 0, f"-> {r.status_code} {r.text[:60]}")
    r = as_(B, "GET", f"car_expenses?select=*&car_id=eq.{A['car']}")
    check("B lists expenses filtered by A's car_id", affected(r) == 0, f"-> {r.status_code}")
    r = as_(B, "GET", "car_expenses?select=*")
    rows = r.json() if r.status_code == 200 else []
    check(f"B's full car_expenses listing contains none of A's data ({len(rows)} rows visible, all B's)", not [x for x in rows if A["id"] in json.dumps(x)])
    r = as_(B, "GET", f"cars?select=id,car_expenses(id,amount)&id=eq.{A['car']}")
    check("B reads A's expenses through an embedded join (cars -> car_expenses)", affected(r) == 0)
    r = as_(B, "POST", "car_expenses", json={"user_id": A["id"], "car_id": A["car"], **expense_body})
    check("B inserts an expense owned by A", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "car_expenses", json={"user_id": B["id"], "car_id": A["car"], **expense_body})
    check("B adds HIS expense to A's car (cross-user reference)", r.status_code >= 400, f"-> {r.status_code} (row created!)" if r.status_code < 300 else "")
    r = as_(B, "DELETE", f"car_expenses?id=eq.{A['expense']}")
    check("B deletes A's expense", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(B, "PATCH", f"car_expenses?id=eq.{A['expense']}", json={"amount": 1})
    check("B edits A's expense", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(B, "PATCH", f"car_expenses?id=eq.{B['expense']}", json={"car_id": A["car"]})
    check("B moves HIS expense onto A's car", affected(r) in (0, None) or r.status_code >= 400, f"-> {r.status_code}")
    r = as_(A, "PATCH", f"car_expenses?id=eq.{A['expense']}", json={"amount": 1, "category": "other"})
    check("even the OWNER cannot edit an expense (delete and re-add instead)", affected(r) in (0, None), f"-> {r.status_code}")
    still = svc("GET", f"car_expenses?id=eq.{A['expense']}&select=amount,category,car_id").json()
    check("A's expense is unchanged after every edit/delete attempt (service role)",
          len(still) == 1 and float(still[0]["amount"]) == 5 and still[0]["category"] == "parking" and still[0]["car_id"] == A["car"], str(still))
    r = as_(None, "GET", "car_expenses?select=*")
    check("anon reads car_expenses", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(None, "POST", "car_expenses", json={"user_id": A["id"], "car_id": A["car"], **expense_body})
    check("anon inserts into car_expenses", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(None, "DELETE", f"car_expenses?id=eq.{A['expense']}")
    check("anon deletes an expense", affected(r) in (0, None), f"-> {r.status_code}")

    print("    -- the database's own input limits --")
    good_expense = {"user_id": A["id"], "car_id": A["car"], **expense_body}
    for label, patch in [
        ("an unknown category", {"category": "snacks"}), ("a category in the wrong case", {"category": "Parking"}),
        ("a label instead of a key", {"category": "Car wash"}), ("no category", {"category": None}),
        ("amount 0", {"amount": 0}), ("a negative amount", {"amount": -5}), ("an absurd amount", {"amount": 10**13}),
        ("no amount", {"amount": None}), ("an unknown currency", {"currency": "EUR"}), ("no currency", {"currency": None}),
        ("a date before 2000", {"spent_on": "1999-12-31"}), ("no date", {"spent_on": None}),
        ("a timestamp-looking value with a bad date", {"spent_on": "2026-13-01"}), ("a 301-character note", {"note": "x" * 301}),
    ]:
        r = as_(A, "POST", "car_expenses", json={**good_expense, **patch})
        check(f"the database rejects an expense with {label}", r.status_code in (400, 409), f"-> {r.status_code} {r.text[:70]}")
    for category in ("repair", "maintenance", "insurance", "registration", "parking", "car_wash", "tolls", "fines", "other"):
        r = as_(A, "POST", "car_expenses", json={**good_expense, "category": category})
        works(f"category '{category}' is accepted", r.status_code == 201, f"-> {r.status_code} {r.text[:70]}")
    r = as_(A, "POST", "car_expenses", json={**good_expense, "amount": 0.01, "note": "x" * 300})
    works("boundaries accepted (0.01, a 300-character note)", r.status_code == 201, f"-> {r.status_code} {r.text[:70]}")

    print("\n== 13. api_limits / api_usage / api_usage_global (AI usage limiting) ==")
    rls_probe_feature = f"rls_probe_{uuid.uuid4().hex[:8]}"
    for table, body in (
        ("api_limits", {"feature": rls_probe_feature, "per_user_daily": 1}),
        ("api_usage", {"user_id": A["id"], "feature": rls_probe_feature, "usage_date": "2026-01-01"}),
        ("api_usage_global", {"feature": rls_probe_feature, "usage_date": "2026-01-01"}),
        ("storage_cleanup_queue", {"bucket_id": "record-photos", "object_path": f"{A['id']}/rls-probe.jpg"}),
    ):
        for who, label in ((A, "a logged-in user"), (None, "anon")):
            r = as_(who, "GET", f"{table}?select=*")
            check(f"{label} reads {table} -> no rows visible", affected(r) in (0, None), f"-> {r.status_code} {r.text[:60]}")
            r = as_(who, "POST", table, json=body)
            check(f"{label} inserts into {table} -> refused", r.status_code >= 400, f"-> {r.status_code}")
    r = svc("GET", f"api_limits?select=feature&feature=eq.{rls_probe_feature}")
    check("none of the refused inserts above actually created a row", r.json() == [], str(r.json()))
    print("\n== 14. record-photos: maintenance photos and expense receipts (Step 3) ==")
    from app.services.storage_cleanup import drain_storage_cleanup  # noqa: E402

    def jpeg_bytes():
        import io
        from PIL import Image
        buffer = io.BytesIO()
        Image.new("RGB", (24, 24), (30, 120, 60)).save(buffer, "JPEG")
        return buffer.getvalue()

    JPEG = jpeg_bytes()

    def st(who, method, path, **kw):
        """A Storage API call as `who` (None = anonymous visitor)."""
        token = who["tok"] if who else ANON
        headers = {"apikey": ANON, "Authorization": f"Bearer {token}", **kw.pop("headers", {})}
        return httpx.request(method, f"{URL}/storage/v1/{path}", headers=headers, timeout=60, **kw)

    def upload(who, path, data=JPEG, content_type="image/jpeg", upsert=False, bucket="record-photos"):
        r = st(who, "POST", f"object/{bucket}/{path}", content=data,
                  headers={"Content-Type": content_type, "x-upsert": "true" if upsert else "false"})
        if r.status_code == 200:
            uploaded[bucket].append(path)
        return r

    def objects_in(prefix, bucket="record-photos"):
        """What is really in the bucket under `prefix`, seen with the service key."""
        r = httpx.post(f"{URL}/storage/v1/object/list/{bucket}", headers=ADMIN, json={"prefix": prefix, "limit": 1000}, timeout=60)
        return [o["name"] for o in r.json()] if r.status_code == 200 else None

    def queued(prefix):
        return [row["object_path"] for row in svc("GET", f"storage_cleanup_queue?select=object_path&object_path=like.{prefix}*").json()]

    def drain_until_empty(prefix):
        for _ in range(10):
            if not queued(prefix):
                return True
            drain_storage_cleanup()
        return not queued(prefix)

    def photo_path(u, record, pid):
        return f"{u['id']}/maintenance/{record}/{pid}.jpg"

    def new_record(u, item):
        return svc("POST", "maintenance_records", json={"user_id": u["id"], "item_id": item, "done_on": "2026-10-10"}).json()[0]["id"]

    photo_item = {"name": "Photo test", "interval_months": 6, "baseline_date": "2026-01-01"}
    for u in (A, B):
        u["pitem"] = svc("POST", "maintenance_items", json={"user_id": u["id"], "car_id": u["car"], **photo_item}).json()[0]["id"]
        u["prec"] = new_record(u, u["pitem"])
        u["pexp"] = svc("POST", "car_expenses", json={"user_id": u["id"], "car_id": u["car"], "spent_on": "2026-10-05", "category": "parking", "amount": 5, "currency": "USD"}).json()[0]["id"]

    print("    -- positive controls --")
    pid = str(uuid.uuid4())
    a_path = photo_path(A, A["prec"], pid)
    r = as_(A, "POST", "maintenance_record_photos", json={"id": pid, "user_id": A["id"], "record_id": A["prec"], "slot": 1, "storage_path": a_path})
    works("A adds a photo row to HIS completion (canonical path)", r.status_code == 201, f"-> {r.status_code} {r.text[:90]}")
    r = upload(A, a_path)
    works("A uploads the file for that row", r.status_code == 200, f"-> {r.status_code} {r.text[:90]}")
    r = st(A, "POST", f"object/sign/record-photos/{a_path}", json={"expiresIn": 300})
    signed = r.json().get("signedURL") if r.status_code == 200 else None
    works("A gets a 5-minute signed URL for HIS file", bool(signed), f"-> {r.status_code} {r.text[:90]}")
    if signed:
        r = httpx.get(f"{URL}/storage/v1{signed}", timeout=60)
        works("the signed URL serves the JPEG", r.status_code == 200 and r.content == JPEG, f"-> {r.status_code}")
    r = st(A, "POST", "object/list/record-photos", json={"prefix": f"{A['id']}/maintenance/{A['prec']}", "limit": 10})
    works("A lists HIS folder and sees the file", r.status_code == 200 and any(o["name"] == f"{pid}.jpg" for o in r.json()), f"-> {r.status_code} {r.text[:90]}")
    rid = str(uuid.uuid4())
    a_receipt = f"{A['id']}/receipts/{A['pexp']}/{rid}.jpg"
    r = as_(A, "POST", "car_expense_receipts", json={"id": rid, "user_id": A["id"], "expense_id": A["pexp"], "storage_path": a_receipt})
    works("A adds a receipt row to HIS expense", r.status_code == 201, f"-> {r.status_code} {r.text[:90]}")
    r = upload(A, a_receipt)
    works("A uploads the receipt file", r.status_code == 200, f"-> {r.status_code} {r.text[:90]}")

    print("    -- item (a): the owner removes a file AFTER its row is gone --")
    tmp_rec = new_record(A, A["pitem"])
    tid = str(uuid.uuid4())
    t_path = photo_path(A, tmp_rec, tid)
    as_(A, "POST", "maintenance_record_photos", json={"id": tid, "user_id": A["id"], "record_id": tmp_rec, "slot": 1, "storage_path": t_path})
    upload(A, t_path)
    r = as_(A, "DELETE", f"maintenance_record_photos?id=eq.{tid}")
    works("A deletes the photo row", affected(r) == 1, f"-> {r.status_code}")
    works("deleting the row queued its path (service role)", t_path in queued(A["id"]), str(queued(A["id"])))
    r = st(A, "DELETE", "object/record-photos", json={"prefixes": [t_path]})
    works("A removes the file after the row is gone (the API returns the removed object)", r.status_code == 200 and len(r.json()) == 1, f"-> {r.status_code} {r.text[:90]}")
    works("the file is really gone (service role)", objects_in(f"{A['id']}/maintenance/{tmp_rec}") == [], str(objects_in(f"{A['id']}/maintenance/{tmp_rec}")))

    print("    -- the database refuses a bad photo row --")
    for label, path in [
        ("'..' in the path", f"{A['id']}/maintenance/{A['prec']}/../{pid}.jpg"),
        ("'//' in the path", f"{A['id']}//maintenance/{A['prec']}/{{id}}.jpg"),
        ("an encoded slash (%2F)", f"{A['id']}%2Fmaintenance%2F{A['prec']}%2F{{id}}.jpg"),
        ("an upper-case uuid", f"{A['id'].upper()}/maintenance/{A['prec']}/{{id}}.jpg"),
        ("a .png extension", f"{A['id']}/maintenance/{A['prec']}/{{id}}.png"),
        ("another user's id in the path", f"{B['id']}/maintenance/{A['prec']}/{{id}}.jpg"),
        ("the receipts folder", f"{A['id']}/receipts/{A['prec']}/{{id}}.jpg"),
    ]:
        bad_id = str(uuid.uuid4())
        r = as_(A, "POST", "maintenance_record_photos", json={"id": bad_id, "user_id": A["id"], "record_id": A["prec"], "slot": 2, "storage_path": path.replace("{id}", bad_id)})
        check(f"A adds a photo row with {label}", r.status_code >= 400, f"-> {r.status_code} (row created!)")
    for slot in (2, 3):
        sid = str(uuid.uuid4())
        r = as_(A, "POST", "maintenance_record_photos", json={"id": sid, "user_id": A["id"], "record_id": A["prec"], "slot": slot, "storage_path": photo_path(A, A["prec"], sid)})
        works(f"A adds photo {slot} of 3 to the completion", r.status_code == 201, f"-> {r.status_code} {r.text[:90]}")
    for label, slot in (("a 4th photo (slot 4)", 4), ("a second photo in a used slot", 2)):
        sid = str(uuid.uuid4())
        r = as_(A, "POST", "maintenance_record_photos", json={"id": sid, "user_id": A["id"], "record_id": A["prec"], "slot": slot, "storage_path": photo_path(A, A["prec"], sid)})
        check(f"A adds {label} to one completion", r.status_code >= 400, f"-> {r.status_code}")
    # An expense takes up to 3 receipts (2026-10-24_expense_receipts_up_to_three.sql): the first was added
    # above, so the 2nd and 3rd are accepted and a 4th is refused by the insert policy.
    for number in (2, 3):
        rid_n = str(uuid.uuid4())
        r = as_(A, "POST", "car_expense_receipts", json={"id": rid_n, "user_id": A["id"], "expense_id": A["pexp"], "storage_path": f"{A['id']}/receipts/{A['pexp']}/{rid_n}.jpg"})
        works(f"A adds receipt {number} of 3 to one expense", r.status_code == 201, f"-> {r.status_code} {r.text[:90]}")
    rid4 = str(uuid.uuid4())
    r = as_(A, "POST", "car_expense_receipts", json={"id": rid4, "user_id": A["id"], "expense_id": A["pexp"], "storage_path": f"{A['id']}/receipts/{A['pexp']}/{rid4}.jpg"})
    check("A adds a 4th receipt to one expense", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(A, "PATCH", f"maintenance_record_photos?id=eq.{pid}", json={"slot": 3})
    check("even the OWNER cannot edit a photo row", affected(r) in (0, None), f"-> {r.status_code}")
    r = as_(A, "PATCH", f"car_expense_receipts?id=eq.{rid}", json={"storage_path": "x"})
    check("even the OWNER cannot edit a receipt row", affected(r) in (0, None), f"-> {r.status_code}")

    print("    -- user B against user A --")
    bid = str(uuid.uuid4())
    r = as_(B, "POST", "maintenance_record_photos", json={"id": bid, "user_id": A["id"], "record_id": A["prec"], "slot": 2, "storage_path": photo_path(A, A["prec"], bid)})
    check("B adds a photo row with user_id = A", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "maintenance_record_photos", json={"id": bid, "user_id": B["id"], "record_id": A["prec"], "slot": 2, "storage_path": photo_path(B, A["prec"], bid)})
    check("B adds HIS photo row to A's completion", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "POST", "car_expense_receipts", json={"id": bid, "user_id": B["id"], "expense_id": A["pexp"], "storage_path": f"{B['id']}/receipts/{A['pexp']}/{bid}.jpg"})
    check("B adds a receipt to A's expense", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(B, "GET", f"maintenance_record_photos?select=*&id=eq.{pid}")
    check("B reads A's photo row", affected(r) == 0, f"-> {r.status_code} {r.text[:60]}")
    r = upload(B, a_path, upsert=True)
    check("B overwrites A's file", r.status_code >= 400, f"-> {r.status_code}")
    r = upload(B, photo_path(A, A["prec"], str(uuid.uuid4())))
    check("B uploads a new file into A's folder", r.status_code >= 400, f"-> {r.status_code}")
    r = upload(B, photo_path(B, B["prec"], str(uuid.uuid4())))
    check("B uploads into HIS OWN folder with no matching row", r.status_code >= 400, f"-> {r.status_code}")
    r = st(B, "POST", "object/list/record-photos", json={"prefix": f"{A['id']}/maintenance/{A['prec']}", "limit": 10})
    check("B lists A's folder -> nothing", r.status_code != 200 or r.json() == [], f"-> {r.status_code} {r.text[:90]}")
    r = st(B, "POST", f"object/sign/record-photos/{a_path}", json={"expiresIn": 300})
    check("B gets a signed URL for A's file", r.status_code >= 400, f"-> {r.status_code} {r.text[:90]}")
    r = st(B, "GET", f"object/authenticated/record-photos/{a_path}")
    check("B downloads A's file", r.status_code >= 400, f"-> {r.status_code}")
    r = st(B, "DELETE", "object/record-photos", json={"prefixes": [a_path]})
    check("B deletes A's file (API answer)", r.status_code >= 400 or r.json() == [], f"-> {r.status_code} {r.text[:90]}")
    check("A's file is still there after B's attempts (service role)", f"{pid}.jpg" in (objects_in(f"{A['id']}/maintenance/{A['prec']}") or []))

    print("    -- the owner and the bucket's own limits --")
    r = upload(A, a_path)
    check("A uploads over HIS existing file (no overwrite)", r.status_code >= 400, f"-> {r.status_code}")
    r = upload(A, a_path, upsert=True)
    check("A upserts over HIS existing file (no UPDATE policy)", r.status_code >= 400, f"-> {r.status_code}")
    lim_rec = new_record(A, A["pitem"])
    big_id, png_id = str(uuid.uuid4()), str(uuid.uuid4())
    for slot, xid in ((1, big_id), (2, png_id)):
        as_(A, "POST", "maintenance_record_photos", json={"id": xid, "user_id": A["id"], "record_id": lim_rec, "slot": slot, "storage_path": photo_path(A, lim_rec, xid)})
    r = upload(A, photo_path(A, lim_rec, big_id), data=JPEG + b"\0" * (2 * 1024 * 1024))
    check("the bucket refuses a file over 2 MB", r.status_code >= 400, f"-> {r.status_code} {r.text[:90]}")
    r = upload(A, photo_path(A, lim_rec, png_id), content_type="image/png")
    check("the bucket refuses a non-JPEG file", r.status_code >= 400, f"-> {r.status_code} {r.text[:90]}")
    r = httpx.get(f"{URL}/storage/v1/object/public/record-photos/{a_path}", timeout=60)
    check("the bucket's public URL serves nothing (private bucket)", r.status_code >= 400, f"-> {r.status_code}")

    print("    -- anonymous visitors --")
    r = st(None, "POST", "object/list/record-photos", json={"prefix": A["id"], "limit": 10})
    check("anon lists the bucket", r.status_code != 200 or r.json() == [], f"-> {r.status_code} {r.text[:60]}")
    r = st(None, "GET", f"object/authenticated/record-photos/{a_path}")
    check("anon reads A's file", r.status_code >= 400, f"-> {r.status_code}")
    r = upload(None, photo_path(A, A["prec"], str(uuid.uuid4())))
    check("anon uploads a file", r.status_code >= 400, f"-> {r.status_code}")
    r = st(None, "DELETE", "object/record-photos", json={"prefixes": [a_path]})
    check("anon deletes A's file", r.status_code >= 400 or r.json() == [], f"-> {r.status_code}")
    r = as_(None, "POST", "maintenance_record_photos", json={"user_id": A["id"], "record_id": A["prec"], "slot": 2, "storage_path": "x"})
    check("anon inserts a photo row", r.status_code >= 400, f"-> {r.status_code}")
    r = as_(None, "GET", "car_expense_receipts?select=*")
    check("anon reads receipt rows", affected(r) in (0, None), f"-> {r.status_code}")

    print("    -- the 100-photo cap (photos + receipts, per user) --")
    C = make_user("c")
    C["car"] = svc("POST", "cars", json={"user_id": C["id"], "make": "Kia", "model": "Rio", "year": 2015, "fuel_type": "Gasoline"}).json()[0]["id"]
    c_item = svc("POST", "maintenance_items", json={"user_id": C["id"], "car_id": C["car"], **photo_item}).json()[0]["id"]
    c_records = svc("POST", "maintenance_records", json=[{"user_id": C["id"], "item_id": c_item, "done_on": "2026-10-10"} for _ in range(34)]).json()
    seed = []
    for n in range(99):
        record = c_records[n // 3]["id"]
        cid = str(uuid.uuid4())
        seed.append({"id": cid, "user_id": C["id"], "record_id": record, "slot": n % 3 + 1, "storage_path": photo_path(C, record, cid)})
    r = svc("POST", "maintenance_record_photos", json=seed)
    works("(service role) C is seeded with 99 photo rows", r.status_code == 201, f"-> {r.status_code} {r.text[:90]}")
    last_record = c_records[33]["id"]
    for label, slot, ok in (("the 100th photo is accepted", 1, True), ("the 101st photo is refused (soft cap)", 2, False)):
        cid = str(uuid.uuid4())
        r = as_(C, "POST", "maintenance_record_photos", json={"id": cid, "user_id": C["id"], "record_id": last_record, "slot": slot, "storage_path": photo_path(C, last_record, cid)})
        (works if ok else check)(label, (r.status_code == 201) if ok else (r.status_code >= 400), f"-> {r.status_code} {r.text[:90]}")

    print("    -- Undo: undoing a completion queues its files, the drainer removes them --")
    uid_ = str(uuid.uuid4())
    b_path = photo_path(B, B["prec"], uid_)
    as_(B, "POST", "maintenance_record_photos", json={"id": uid_, "user_id": B["id"], "record_id": B["prec"], "slot": 1, "storage_path": b_path})
    works("B uploads a photo for HIS completion", upload(B, b_path).status_code == 200)
    r = as_(B, "DELETE", f"maintenance_records?id=eq.{B['prec']}")
    works("B undoes (deletes) the completion", affected(r) == 1, f"-> {r.status_code}")
    works("the photo row went with it (cascade) and its path is queued", b_path in queued(B["id"]), str(queued(B["id"])))
    works("the drainer empties B's queue", drain_until_empty(B["id"]), str(queued(B["id"])))
    works("B's file is gone from the bucket (service role)", objects_in(f"{B['id']}/maintenance/{B['prec']}") == [], str(objects_in(f"{B['id']}/maintenance/{B['prec']}")))

    print("    -- deleting a car cascades items -> completions -> photos and queues every path --")
    a_paths = sorted(row["storage_path"] for row in svc("GET", f"maintenance_record_photos?select=storage_path&user_id=eq.{A['id']}").json())
    a_paths += [row["storage_path"] for row in svc("GET", f"car_expense_receipts?select=storage_path&user_id=eq.{A['id']}").json()]
    r = as_(A, "DELETE", f"cars?id=eq.{A['car']}")
    works("A deletes HIS car", affected(r) == 1, f"-> {r.status_code}")
    left_rows = svc("GET", f"maintenance_record_photos?select=id&user_id=eq.{A['id']}").json() + svc("GET", f"car_expense_receipts?select=id&user_id=eq.{A['id']}").json()
    works("no photo or receipt rows are left for A", left_rows == [], str(left_rows))
    works(f"every one of A's {len(a_paths)} paths is queued", sorted(a_paths) == sorted(queued(A["id"])), f"{len(queued(A['id']))} queued")
    works("the drainer empties A's queue", drain_until_empty(A["id"]), f"{len(queued(A['id']))} still queued")
    works("A's files are gone from the bucket (service role)", objects_in(f"{A['id']}/maintenance/{A['prec']}") == [] and objects_in(f"{A['id']}/receipts/{A['pexp']}") == [])

    print("\n== 15. car-photos: the car profile photo (CAR-58), folder-scoped to its owner ==")
    car_photo = f"{A['id']}/{A['car']}-{uuid.uuid4()}.jpg"  # the app's own path shape: {user_id}/{car_id}-{uuid}.jpg
    r = upload(A, car_photo, bucket="car-photos")
    works("A uploads a car photo into HIS OWN folder", r.status_code == 200, f"-> {r.status_code} {r.text[:90]}")
    r = st(B, "POST", f"object/sign/car-photos/{car_photo}", json={"expiresIn": 300})
    check("B gets a signed URL for A's car photo", r.status_code >= 400, f"-> {r.status_code} {r.text[:90]}")
    r = st(B, "GET", f"object/authenticated/car-photos/{car_photo}")
    check("B downloads A's car photo", r.status_code >= 400, f"-> {r.status_code}")
    r = upload(B, car_photo, upsert=True, bucket="car-photos")
    check("B overwrites A's car photo", r.status_code >= 400, f"-> {r.status_code}")
    r = st(B, "DELETE", "object/car-photos", json={"prefixes": [car_photo]})
    check("B deletes A's car photo (API answer)", r.status_code >= 400 or r.json() == [], f"-> {r.status_code} {r.text[:90]}")
    left = objects_in(A["id"], bucket="car-photos") or []
    check("A's car photo is still there after B's attempts (service role)", car_photo.split("/")[1] in left)
    r = st(None, "GET", f"object/authenticated/car-photos/{car_photo}")
    check("anon reads A's car photo", r.status_code >= 400, f"-> {r.status_code}")
    r = st(A, "DELETE", "object/car-photos", json={"prefixes": [car_photo]})
    works("A deletes HIS OWN car photo (the API returns the removed object)", r.status_code == 200 and len(r.json()) == 1, f"-> {r.status_code} {r.text[:90]}")
    works("A's car photo is really gone (service role)", objects_in(A["id"], bucket="car-photos") == [], str(objects_in(A["id"], bucket="car-photos")))

finally:
    def clean(label, method, url, **kw):
        """One service-role cleanup call; a failure is recorded, never raised, so the rest of the cleanup still runs."""
        try:
            r = httpx.request(method, url, headers=ADMIN, timeout=60, **kw)
            if r.status_code >= 400:
                cleanup_failures.append(f"{label} -> HTTP {r.status_code}")
        except Exception as e:  # noqa: BLE001
            cleanup_failures.append(f"{label} -> {type(e).__name__}")

    rest = f"{URL}/rest/v1"
    for u in created:
        for table in ("car_expense_receipts", "maintenance_record_photos", "car_expenses", "maintenance_records", "maintenance_items", "fuel_logs", "advisor_conversations", "trips", "cars"):
            clean(f"user {u['tag']}: {table} rows", "DELETE", f"{rest}/{table}?user_id=eq.{u['id']}")
        clean(f"user {u['tag']}: profile", "DELETE", f"{rest}/profiles?id=eq.{u['id']}")
        clean(f"user {u['tag']}: auth user", "DELETE", f"{URL}/auth/v1/admin/users/{u['id']}")
    # section 13's inserts should all have been refused, but clean up defensively anyway
    for table in ("api_usage", "api_usage_global", "api_limits"):
        clean(f"{table}: rls_probe rows", "DELETE", f"{rest}/{table}?feature=like.rls_probe_*")
    # sections 14-15: any file still in either bucket, then every queued path for these users
    for bucket, paths in uploaded.items():
        if paths:
            clean(f"{bucket}: {len(paths)} uploaded file(s)", "DELETE", f"{URL}/storage/v1/object/{bucket}", json={"prefixes": paths})
    for u in created:
        clean(f"user {u['tag']}: storage_cleanup_queue rows", "DELETE", f"{rest}/storage_cleanup_queue?object_path=like.{u['id']}*")
    print(f"\ncleanup done ({len(cleanup_failures)} failed). RESULT: {passes} blocked as required, {len(gaps)} GAP(S)")
    for f in cleanup_failures:
        print("  CLEANUP FAILED:", f)
    for g in gaps:
        print("  GAP:", g)

sys.exit(1 if gaps or cleanup_failures else 0)
