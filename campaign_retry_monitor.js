/**
 * campaign_retry_monitor.js
 * -----------------------------------------------------------
 * Ki kore: adsadmin.sd.zain.com e login kore Outreach Campaign > Generalized
 * list er "AJKER DATE" er proti campaign ROUND-ROBIN vabe check kore:
 *   1. Ekta campaign er Report page e giye Target Volume + Sms row er
 *      Successful/Failed pore, total ber kore
 *   2. total < targetVolume hole -> "pending" (kichu na kore porer campaign e jay)
 *   3. total >= targetVolume ebong Failed = 0 hole -> "done" (r kokhono check hobe na)
 *   4. total >= targetVolume kintu Failed > 0 hole -> Retry click kore "needs_retry"
 *      mark kore, sathe sathe porer campaign e chole jay (wait kore na)
 *   5. Ekbar SHOB campaign ghure asha hole (ek "round"), jodi kono ekta o "done" na
 *      hoy, tahole kichukkhon wait kore (kono ekta needs_retry thakle druto interval,
 *      na hole normal interval) abar notun round shuru hoy
 *   6. Shob campaign "done" hoya porjonto ei round cholte thake, tarpor script bondho hoy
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
// Page/network slow hole ei timeout ta .env e PAGE_TIMEOUT_MS diye barano jabe (default 60 sec)
const NAV_TIMEOUT = parseInt(process.env.PAGE_TIMEOUT_MS, 10) || 60000;
const RETRY_MS = (parseFloat(RETRY_CHECK_INTERVAL_MIN) || 1) * 60 * 1000;
const logFilePath = path.resolve(LOG_FILE || './campaign_retry.log');
const storageStatePath = path.resolve(STORAGE_STATE_FILE || './auth_state.json');

// Table row er jonno j koyekta selector try kora hobe (page onujayi kono ekta match korbe)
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

/** Ajker tarikh dui format e ferot dey: "July 15, 2026" ebong "Jul 15, 2026" (page e je format e thake) */
function getTodayDateStrings() {
  const now = new Date();
  const day = now.getDate();
  const year = now.getFullYear();
  const monthLong = now.toLocaleString('en-US', { month: 'long' });
  const monthShort = now.toLocaleString('en-US', { month: 'short' });
  return [`${monthLong} ${day}, ${year}`, `${monthShort} ${day}, ${year}`];
}

async function login(page) {
  log('Login page e jacchi...');
  await page.goto(BASE_URL, { waitUntil: 'networkidle', timeout: NAV_TIMEOUT }).catch(async (e) => {
    log(`goto warning: ${e.message} (tobuo continue korchi)`);
  });
  await page.waitForTimeout(3000);

  // Age check kori already Dashboard e ase kina (session valid thakle login form e naoi thakte pare)
  const alreadyOnDashboard = await page
    .locator('text=Dashboard')
    .first()
    .isVisible()
    .catch(() => false);
  if (alreadyOnDashboard) {
    log('Already Dashboard e asha geche (session valid), notun kore login form bhorte hobe na।');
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
  log('Login successful (dashboard load hoyeche ধরে নিচ্ছি)।');
}

async function goToGeneralizedCampaignList(page) {
  log('Outreach Campaign > Generalized e navigate korchi...');
  await page.getByText('Outreach Campaign', { exact: false }).click();
  await page.getByText('Generalized', { exact: true }).click();
  await page.getByText('Campaign List', { exact: true }).click().catch(() => {});
  await page.waitForSelector('text=Generalized Campaign List', { timeout: NAV_TIMEOUT });

  // Table er data AJAX/API call diye load hoy, tai extra wait dorkar
  await page.waitForLoadState('networkidle', { timeout: NAV_TIMEOUT }).catch(() => {});
  await page.waitForTimeout(2000);
  await page.waitForSelector('text=SMS', { timeout: NAV_TIMEOUT }).catch(() => {});
}

/** Je row selector ta kaj korche (count > 0 dey) seta khuje ber kore */
async function detectRowSelector(page) {
  for (const sel of ROW_SELECTOR_CANDIDATES) {
    const count = await page.locator(sel).count().catch(() => 0);
    if (count > 0) {
      log(`DEBUG: row selector "${sel}" diye ${count} ti row paoa gelo।`);
      return sel;
    }
  }
  const debugPath = path.resolve('./debug_no_rows.png');
  await page.screenshot({ path: debugPath, fullPage: true }).catch(() => {});
  log(`DEBUG: kono selector e row paoa jay nai। Screenshot save -> ${debugPath}`);
  return null;
}

/**
 * Table er shob row theke title, full row text, ebong index ferot dey.
 * AJKER DATE onujayi filter kore, sudhu aajker campaign gula rakhe.
 */
async function getCampaignRows(page) {
  const rowSelector = await detectRowSelector(page);
  if (!rowSelector) return { rowSelector: null, rows: [] };

  const rows = page.locator(rowSelector);
  const count = await rows.count();
  const todayStrings = getTodayDateStrings();
  log(`DEBUG: ajker tarikh match korbe eigula diye -> ${todayStrings.join(' / ')}`);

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
  log(`DEBUG: total row = ${count}, ajker date match kora row = ${list.length}`);
  return { rowSelector, rows: list };
}

/** Ekta row er "..." (three dots) menu theke Report e click kore */
/** Page e ekই text (jemon "Report") onek jaygay thakte pare (protyek row er nijer hidden dropdown),
 * kintu sudhu ekhon je dropdown ta khola ache setai visible thakbe। Seta khuje ber kora hocche। */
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

  // Age generic 'div' diye .last() korle row-er VETORER JEKONO nested div dhore fela hocchilo
  // (Action cell na o hote pare)। Ekhon specifically cell-level element target kora hocche:
  // MUI DataGrid hole role="gridcell", normal table hole td, na hole direct child div।
  let actionCell = row.locator('[role="gridcell"], [role="cell"]').last();
  if ((await actionCell.count()) === 0) {
    actionCell = row.locator('td').last();
  }
  if ((await actionCell.count()) === 0) {
    actionCell = row.locator(':scope > div').last();
  }

  // Bootstrap-style dropdown hole toggle button ei attribute/class gula te thake.
  // Age amra bhul kore "dropdown-item" (jemon Details/Report, jeta lukano thake) dhore fella,
  // tai ekhon specifically toggle button target kora hocche, dropdown-item ke বাদ diye.
  let actionBtn = actionCell
    .locator(
      '[data-bs-toggle="dropdown"], [data-toggle="dropdown"], button.dropdown-toggle, [aria-haspopup="true"]'
    )
    .first();

  if ((await actionBtn.count()) === 0) {
    // Fallback: j button gula dropdown-item na, tar moddhe prothom ta
    actionBtn = actionCell.locator('button:not(.dropdown-item)').first();
  }

  if ((await actionBtn.count()) === 0) {
    const allBtnCount = await actionCell.locator('button, [role="button"]').count();
    log(`DEBUG: action cell e kono valid button paoa jay nai। Total button/[role=button] = ${allBtnCount}`);
  }

  // Table er nijer moddhe horizontal scroll thakte pare (column onek beshi), tai
  // action button ta j cell e ache seta age visible area te niye asha hocche
  await actionCell.scrollIntoViewIfNeeded().catch(() => {});
  await actionBtn.scrollIntoViewIfNeeded().catch(() => {});

  await actionBtn.waitFor({ state: 'visible', timeout: NAV_TIMEOUT });
  await actionBtn.click();

  // Onek row er nijer nijer hidden "Report" text thakte pare, tai je ta ekhon
  // asholei visible (mane j dropdown ekhon khola) setai khuje ber kora hocche
  let reportOption = null;
  const deadline = Date.now() + 10000;
  while (!reportOption && Date.now() < deadline) {
    reportOption = await findVisibleByText(page, 'Report', true);
    if (!reportOption) await sleep(300);
  }
  if (!reportOption) {
    throw new Error('Visible "Report" option khuje paoa jay nai (dropdown open hoyeche kina check korun)।');
  }
  await reportOption.click();

  await page.waitForSelector('text=OUTREACH CAMPAIGN REPORT', { timeout: NAV_TIMEOUT });
}

/** Report page theke Target Volume number ber kore */
async function readTargetVolume(page) {
  const container = page.locator('text=Target Volume').locator('..');
  const text = await container.innerText();
  return parseNumber(text.replace(/target volume/i, ''));
}

/** Reachability Details table/grid theke ekta specific label (jemon "Sms") wala row locator ber kore,
 * table hok ba div-based grid hok - dujon jonnoi try kora hocche */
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

/** Reachability Details table theke Sms row er Successful, Failed, Retry-button locator ferot dey */
async function readSmsRow(page) {
  // Reachability Details table load hote extra somoy lagte pare
  await page.waitForSelector('text=Reachability Details', { timeout: NAV_TIMEOUT }).catch(() => {});
  await page.waitForTimeout(1000);

  const smsRow = await findReachabilityRow(page, 'Sms');
  if (!smsRow) {
    const debugPath = path.resolve(`./debug_no_sms_row_${Date.now()}.png`);
    await page.screenshot({ path: debugPath, fullPage: true }).catch(() => {});
    throw new Error(`Reachability Details er "Sms" row khuje paoa jay nai। Screenshot -> ${debugPath}`);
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

/** Ekbar report page e giye current obostha check kore, dorkar hole retry click kore,
 * ebong campaign er current status ferot dey: 'pending' | 'done' | 'needs_retry' */
async function checkAndActOnCampaign(page, campaignTitle) {
  const targetVolume = await readTargetVolume(page);
  const { successful, failed, retryBtn } = await readSmsRow(page);
  const total = successful + failed;
  log(
    `[${campaignTitle}] Successful=${successful} Failed=${failed} Total=${total} / Target=${targetVolume}`
  );

  // Target volume er soman OTOBA thik 1 kom hole "reached" dhora hobe (allowed tolerance = 1)।
  // Erokom na hoye eta theke beshi kom thakle (mane 2+ kom) - ekhono "pending", retry hobe na।
  const effectiveTarget = targetVolume - 1;

  if (Number.isNaN(targetVolume) || total < effectiveTarget) {
    log(`[${campaignTitle}] Target volume ekhono pouchay nai (allowed tolerance -1 shoho o kom)। Porer round e abar check hobe।`);
    return 'pending';
  }

  if (failed === 0) {
    log(`[${campaignTitle}] Total target pouchese r Failed = 0। Ei campaign COMPLETE, r kokhono check hobe na। ✅`);
    return 'done';
  }

  log(`[${campaignTitle}] Target pouche geche kintu Failed=${failed}। Retry click korchi...`);
  await retryBtn.click();

  // Retry click korar por "Do you want to Retry sms" type ekta confirmation popup ashe,
  // "Yes" e click korte hobe confirm korar jonno
  const yesBtn = page.getByRole('button', { name: /^yes$/i }).first();
  const yesAppeared = await yesBtn
    .waitFor({ state: 'visible', timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  if (yesAppeared) {
    await yesBtn.click();
    log(`[${campaignTitle}] Confirmation popup e "Yes" click kora holo।`);
  } else {
    log(`[${campaignTitle}] Kono confirmation popup dekha jay nai, retry sorasori hoye gele hobe।`);
  }

  log(`[${campaignTitle}] Retry click kora holo।`);
  return 'needs_retry';
}

async function main() {
  if (!LOGIN_USERNAME || !LOGIN_PASSWORD) {
    console.error('LOGIN_USERNAME / LOGIN_PASSWORD .env file e set korun (.env.example dekhun)।');
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: HEADLESS === 'true' });

  let context;
  if (fs.existsSync(storageStatePath)) {
    log('Purono session pawa gelo, seta diye context khulchi (re-login lagbe na)।');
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
    log(`Session save kora holo -> ${storageStatePath}`);
  } else {
    log('Already logged in (saved session kaj korche)।');
  }

  await goToGeneralizedCampaignList(page);
  const { rowSelector, rows } = await getCampaignRows(page);
  log(`Ajker date er ${rows.length} ti campaign row track kora hobe।`);

  if (!rowSelector || rows.length === 0) {
    log('Kono ajker campaign paoa jay nai, othoba row selector detect kora jay nai। Script bondho korchi।');
    await browser.close();
    return;
  }

  // Protyek campaign er current status track kora hocche: 'pending' | 'needs_retry' | 'done'
  const campaignState = {};
  for (const row of rows) campaignState[row.title] = 'pending';

  // ROUND-ROBIN LOOP: ekbar shob campaign ghure ashbe (ekta check + dorkar hole ekta retry click),
  // 'done' (target pouchese + failed=0) hoye gele oi campaign ke r kokhono check kora hobe na।
  // Shob campaign 'done' na hoya porjonto round er por round cholte thakbe।
  while (true) {
    let anyNotDone = false;
    let anyNeedsRetry = false;

    for (const row of rows) {
      if (campaignState[row.title] === 'done') continue;
      anyNotDone = true;

      try {
        log(`--- Checking: "${row.title}" (status: ${campaignState[row.title]}) ---`);

        // List e fire ashar por row order/count change hote pare, tai title diye abar khuje ber kora hocche
        const { rowSelector: freshSelector, rows: freshRows } = await getCampaignRows(page);
        const match = freshRows.find((r) => r.title === row.title);
        if (!match) {
          log(`[${row.title}] Ajker list e ar khuje paoa jacche na, skip korchi।`);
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
        log(`DEBUG: error hoyar somoy er screenshot -> ${errShotPath}`);
        await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
        await goToGeneralizedCampaignList(page).catch(() => {});
      }
    }

    if (!anyNotDone) {
      log('Ajker SHOB campaign COMPLETE (target volume pouchese + Failed=0)। Script bondho korchi। ✅');
      break;
    }

    // Kono campaign e retry dorkar hole druto abar check hobe (RETRY_MS), na hole normal interval (NORMAL_MS)
    const waitMs = anyNeedsRetry ? RETRY_MS : NORMAL_MS;
    log(`Ek round shesh। ${Math.round(waitMs / 60000)} min por porer round shuru hobe।`);
    await sleep(waitMs);
  }

  log('Browser bondho korchi।');
  await browser.close();
}

main().catch((err) => {
  log(`FATAL ERROR: ${err.stack || err.message}`);
  process.exit(1);
});