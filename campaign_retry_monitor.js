/**
 * campaign_retry_monitor.js
 * -----------------------------------------------------------
 * Purpose: Logs into adsadmin.sd.zain.com and checks each campaign from the 
 * Outreach Campaign > Generalized list for "TODAY'S DATE" in a ROUND-ROBIN fashion:
 *   1. Navigates to a campaign's Report page, reads Target Volume + Sms row 
 *      Successful/Failed values, and calculates the total.
 *   2. If total < targetVolume -> status is "pending" (moves to the next campaign without acting).
 *   3. If total >= targetVolume and Failed = 0 -> status is "done" (will not be checked again).
 *   4. If total >= targetVolume but Failed > 0 -> clicks Retry, marks as "needs_retry", 
 *      and immediately moves to the next campaign (does not wait).
 *   5. Once ALL campaigns have been checked ("one round"), if any campaign is not "done", 
 *      it waits for a short duration (fast interval if any needs_retry exists, 
 *      otherwise normal interval) before starting a new round.
 *   6. This loop continues until all campaigns are "done", then the script terminates.
 * -----------------------------------------------------------
 */

require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const {
  BASE_URL,
  LOGIN_USERNAME,
  LOGIN_PASSWORD,
  HEADLESS,
  NORMAL_CHECK_INTERVAL_MIN,
  RETRY_CHECK_INTERVAL_MIN,
  LOG_FILE,
  STORAGE_STATE_FILE,
} = process.env;

const NORMAL_MS = (parseFloat(NORMAL_CHECK_INTERVAL_MIN) || 10) * 60 * 1000;
// If the page/network is slow, this timeout can be increased in .env using PAGE_TIMEOUT_MS (default 60 sec)
const NAV_TIMEOUT = parseInt(process.env.PAGE_TIMEOUT_MS, 10) || 60000;
const RETRY_MS = (parseFloat(RETRY_CHECK_INTERVAL_MIN) || 1) * 60 * 1000;
const logFilePath = path.resolve(LOG_FILE || './campaign_retry.log');
const storageStatePath = path.resolve(STORAGE_STATE_FILE || './auth_state.json');

// Table row selectors to attempt (depending on the page, one of these will match)
const ROW_SELECTOR_CANDIDATES = [
  'table tbody tr',
  'table tr:has(td)',
  'div[role="row"]',
  '.MuiDataGrid-row',
  '.ant-table-row',
  'tr:has-text("SMS")',
];

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(logFilePath, line + '\n');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** "500,000" / "500000" / "500 000" -> 500000 (number) */
function parseNumber(text) {
  if (!text) return NaN;
  const cleaned = text.replace(/[^\d]/g, '');
  return cleaned ? parseInt(cleaned, 10) : NaN;
}

/** Returns today's date in two formats: "July 15, 2026" and "Jul 15, 2026" (whichever matches the page format) */
function getTodayDateStrings() {
  const now = new Date();
  const day = now.getDate();
  const year = now.getFullYear();
  const monthLong = now.toLocaleString('en-US', { month: 'long' });
  const monthShort = now.toLocaleString('en-US', { month: 'short' });
  return [`${monthLong} ${day}, ${year}`, `${monthShort} ${day}, ${year}`];
}

async function login(page) {
  log('Navigating to login page...');
  await page.goto(BASE_URL, { waitUntil: 'networkidle', timeout: NAV_TIMEOUT }).catch(async (e) => {
    log(`goto warning: ${e.message} (continuing anyway)`);
  });
  await page.waitForTimeout(3000);

  // Check if already on Dashboard (if session is valid, the login form might not appear)
  const alreadyOnDashboard = await page
    .locator('text=Dashboard')
    .first()
    .isVisible()
    .catch(() => false);
  if (alreadyOnDashboard) {
    log('Already on Dashboard (session valid), skipping login form submission.');
    return;
  }

  let userField = page.getByLabel(/user ?name/i).first();
  if ((await userField.count()) === 0) {
    userField = page.getByPlaceholder(/user ?name/i).first();
  }
  if ((await userField.count()) === 0) {
    userField = page.locator('input:not([type="password"])').first();
  }

  let passField = page.getByLabel(/password/i).first();
  if ((await passField.count()) === 0) {
    passField = page.locator('input[type="password"]').first();
  }

  const loginBtn = page.getByRole('button', { name: /sign ?in|log ?in|submit/i }).first();

  await userField.waitFor({ state: 'visible', timeout: NAV_TIMEOUT });
  await userField.fill(LOGIN_USERNAME);
  await passField.fill(LOGIN_PASSWORD);
  await loginBtn.click();

  await page.waitForSelector('text=Dashboard', { timeout: NAV_TIMEOUT }).catch(() => {});
  log('Login successful (assuming dashboard has loaded).');
}

async function goToGeneralizedCampaignList(page) {
  log('Navigating to Outreach Campaign > Generalized...');
  await page.getByText('Outreach Campaign', { exact: false }).click();
  await page.getByText('Generalized', { exact: true }).click();
  await page.getByText('Campaign List', { exact: true }).click().catch(() => {});
  await page.waitForSelector('text=Generalized Campaign List', { timeout: NAV_TIMEOUT });

  // Table data loads via AJAX/API calls, requiring an extra wait
  await page.waitForLoadState('networkidle', { timeout: NAV_TIMEOUT }).catch(() => {});
  await page.waitForTimeout(2000);
  await page.waitForSelector('text=SMS', { timeout: NAV_TIMEOUT }).catch(() => {});
}

/** Detects which row selector is working (returns count > 0) */
async function detectRowSelector(page) {
  for (const sel of ROW_SELECTOR_CANDIDATES) {
    const count = await page.locator(sel).count().catch(() => 0);
    if (count > 0) {
      log(`DEBUG: Found ${count} rows using row selector "${sel}".`);
      return sel;
    }
  }
  const debugPath = path.resolve('./debug_no_rows.png');
  await page.screenshot({ path: debugPath, fullPage: true }).catch(() => {});
  log(`DEBUG: No row selector matched. Screenshot saved -> ${debugPath}`);
  return null;
}

/**
 * Extracts the title, full row text, and index from all table rows.
 * Filters based on TODAY'S DATE to retain only today's campaigns.
 */
async function getCampaignRows(page) {
  const rowSelector = await detectRowSelector(page);
  if (!rowSelector) return { rowSelector: null, rows: [] };

  const rows = page.locator(rowSelector);
  const count = await rows.count();
  const todayStrings = getTodayDateStrings();
  log(`DEBUG: Matching today's date using -> ${todayStrings.join(' / ')}`);

  const list = [];
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    const fullText = (await row.innerText().catch(() => '')).trim();
    const firstCell = row.locator('td, [role="cell"], div').first();
    const title = (await firstCell.innerText().catch(() => '')).trim() || fullText.split('\n')[0];

    const isToday = todayStrings.some((d) => fullText.includes(d));
    if (isToday) {
      list.push({ index: i, title });
    }
  }
  log(`DEBUG: Total rows = ${count}, rows matching today's date = ${list.length}`);
  return { rowSelector, rows: list };
}

/** Clicks "Report" from the "..." (three dots) action menu of a specific row */
/** Multiple instances of identical text (e.g., "Report") may exist on the page (inside hidden dropdowns for each row),
 * but only the currently opened dropdown will be visible. This finds that visible element. */
async function findVisibleByText(page, text, exact = true) {
  const options = page.getByText(text, { exact });
  const count = await options.count();
  for (let i = count - 1; i >= 0; i--) {
    const opt = options.nth(i);
    if (await opt.isVisible().catch(() => false)) {
      return opt;
    }
  }
  return null;
}

async function openReportForRow(page, rowSelector, rowIndex) {
  const rows = page.locator(rowSelector);
  const row = rows.nth(rowIndex);

  // Previously, using a generic 'div' with .last() selected ANY nested div inside the row
  // (which might not be the Action cell). Now targeting specific cell-level elements:
  // role="gridcell" for MUI DataGrid, td for normal tables, or fallback to direct child divs.
  let actionCell = row.locator('[role="gridcell"], [role="cell"]').last();
  if ((await actionCell.count()) === 0) {
    actionCell = row.locator('td').last();
  }
  if ((await actionCell.count()) === 0) {
    actionCell = row.locator(':scope > div').last();
  }

  // Bootstrap-style dropdown toggle buttons contain these attributes/classes.
  // Previously, the script incorrectly targeted hidden "dropdown-item" elements (like Details/Report),
  // so this explicitly targets the toggle button instead.
  let actionBtn = actionCell
    .locator(
      '[data-bs-toggle="dropdown"], [data-toggle="dropdown"], button.dropdown-toggle, [aria-haspopup="true"]'
    )
    .first();

  if ((await actionBtn.count()) === 0) {
    // Fallback: the first button that is not a dropdown-item
    actionBtn = actionCell.locator('button:not(.dropdown-item)').first();
  }

  if ((await actionBtn.count()) === 0) {
    const allBtnCount = await actionCell.locator('button, [role="button"]').count();
    log(`DEBUG: No valid action button found in action cell. Total button/[role=button] count = ${allBtnCount}`);
  }

  // The table may contain horizontal scrolling (too many columns), so 
  // the cell containing the action button is scrolled into the visible area first
  await actionCell.scrollIntoViewIfNeeded().catch(() => {});
  await actionBtn.scrollIntoViewIfNeeded().catch(() => {});

  await actionBtn.waitFor({ state: 'visible', timeout: NAV_TIMEOUT });
  await actionBtn.click();

  // Multiple rows might contain hidden "Report" text, so this searches 
  // for the one that is actually visible right now (inside the opened dropdown)
  let reportOption = null;
  const deadline = Date.now() + 10000;
  while (!reportOption && Date.now() < deadline) {
    reportOption = await findVisibleByText(page, 'Report', true);
    if (!reportOption) await sleep(300);
  }
  if (!reportOption) {
    throw new Error('Visible "Report" option not found (verify if dropdown opened successfully).');
  }
  await reportOption.click();

  await page.waitForSelector('text=OUTREACH CAMPAIGN REPORT', { timeout: NAV_TIMEOUT });
}

/** Retrieves the Target Volume number from the Report page */
async function readTargetVolume(page) {
  const container = page.locator('text=Target Volume').locator('..');
  const text = await container.innerText();
  return parseNumber(text.replace(/target volume/i, ''));
}

/** Locates a row with a specific label (e.g., "Sms") within the Reachability Details table/grid, 
 * trying both standard table and div-based grid variations */
async function findReachabilityRow(page, label) {
  const candidates = [
    `table tr:has-text("${label}")`,
    `div[role="row"]:has-text("${label}")`,
    `.ant-table-row:has-text("${label}")`,
    `.MuiDataGrid-row:has-text("${label}")`,
    `tr:has-text("${label}")`,
  ];
  for (const sel of candidates) {
    const loc = page.locator(sel).first();
    const count = await loc.count().catch(() => 0);
    if (count > 0) {
      return loc;
    }
  }
  return null;
}

/** Extracts Successful count, Failed count, and the Retry button locator from the Sms row in Reachability Details */
async function readSmsRow(page) {
  // Reachability Details table might require extra time to load
  await page.waitForSelector('text=Reachability Details', { timeout: NAV_TIMEOUT }).catch(() => {});
  await page.waitForTimeout(1000);

  const smsRow = await findReachabilityRow(page, 'Sms');
  if (!smsRow) {
    const debugPath = path.resolve(`./debug_no_sms_row_${Date.now()}.png`);
    await page.screenshot({ path: debugPath, fullPage: true }).catch(() => {});
    throw new Error(`"Sms" row not found under Reachability Details. Screenshot -> ${debugPath}`);
  }
  await smsRow.scrollIntoViewIfNeeded().catch(() => {});

  let cells = smsRow.locator('[role="gridcell"], [role="cell"], td');
  if ((await cells.count()) === 0) {
    cells = smsRow.locator(':scope > div');
  }

  const successful = parseNumber(await cells.nth(1).innerText());
  const failed = parseNumber(await cells.nth(2).innerText());
  const retryBtn = smsRow.locator('button, [role="button"], svg').last();
  return { successful, failed, retryBtn };
}

async function goBackToList(page) {
  await page.getByRole('button', { name: /back/i }).click();
  await page.waitForSelector('text=Generalized Campaign List', { timeout: NAV_TIMEOUT });
}

/** Checks the current status from the report page, clicks retry if required, 
 * and returns the status: 'pending' | 'done' | 'needs_retry' */
async function checkAndActOnCampaign(page, campaignTitle) {
  const targetVolume = await readTargetVolume(page);
  const { successful, failed, retryBtn } = await readSmsRow(page);
  const total = successful + failed;
  log(
    `[${campaignTitle}] Successful=${successful} Failed=${failed} Total=${total} / Target=${targetVolume}`
  );

  // Reaching target volume or exactly 1 less is considered "reached" (allowed tolerance = 1).
  // If it falls shorter than this (i.e., 2+ short), it remains "pending" and no retry is triggered.
  const effectiveTarget = targetVolume - 1;

  if (Number.isNaN(targetVolume) || total < effectiveTarget) {
    log(`[${campaignTitle}] Target volume not reached yet (even with -1 tolerance applied). Will check again next round.`);
    return 'pending';
  }

  if (failed === 0) {
    log(`[${campaignTitle}] Target reached and Failed = 0. Campaign COMPLETE, skipping future checks. ✅`);
    return 'done';
  }

  log(`[${campaignTitle}] Target reached but Failed=${failed}. Clicking Retry...`);
  await retryBtn.click();

  // A confirmation modal like "Do you want to Retry sms" appears after clicking retry; 
  // clicking "Yes" confirms the action.
  const yesBtn = page.getByRole('button', { name: /^yes$/i }).first();
  const yesAppeared = await yesBtn
    .waitFor({ state: 'visible', timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  if (yesAppeared) {
    await yesBtn.click();
    log(`[${campaignTitle}] Clicked "Yes" on confirmation popup.`);
  } else {
    log(`[${campaignTitle}] No confirmation popup appeared; assuming retry processed directly.`);
  }

  log(`[${campaignTitle}] Retry initiated.`);
  return 'needs_retry';
}

async function main() {
  if (!LOGIN_USERNAME || !LOGIN_PASSWORD) {
    console.error('Please set LOGIN_USERNAME / LOGIN_PASSWORD in the .env file (refer to .env.example).');
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: HEADLESS === 'true' });

  let context;
  if (fs.existsSync(storageStatePath)) {
    log('Existing session found, opening context with saved state (skipping login).');
    context = await browser.newContext({ storageState: storageStatePath, viewport: { width: 1920, height: 1080 } });
  } else {
    context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  }

  const page = await context.newPage();

  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  const alreadyLoggedIn = await page
    .waitForSelector('text=Dashboard', { timeout: NAV_TIMEOUT })
    .then(() => true)
    .catch(() => false);

  if (!alreadyLoggedIn) {
    await login(page);
    await context.storageState({ path: storageStatePath });
    log(`Session saved -> ${storageStatePath}`);
  } else {
    log('Already logged in (reusing saved session).');
  }

  await goToGeneralizedCampaignList(page);
  const { rowSelector, rows } = await getCampaignRows(page);
  log(`Tracking ${rows.length} campaign rows matching today's date.`);

  if (!rowSelector || rows.length === 0) {
    log('No campaigns found for today or failed to detect row selector. Stopping script.');
    await browser.close();
    return;
  }

  // Tracking current state of each campaign: 'pending' | 'needs_retry' | 'done'
  const campaignState = {};
  for (const row of rows) campaignState[row.title] = 'pending';

  // ROUND-ROBIN LOOP: Evaluates all campaigns in a round (checks status + triggers retry if needed).
  // Campaigns marked as 'done' (target met + failed=0) are excluded from future rounds.
  // Continues round after round until all campaigns are 'done'.
  while (true) {
    let anyNotDone = false;
    let anyNeedsRetry = false;

    for (const row of rows) {
      if (campaignState[row.title] === 'done') continue;
      anyNotDone = true;

      try {
        log(`--- Checking: "${row.title}" (status: ${campaignState[row.title]}) ---`);

        // Row order/count might change after returning to the list, so refetching by title
        const { rowSelector: freshSelector, rows: freshRows } = await getCampaignRows(page);
        const match = freshRows.find((r) => r.title === row.title);
        if (!match) {
          log(`[${row.title}] No longer visible in today's list, skipping.`);
          continue;
        }

        await openReportForRow(page, freshSelector, match.index);
        const status = await checkAndActOnCampaign(page, row.title);
        campaignState[row.title] = status;
        if (status === 'needs_retry') anyNeedsRetry = true;

        await goBackToList(page);
        await page.waitForLoadState('networkidle', { timeout: NAV_TIMEOUT }).catch(() => {});
        await page.waitForTimeout(1000);
      } catch (err) {
        log(`[${row.title}] ERROR: ${err.message}`);
        const errShotPath = path.resolve(`./debug_error_${Date.now()}.png`);
        await page.screenshot({ path: errShotPath, fullPage: true }).catch(() => {});
        log(`DEBUG: Screenshot at moment of error -> ${errShotPath}`);
        await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
        await goToGeneralizedCampaignList(page).catch(() => {});
      }
    }

    if (!anyNotDone) {
      log('ALL campaigns for today are COMPLETE (target volume met + Failed=0). Stopping script. ✅');
      break;
    }

    // If any campaign requires a retry, switch to a shorter interval (RETRY_MS), otherwise use standard interval (NORMAL_MS)
    const waitMs = anyNeedsRetry ? RETRY_MS : NORMAL_MS;
    log(`Round complete. Next round starts in ${Math.round(waitMs / 60000)} min.`);
    await sleep(waitMs);
  }

  log('Closing browser.');
  await browser.close();
}

main().catch((err) => {
  log(`FATAL ERROR: ${err.stack || err.message}`);
  process.exit(1);
});
