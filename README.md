# CarSage

## Overview

**CarSage is a web companion app for everyday car owners.** Save your car once, then plan trips by their real fuel cost, log fill-ups, keep track of service and expenses, and ask an AI advisor whether a car problem is something you can fix yourself or a job for a mechanic.

It was built as a capstone project (React + FastAPI + Supabase). Fuel prices are tuned for Lebanon; everything else works anywhere Google Maps does.

## Contents

- [Overview](#overview)
- [Main features](#main-features)
- [Technologies used](#technologies-used)
- [How it fits together](#how-it-fits-together)
- [Install and run](#install-and-run)
- [Environment variables](#environment-variables)
- [Database setup](#database-setup)
- [How to use CarSage](#how-to-use-carsage)
- [API reference](#api-reference)
- [Testing](#testing)
- [Deployment](#deployment)
- [Project structure](#project-structure)
- [Documentation](#documentation)

## Main features

| Feature | What it does |
|---|---|
| **Car Onboarding** | Add your car with a short form. Type the make, model and year and CarSage fills in engine type, fuel efficiency, cylinders, drivetrain, transmission and fuel tank size for you. You can change any of it. |
| **Car Profile** | See every saved spec for your car, edit any of them (including whether it fills up with Gasoline 95 or 98), or delete the car. |
| **Trip Planner** | Enter where you start and where you are going. You get the distance, the driving time with live traffic, the fuel cost, and the cost of a full tank, plus a map of the route. It compares light traffic with current traffic. Your five most recent trips for the car are listed underneath, and you can delete any of them. Once your Fuel Log has enough full-tank fill-ups, the estimate uses your car's real fuel economy instead of the rated one. |
| **AI Advisor** | Describe a car problem in plain words. You get a clear "DIY Fixable" or "See a Mechanic" verdict with short guidance, and a tutorial video for DIY fixes. Answers are checked against official US recall and complaint data first. Your conversation is saved. |
| **Fuel Log** | Log each time you fill your tank (date, liters, cost, and optionally the odometer reading and whether the tank was full). Each car has its own log, newest first, with the price you paid per liter and per 20 liters (the canister size Lebanese pump prices are quoted in) for every fill-up. Between full tanks CarSage works out your real km/L, and you can delete a fill-up you entered by mistake. |
| **Maintenance** | Keep a list of recurring service items for each car, such as an oil change, tires or the yearly inspection. Set how often each is due (by kilometers, by months, or both) and see which are Overdue, Due soon or OK (or asked for an odometer reading, when a distance-based item has none to count from). Mark an item as done when you have had it serviced. |
| **Expenses** | Record the costs that are not fuel (repairs, insurance, parking, car washes and more) and see what your car costs you each month, fuel included. |
| **Arabic** | The button in the header switches the app to Arabic, laid out right to left. Privacy and Terms stay in English. For developers: new texts go through `t()` or `rich()` and need an entry in `frontend/src/i18n/ar.js`. |

Supporting screens: Landing page, Sign Up / Log In, and a Dashboard. For your active car it shows the odometer, real fuel economy, last fill-up, next service, fuel cost per km and the price of a full tank today. Below that are this month's costs and the maintenance due across all your cars, and how often DIY suggestions worked.

## Technologies used

| Layer | Technology |
|---|---|
| Frontend | [React](https://react.dev) 19, [Vite](https://vite.dev), React Router, `@supabase/supabase-js` |
| Backend service | [FastAPI](https://fastapi.tiangolo.com) (Python 3.13), `httpx`, Uvicorn |
| Database and login | [Supabase](https://supabase.com): PostgreSQL, Supabase Auth, Row Level Security |
| Maps | Google Maps Platform: Directions API (backend), Places API (New) and Maps Static API (browser) |
| AI (LLM) | Google Gemini (`gemini-3.6-flash`) as the primary model, with automatic fallback to Groq (`openai/gpt-oss-120b`). Both have free tiers. |
| Vehicle data | NHTSA vPIC, Recalls and Complaints APIs; API Ninjas Cars API; fueleconomy.gov; auto-data.net (tank size) |
| Other | YouTube Data API v3 (DIY videos); Lebanese fuel prices from IPT Lebanon, then LBCI and L'Orient Today |
| Testing | pytest (backend), Vitest and Testing Library (frontend) |

## How it fits together

```
 Browser (React)
   │  ├── login, cars, saved chats ──────►  Supabase (Auth + Postgres, protected by Row Level Security)
   │  └── trip estimates, AI advice,
   │      spec autofill (with login token) ─►  FastAPI service ──► Google Maps, Gemini/Groq, NHTSA, ...
   │                                              │
   │                                              └── checks the login token, then reads/writes Supabase
   └── address suggestions, route map ────►  Google Maps (browser key)
```

The browser talks to Supabase directly for simple reads and writes; Row Level Security makes sure each person can only touch their own rows. Anything that needs a secret key or an outside service goes through the FastAPI service, which first verifies who is calling.

## Install and run

### Prerequisites

- **Git**
- **Node.js** with npm (developed and tested on Node 24)
- **Python 3.13** (the same version the Docker image uses)
- A free **Supabase** project. See [Database setup](#database-setup).
- API keys for the services listed under [Environment variables](#environment-variables). Only Supabase, Google Maps (Directions) and Gemini are required to start the backend; the rest are optional.

### 1. Get the code

```bash
git clone <this repository's URL>
cd carsage
```

### 2. Set up the database

Follow [Database setup](#database-setup) first. The app cannot log anyone in until the tables exist.

### 3. Run the FastAPI service

```bash
cd backend
python -m venv .venv
.venv\Scripts\activate            # Windows (PowerShell / cmd)
# source .venv/bin/activate       # macOS / Linux
pip install -r requirements.txt
copy .env.example .env            # macOS / Linux: cp .env.example .env
# open .env and fill in the values (see "Environment variables")
uvicorn app.main:app --reload --port 8000
```

Check it is running: open <http://localhost:8000/health>. You should see `{"status":"ok","database":"connected"}`. Interactive API docs are at <http://localhost:8000/docs> while developing.

If a required variable is missing the service stops at start-up and names the variable.

### 4. Run the frontend

In a second terminal:

```bash
cd frontend
npm install
copy .env.example .env            # macOS / Linux: cp .env.example .env
# open .env and fill in the values
npm run dev
```

Open <http://localhost:5173>.

Useful frontend scripts: `npm run dev` (dev server), `npm run build` (production build into `frontend/dist`), `npm test` (tests), `npm run lint` (linter), `npm run preview` (serve the production build locally).

## Environment variables

Copy each `.env.example` to `.env` and fill it in. **Never commit a `.env` file**: they are git-ignored, and `backend/scripts/scan_secrets.py` checks for leaked secrets. No real values appear in this README.

### Backend (`backend/.env`)

| Variable | Required | What it is |
|---|---|---|
| `SUPABASE_URL` | Yes | Your Supabase project URL (Project Settings → API). |
| `LBP_PER_USD` | No | LBP per USD. Defaults to 89,700. |
| `SUPABASE_SERVICE_KEY` | Yes | The Supabase **service role** key. It bypasses Row Level Security, so keep it on the server only and never put it in the frontend. |
| `GOOGLE_MAPS_API_KEY` | Yes | Google Cloud key with the **Directions API** enabled. Used for routes and traffic-adjusted travel time. |
| `GEMINI_API_KEY` | Yes | Google AI Studio key for the AI Advisor (primary model) and the tank-size estimate fallback. |
| `GEMINI_VISION_API_KEY` | No | A separate Gemini key just for vision calls (the fuel-log camera). Without it, those calls reuse `GEMINI_API_KEY`. |
| `GROQ_API_KEY` | No | Groq key. If Gemini is busy or unavailable the AI Advisor falls back to Groq. Without it, that case shows a clear error instead. |
| `API_NINJAS_KEY` | No | API Ninjas key for car spec autofill (cylinders, drivetrain, transmission). Without it the form is simply filled in by hand or from the other free sources. |
| `YOUTUBE_API_KEY` | No | YouTube Data API v3 key for DIY video suggestions. Without it the advisor answers without a video. |
| `ALLOWED_ORIGINS` | Yes for browser use | Comma-separated list of frontend addresses allowed to call the API, for example `http://localhost:5173`. Anything not listed is refused by the browser. |

### Frontend (`frontend/.env`)

These are baked into the page at build time and are visible to anyone who opens the site, so only put public values here.

| Variable | Required | What it is |
|---|---|---|
| `VITE_SUPABASE_URL` | Yes | Your Supabase project URL. |
| `VITE_SUPABASE_ANON_KEY` | Yes | The Supabase **anon** (public) key. Never the service role key. |
| `VITE_LBP_PER_USD` | No | Match the backend rate when building the frontend. |
| `VITE_API_BASE_URL` | Yes | Where the FastAPI service is running, for example `http://localhost:8000`. |
| `VITE_GOOGLE_MAPS_API_KEY` | No | A separate, browser-only Google key with **Places API (New)** and **Maps Static API** enabled. Without it, address suggestions and the route map are simply hidden. Restrict this key to your site's address (HTTP referrer) in Google Cloud Console, because anyone can read it. |

Use two separate Google keys: the backend one (Directions, kept secret) and the browser one (restricted by referrer).

## Database setup

CarSage uses a Supabase project (PostgreSQL + Auth). The database is described by SQL migrations kept in [`docs/db_migrations/`](docs/db_migrations/). They match what was applied to the project, so running them in order recreates the same database.

1. **Create a project** at [supabase.com](https://supabase.com) (the free plan is enough).
2. **Auth:** email sign-in is on by default. Whether new users must confirm their email is your choice (Authentication → Sign In / Providers); the app works either way.
3. **Run the migrations in order.** Open the **SQL Editor**, and for each file below, paste its contents and run it. Do them in this order, one after another:

| # | File | What it does |
|---|---|---|
| 1 | `2026-09-11_01_create_profiles_table.sql` | `profiles` table, its Row Level Security policies, and a trigger that creates a profile whenever someone signs up. |
| 2 | `2026-09-11_02_create_cars_table.sql` | `cars` table with owner-only policies. |
| 3 | `2026-09-11_03_create_trips_table.sql` | `trips` table with owner-only policies. |
| 4 | `2026-09-11_04_create_advisor_tables.sql` | `advisor_conversations` and `advisor_messages` tables with owner-only policies. |
| 5 | `2026-09-11_05_harden_handle_new_user.sql` | Locks down the sign-up trigger function. |
| 6 | `2026-09-11_06_revoke_public_execute_handle_new_user.sql` | Removes public access to that function. |
| 7 | `2026-09-16_create_fuel_prices_table.sql` | `fuel_prices` cache table (used only by the backend). |
| 8 | `2026-09-17_add_car_spec_autofill_columns.sql` | Adds cylinders, drivetrain and transmission to `cars`. |
| 9 | `2026-09-18_add_advisor_messages_video_columns.sql` | Adds the DIY video link and title to `advisor_messages`. |
| 10 | `2026-09-19_add_cars_fuel_tank_capacity_liters.sql` | Adds fuel tank capacity to `cars`. |
| 11 | `2026-09-19_cars_fuel_tank_capacity_range_check.sql` | Limits tank capacity to 5 to 200 litres. |
| 12 | `2026-09-20_car23_input_validation_constraints.sql` | Database-level input limits (lengths, ranges, allowed fuel types) and `fuel_type` required. |
| 13 | `2026-09-20_car24_access_control_hardening.sql` | A trip or conversation may only point at the caller's own car; removes unneeded table privileges. |
| 14 | `2026-09-21_car53_fuel_logs.sql` | `fuel_logs` table for the Fuel Log: owner-only read and add, a fill-up may only point at the caller's own car, and limits on liters, cost, currency and date. |
| 15 | `2026-09-22_diy_fix_tracking.sql` | Adds `marked_fixed` to `advisor_messages` (was the AI Advisor's DIY suggestion confirmed fixed?), a policy letting a user record that on their own messages, and a grant scoped to just that one column. |
| 16 | `2026-09-25_profiles_default_car.sql` | Adds `default_car_id` to `profiles` (which car Car Profile shows by default) — nullable, set null if that car is deleted. |
| 17 | `2026-10-01_add_cars_photo_path.sql` | Adds `photo_path` to `cars` (the storage key of its photo, if one was added). |
| 18 | `2026-10-01_car_photos_storage_rls.sql` | Row Level Security policies on the `car-photos` Storage bucket: a user may only read, add, replace or delete objects inside their own `{user_id}/` folder. (No `bucket_id` foreign key exists, so this runs cleanly before file 19 creates that bucket.) |
| 19 | `2026-10-01_create_car_photos_bucket.sql` | Creates the private `car-photos` Storage bucket (8 MB limit, JPEG/PNG/WEBP/HEIC/HEIF only). |
| 20 | `2026-10-19_car61_fuel_logs_odometer_km.sql` | Adds an optional `odometer_km` (whole km, 1 to 2,000,000) to `fuel_logs`, used to work out real km/L between fill-ups. |
| 21 | `2026-10-19_car62_maintenance_tracking.sql` | `maintenance_items` (a car's recurring service items, due by km and/or months) and `maintenance_records` (each time one was done; no edits, the owner may undo one), both owner-only, an item may only belong to the caller's own car, and a completion only to the caller's own item. |
| 22 | `2026-10-20_ai_camera_usage_limits.sql` | `api_limits` (the one source of truth for every AI/camera feature's daily caps), `api_usage` and `api_usage_global` (per-user and shared daily counters, atomically enforced by a trigger on each table). Service-key only — RLS on, no policies, no grants to `anon`/`authenticated`. |
| 23 | `2026-10-20_car64_car_expenses.sql` | `car_expenses`: a car's non-fuel costs (date, category from a fixed list, amount and currency as typed, optional note), owner-only, an expense only on the caller's own car, no edits (the owner may delete one). |
| 24 | `2026-10-21_record_photos_storage.sql` | Photos you attach to a maintenance completion (`maintenance_record_photos`, up to 3) or an expense (`car_expense_receipts`, one as first written; file 26 raises it to 3), the private `record-photos` bucket (2 MB, JPEG only) and its Storage policies, and `storage_cleanup_queue`, filled by a trigger whenever a photo row is deleted so the backend can remove the file. Rows can be added and deleted, never edited; 100 photos per user. |
| 25 | `2026-10-21_remove_registration_scan_limit.sql` | Data only: deletes the `registration_scan` row from `api_limits` (that feature was removed). Run in the SQL editor, so it has no migration-history version. |
| 26 | `2026-10-24_expense_receipts_up_to_three.sql` | An expense can have up to 3 receipt photos (it was 1): drops the unique constraint on `car_expense_receipts.expense_id`, makes `(expense_id, storage_path)` unique, and recreates the insert policy so the database still refuses a 4th receipt on one expense. Run in the SQL editor, so it has no migration-history version. It can be rolled back only while no expense has more than one receipt. |
| 27 | `2026-10-24_vin_format_check.sql` | A VIN on `cars` is empty or exactly 17 letters and digits with no I, O or Q (either case): a `check` constraint added `NOT VALID`, so new and updated rows are checked and existing rows are not scanned. Run in the SQL editor, so it has no migration-history version. Roll back by dropping `cars_vin_format_check`. |
| 28 | `2026-11-26_fuel_logs_owner_delete.sql` | The owner of a fill-up may delete it: a delete policy on `fuel_logs` scoped to the caller's own rows, and the matching delete grant. Run in the SQL editor, so it has no migration-history version. Roll back by dropping the policy and revoking the grant. |
| 29 | `2026-12-02_trip_estimate_spec_lookup_limits.sql` | Data only: adds `trip_estimate` and `spec_lookup` rows to `api_limits` (40 per user per day each, no global cap), the daily caps on Trip Planner estimates and the Car Onboarding spec lookup. Must run before the backend that uses them is deployed: a feature with no row is refused every time. Run in the SQL editor, so it has no migration-history version. Roll back (only after reverting that backend) by deleting the two rows. |
| 30 | `2026-12-03_full_tank.sql` | Apply before deploying the new clients. Older records remain unconfirmed. |
| 31 | `2026-12-04_fuel_log_edits.sql` | Allows owners to correct fill-ups while keeping ownership and car identity fixed. |
| 32 | `2026-12-19_cars_preferred_fuel_grade.sql` | Adds the optional gasoline grade (95 or 98) per car. Apply before deploying the new clients and backend. |

   The file names sort in the order they must be run. Files 1 to 11 are verbatim copies of the migration history; files 12 to 27 were checked against what is applied to the project.
4. **Copy your keys** (Project Settings → API): the project URL, the `anon` key (frontend) and the `service_role` key (backend only) into the two `.env` files.
5. **Check it worked.** In the Table Editor you should see `profiles`, `cars`, `trips`, `advisor_conversations`, `advisor_messages`, `fuel_prices`, `fuel_logs`, `maintenance_items`, `maintenance_records`, `car_expenses`, `api_limits`, `api_usage`, `api_usage_global`, `maintenance_record_photos`, `car_expense_receipts` and `storage_cleanup_queue`, each with Row Level Security **enabled**. In the Storage section you should see private `car-photos` and `record-photos` buckets. To be thorough, run the access-control check (it creates and deletes two throwaway users):

   ```bash
   cd backend
   .venv\Scripts\python scripts\verify_rls.py     # macOS / Linux: .venv/bin/python
   ```

   It should end with every check passing and no gaps.

The `fuel_prices` table starts empty; the backend checks it at startup and on demand. The PDF in `docs/CarSage_ERD.pdf` is the schema as submitted for planning; the migrations above are the current, complete description of the database.

## How to use CarSage

1. **Sign up.** Choose **Sign Up**, enter an email and a password of at least 6 characters. If your project requires email confirmation, click the link in the email, then **Log In**. You land on the **Dashboard**.
2. **Add your car** (Car Onboarding). From the Dashboard choose **Add Your Car** (or **Add Another Car**).
   - Fill in **Make**, **Model**, **Year** and **Fuel Type**. These four are required.
   - Use the make's official spelling, for example `Mercedes-Benz` rather than `Mercedes Benz`. Once make, model and year are filled in, the remaining specs (engine, fuel efficiency, cylinders, drivetrain, transmission, tank size) fill themselves in when the sources know your car. A short note under the tank size says where that figure came from; please check it. Anything you type yourself is never overwritten.
   - Choose **Add Car**. You are taken to the car's profile.
3. **View or edit your car** (Car Profile). The profile lists every spec. Choose **Edit** to change any field and **Save** (or **Cancel** to discard). **Delete Car** asks you to confirm and permanently deletes that car's trips, fill-ups, maintenance items and history, expenses and photos. Your AI Advisor conversations are not deleted, but you can no longer open them in the app.
4. **Plan a trip** (Trip Planner).
   - Pick the car (a selector appears when you have more than one).
   - Enter the **Starting Location** and the **Destination**. Address suggestions appear as you type. Both are needed to plan a route.
   - Optional: open **Advanced options** to change the fuel price (Lebanese pounds per litre, filled in from the latest published price) or the tank size.
   - Choose **Plan Trip**. You get the fuel cost for light traffic and for current traffic, the driving time with a Light / Moderate / Heavy traffic label, the distance, the cost of a full tank, and a map of the route. The current pump price for your car's fuel is shown under **Advanced options**, and every price shows both currencies; see **Choose your currency** below.
5. **Ask the AI Advisor.**
   - Pick the car (if you have several).
   - Describe the problem, or tap an example such as "Squeaking brakes at low speed", and choose **Send**. Use real words: at least three letters and up to 1,000 characters.
   - You get a **DIY Fixable** badge with numbered steps (and a "Watch on YouTube" video when one is found) or a **See a Mechanic** badge with guidance. If the problem matches an open recall or a pattern of owner complaints for your car, the advisor points you to a mechanic. Your conversation is saved and reloads next time.
   - The advice is a starting point, not a professional diagnosis.
6. **Choose your currency.** The **USD | LBP** switch in the header (shown on the Dashboard, Trip Planner, Fuel Log and Expenses, the screens that display prices) picks which currency every price shows first, in bold, with the other in parentheses. It applies everywhere at once (the Dashboard, the Trip Planner's pump price, fuel and tank costs, the Fuel Log and Expenses) and your choice is remembered in this browser. Prices default to 89,700 LBP per USD. Set both rate variables together when changing that value.
7. **Log your fuel fill-ups** (Fuel Log). Open **Fuel Log** from the Dashboard or the header.
   - Pick the car (if you have several); every car keeps its own log. The form starts closed: choose **Log a fill-up** to open it.
   - **Weekly fuel prices** shows Lebanon’s Tuesday and Friday prices per 20 L. Switch USD and LBP in the header. Expand **Price history** to view saved prices by grade over one, three, six or twelve months.
   - The estimates use Diesel for diesel cars and Gasoline 95 as the petrol default. The last fill comparison uses the recorded volume and the most recent price on or before the fill date, up to the next scheduled update. A price drop shows potential savings on a full tank.
   - Enter the **Date** (today by default), the **Liters** and the **Cost**, choose whether the cost is in USD or LBP (it starts on the currency you picked in the header), and choose **Add Fill-Up**. All three are required and must be greater than 0; the date can't be in the future.
   - Mark **Filled to full** and enter the odometer when the tank is full. Log every partial fill too. Older entries have no confirmed tank level and cannot start or end a measurement.
   - Fuel economy uses total distance divided by total liters between confirmed full tanks, excluding the starting fill. For example, 500 km with a 10 L top-up and a 30 L final fill gives 12.5 km/L. Trip Planner uses rated economy until at least three complete intervals cover at least 500 km. Missing a top-up can overstate economy.
   - **History month** starts on the current local month. The chart and table show only that month. Monthly average price is total spend divided by total volume. Measurements can span months. A car with no fill-ups yet shows an **Add your first fill-up** prompt.
   - Choose **Edit** to correct a record, including an older full tank. Confirm only tanks you know were full and provide the odometer reading. Use **Save changes** to recalculate totals.
   - Spending compares the selected month with the entire previous calendar month. Consumption compares the latest complete interval ending that month against the distance-weighted L/100 km of the three preceding intervals. An increase of 20% or more prompts a check for missing fuel or incorrect readings.
8. **Track service** (Maintenance). Open **Maintenance** from the **Manage car** menu.
   - Under **Add an item**, pick a preset such as an oil change, or choose a custom one, then set how often it is due in km, months or both, and save.
   - Each item shows Overdue, Due soon or OK. When you have had it serviced, choose **Mark as done**; the history keeps every completion, and you can undo one.
9. **Record other costs** (Expenses). Open **Expenses** from the **Manage car** menu.
   - Enter the **Date**, **Category** and **Amount** (a note is optional), choose the currency, and choose **Add Expense**.
   - The month summary and chart add your fill-ups to these costs, so you see what the car costs you each month.
10. **Log out** from the header when you are done.

## API reference

The FastAPI service is used by the frontend; it is not meant to be called by hand, but this is what it offers. Every route except `/health` requires a valid login token (`Authorization: Bearer <token>`) and answers `401` without one.

| Method and path | What it does |
|---|---|
| `GET /health` | Reports whether the service and its database are reachable. Public. |
| `POST /trip-planner/estimate` | The full trip estimate for one of your cars; saves the trip. |
| `GET /trip-planner/fuel-prices` | Current fuel prices per fuel type (LBP and USD). Add `?history=true` for daily observations by grade in Beirut time. |
| `GET /cars/spec-suggestions` | Best-effort spec autofill for a make, model and year. |
| `POST /ai-advisor/classify` | Sends a described problem to the AI Advisor and saves the conversation. `"language": "ar"` gets the answer in Arabic. |
| `POST /fuel-log/scan-pump` | Reads a photographed fuel pump display and extracts liters, total price and currency. |
| `POST /fuel-log/scan-odometer` | Reads a photographed odometer display and extracts the reading. |
| `POST /expenses/scan-receipt` | Reads a photographed receipt and extracts the total, its currency and the date. |
| `POST /ai-advisor/scan-photo` | Looks at a photo of a dashboard light, a lamp or a visible car problem and returns a sentence for you to edit before sending (from a fixed list, or a short cleaned description), or a plain message. |

Errors are always short, plain messages; the service never returns stack traces or internal details.

## Testing

```bash
# Backend (from backend/, with the virtual environment active)
pytest

# Frontend (from frontend/)
npm test
npm run lint
```

No test needs real keys or the network: outside services are mocked.

Security re-checks that do use a real project (run them before a release or after any database or auth change; each cleans up after itself):

```bash
cd backend       # on macOS / Linux use .venv/bin/python instead of .venv\Scripts\python
.venv\Scripts\python scripts\verify_rls.py            # database access rules, two throwaway users
.venv\Scripts\python scripts\verify_backend_auth.py   # login checks against the running API (start it first)
.venv\Scripts\python scripts\scan_secrets.py          # looks for leaked keys in the code and the whole git history
```

One end-to-end check, `frontend/e2e/smoke.mjs`, drives the real app in a browser with a dedicated test account, adds one expense and deletes it. It is run by hand only: the top of the file says how.

## Deployment

Run migrations 30, 31 and 32 in order before deploying the updated app. The backend checks Lebanon's fuel prices on Tuesday and Friday at 10:15 UTC and catches up on startup. It accepts complete, dated bulletins for 95, 98 and diesel, dividing each 20 L price by 20. If IPT is unavailable or outdated, the backend checks LBCI's Arabic fuel bulletins and then L'Orient Today. If all three fail, CarSage leaves cached prices in place and triggers hourly retries while the server is awake.

The GitHub Actions workflow in `.github/workflows/fuel-prices.yml` wakes the Render service on both days at 10:23 and 14:23 UTC. The second wake covers late releases. Scheduled workflows require Actions enabled on the default branch. The workflow checks `/health?fuel=true` for connectivity and fresh prices for every grade. A stale or incomplete snapshot fails the wake job after four attempts. API requests read stored prices directly while the worker refreshes them. With no price for a grade, drivers can enter a manual override. Verify a publication by checking the three latest fuel price rows and their source dates in Supabase. Change the health URL if the host changes.

**CarSage is live.**

| Part | Host | Live address |
|---|---|---|
| Frontend | Netlify | https://carsage.netlify.app |
| FastAPI service | Render | https://carsage-cp21.onrender.com |
| Database and login | Supabase (hosted, project `ehjvbkhoafldqfsivtrn`) | managed by Supabase |

Deployed as:

- **FastAPI service (Render).** Built from `backend/Dockerfile` (Docker runtime, root directory `backend`, Dockerfile path `backend/Dockerfile`). The backend variables from the table above are set as environment variables on Render; the image never contains secrets. `ALLOWED_ORIGINS` is set to the Netlify address above. Health check path: `/health`.
- **Frontend (Netlify).** Built from `frontend/` (base directory `frontend`, build command `npm run build`, publish directory `dist`). The `VITE_*` variables are set on Netlify and baked in at build time. `frontend/public/_redirects` serves `index.html` for every path so page refreshes on routes such as `/dashboard` work.
- **After deploying:** the Netlify address is set as the Site URL in Supabase (Authentication → URL Configuration), and added to the browser Google key's allowed referrers. Fuel price lookup from the host is still worth re-checking periodically — the price source sits behind Cloudflare, which can treat a hosting provider's address differently from a laptop; if it's blocked the app keeps using the last saved price instead of failing.

## Project structure

```
carsage/
├── frontend/          React app (Vite)
│   └── src/           pages, components, auth, shared helpers
├── backend/           FastAPI service
│   ├── app/           routers (API routes) and services (Google Maps, AI, NHTSA, ...)
│   ├── tests/         pytest suite
│   └── scripts/       security re-check scripts
├── docs/              planning documents, design references and database migrations
│   └── db_migrations/ the SQL that builds the database, in run order
├── CLAUDE.md          project rules and context
└── README.md          this file
```

`docs/FILE_INDEX.md` has a one-line description of every file.

## Documentation

- [`docs/FILE_INDEX.md`](docs/FILE_INDEX.md): what every file is for
- [`docs/CarSage_BRD.pdf`](docs/CarSage_BRD.pdf): business requirements
- [`docs/CarSage_Wireframes.pdf`](docs/CarSage_Wireframes.pdf): screens and user flow
- [`docs/CarSage_ERD.pdf`](docs/CarSage_ERD.pdf): database design as submitted
- [`backend/README.md`](backend/README.md) and [`frontend/README.md`](frontend/README.md): short notes for each part
- [Jira board](https://mohamaddib.atlassian.net/jira/software/projects/CAR/boards/67/backlog): the project's tasks and acceptance criteria

Author: Mohamad Dib.
