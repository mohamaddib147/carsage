// End-to-end check of the real app (PLAN-30): log in, see the car, add an expense, delete it, log out.
// Run by hand only. It writes ONE expense to the Supabase project named in frontend/.env, then deletes it through the app.
//
// Before the first run: in CarSage, create an account used only for this, confirm its email, and add one car to it.
// Never use your own account. If Playwright says its browser is missing: npx playwright install chromium
//
// Run it from frontend/ in PowerShell (typing the password at the prompt keeps it out of the command history):
//   $env:E2E_EMAIL = Read-Host "Test account email"
//   $env:E2E_PASSWORD = [Net.NetworkCredential]::new("", (Read-Host "Test account password" -AsSecureString)).Password
//   node e2e/smoke.mjs
// Close that PowerShell window afterwards; it forgets both values.
//
// It makes its own production build (into dist/) and serves it on port 4451, so no dev server is needed or touched.
// Exit code: 0 passed; 1 failed, no test expense left behind; 2 failed and a test expense MAY be left (the message names it).

import { randomUUID } from "node:crypto";
import path from "node:path";
import { chromium } from "playwright";
import { build, preview } from "vite";

const PORT = 4451;
const BASE = `http://127.0.0.1:${PORT}`;
const AMOUNT = 1.23;
const SAVE_WAIT_MS = 60_000;
const RECHECK_MS = 10_000;
const NOTE = `QA test ${randomUUID()}`;

const { E2E_EMAIL, E2E_PASSWORD } = process.env;
if (!E2E_EMAIL?.trim() || !E2E_PASSWORD) {
  console.error("Not started: set E2E_EMAIL and E2E_PASSWORD to the test account first. The top of e2e/smoke.mjs shows how.");
  process.exit(1);
}

let server;
let browser;
let page;
let currentStep;
let interrupted = false;
// True from the moment the save is sent until a fresh page load shows the row is gone: a save can succeed even when its reply is lost.
let expenseMayExist = false;
// The server's reply to that save: a promise that gives null if the connection failed.
let saveReply;

// Without this, Ctrl+C would end the script before the test expense is deleted. A second Ctrl+C stops at once.
process.on("SIGINT", () => {
  if (interrupted) {
    process.exitCode = 1;
    if (expenseMayExist) warnLeftBehind("stopped with Ctrl+C before it was deleted");
    process.exit();
  }
  interrupted = true;
});

/**
 * Runs one named step and prints it once it has passed.
 * @param {string} name
 * @param {() => Promise<void>} action
 * @returns {Promise<void>}
 */
async function step(name, action) {
  currentStep = name;
  if (interrupted) throw new Error("stopped with Ctrl+C");
  await action();
  console.log(`  ok  ${name}`);
}

/**
 * Waits for what should appear, but fails at once, with the app's own words, if its error appears instead.
 * @param {import('playwright').Locator} wanted
 * @param {import('playwright').Locator} [trouble]
 * @returns {Promise<void>}
 */
async function expectShown(wanted, trouble = page.locator(".auth-form__error")) {
  await wanted.or(trouble).first().waitFor();
  if (!(await wanted.first().isVisible())) throw new Error(`the app says "${await trouble.first().innerText()}"`);
}

/** @returns {import('playwright').Locator} the table row whose note is exactly this run's note, never any other row */
function testRow() {
  return page.getByRole("row").filter({ has: page.getByRole("cell", { name: NOTE, exact: true }) });
}

/**
 * Reads "Total this month" once the costs have loaded. The list is drawn at the same moment, so it is ready too.
 * @returns {Promise<number>} US dollars (a new browser shows dollars first), 0 when nothing is logged this month
 */
async function readTotal() {
  const total = page.locator(".costs-summary__value .price__primary");
  await expectShown(total.or(page.locator(".costs-empty")));
  return (await total.count()) ? Number((await total.innerText()).replace(/[$,]/g, "")) : 0;
}

/** Loads Expenses from the database again. @returns {Promise<number>} the month total */
async function openExpenses() {
  await page.goto(`${BASE}/expenses`);
  return readTotal();
}

/** Deletes this run's expense with the app's own buttons. @returns {Promise<void>} */
async function deleteTestRow() {
  await testRow().getByRole("button", { name: /^Delete the / }).click();
  await testRow().getByRole("button", { name: "Delete", exact: true }).click();
  await expectShown(page.getByRole("status").filter({ hasText: "deleted." }));
}

/**
 * Checks on a fresh page load that this run's expense is gone.
 * @returns {Promise<number>} the month total
 */
async function confirmGone() {
  const total = await openExpenses();
  if (await testRow().count()) throw new Error("the test expense is still in the list");
  expenseMayExist = false;
  return total;
}

/** The whole journey, in order. @returns {Promise<void>} */
async function journey() {
  let before;

  await step("log in through the form", async () => {
    await page.goto(`${BASE}/login`);
    await page.getByLabel("Email", { exact: true }).fill(E2E_EMAIL);
    await page.getByLabel("Password", { exact: true }).fill(E2E_PASSWORD);
    await page.getByRole("button", { name: "Log In", exact: true }).click();
    await expectShown(page.getByRole("button", { name: "Log Out" }));
    await page.waitForURL(`${BASE}/dashboard`);
  });
  await step("Dashboard shows the test car", () =>
    expectShown(page.locator(".dashboard-hero__name"), page.locator(".dashboard-hero__empty-title, .dashboard-hero .dashboard-error")));
  await step("add an expense", async () => {
    before = await openExpenses();
    await page.getByLabel("Category *", { exact: true }).selectOption("other");
    await page.getByLabel("Amount *", { exact: true }).fill(String(AMOUNT));
    await page.getByLabel("Currency of the amount").selectOption("USD");
    await page.getByLabel("Note", { exact: true }).fill(NOTE);
    await page.getByRole("button", { name: "Add Expense" }).click();
    await expectShown(page.getByRole("status").filter({ hasText: "expense added." }));
  });
  await step("it is in the list and in the month total", async () => {
    const after = await readTotal();
    if ((await testRow().count()) !== 1) throw new Error("the test expense is not in the list");
    // Totals are shown in whole cents, so amounts logged in LBP can shift the difference by one cent.
    if (!(Math.abs(after - before - AMOUNT) < 0.015)) throw new Error(`the month total went from $${before} to $${after}, expected $${AMOUNT} more`);
  });
  await step("delete it", deleteTestRow);
  await step("it is gone and the month total is back", async () => {
    const total = await confirmGone();
    if (total !== before) throw new Error(`the month total is $${total}, but it was $${before} before the test`);
  });
  await step("log out", async () => {
    await page.getByRole("button", { name: "Log Out" }).click();
    await page.waitForURL(`${BASE}/login`);
  });
  await step("Dashboard now sends you to Log In", async () => {
    await page.goto(`${BASE}/dashboard`);
    await page.waitForURL(`${BASE}/login`);
    await page.getByRole("button", { name: "Log In", exact: true }).waitFor();
  });
}

/** Remembers the reply to the request that saves the expense. @param {import('playwright').Request} request */
function watchForSave(request) {
  if (request.method() !== "POST" || !request.url().includes("/rest/v1/car_expenses")) return;
  expenseMayExist = true;
  saveReply = request.response().catch(() => null);
}

/** Says loudly which row may be left in the account, and makes the exit code 2. @param {string} reason */
function warnLeftBehind(reason) {
  process.exitCode = 2;
  console.error(`\n!!! A TEST EXPENSE MAY STILL BE IN THE ACCOUNT: ${reason}`);
  console.error(`!!! Log in as the test account, open Expenses, and delete the row "${NOTE}" ($${AMOUNT}).\n`);
}

/** After a failure: deletes this run's expense if it is there, and says loudly if that could not be confirmed. @returns {Promise<void>} */
async function cleanUp() {
  console.error("Cleaning up. This can take a minute or two...");
  try {
    // Leaving the page drops a save still on its way, and the server could then store it after we looked.
    const reply = await Promise.race([saveReply, page.waitForTimeout(SAVE_WAIT_MS)]);
    // 502 and up come from a gateway that gave up waiting, not from the database, so they do not say what happened.
    const outcomeKnown = Boolean(reply) && reply.status() < 502;
    await openExpenses();
    if (!outcomeKnown && !(await testRow().count())) {
      await page.waitForTimeout(RECHECK_MS);
      await openExpenses();
    }
    const found = await testRow().count();
    if (found) await deleteTestRow();
    await confirmGone();
    if (!found && !outcomeKnown) throw new Error("it is not there now, but the save got no clear answer and could still go through");
    console.error("Cleaned up: the test expense is not in the account.");
  } catch (error) {
    warnLeftBehind(firstLine(error));
  }
}

/**
 * Only the first line of an error: Playwright's later lines can repeat what was typed, the password included.
 * @param {unknown} error
 * @returns {string}
 */
function firstLine(error) {
  return String(error?.message ?? error).split("\n")[0];
}

try {
  await step("build and serve the app", async () => {
    const root = path.join(import.meta.dirname, "..");
    await build({ root, logLevel: "error" });
    server = await preview({ root, logLevel: "error", preview: { host: "127.0.0.1", port: PORT, strictPort: true, open: false } });
    browser = await chromium.launch({ handleSIGINT: false });
    page = await browser.newPage();
    page.setDefaultTimeout(20_000);
    page.on("request", watchForSave);
  });
  await journey();
  console.log("PASSED. Nothing was left in the account.");
} catch (error) {
  process.exitCode = 1;
  console.error(`FAILED at "${currentStep}": ${firstLine(error)}`);
  if (expenseMayExist) await cleanUp();
} finally {
  await browser?.close();
  await server?.close();
}
