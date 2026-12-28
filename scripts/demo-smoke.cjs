const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const frontend = process.env.FRONTEND_URL || 'http://127.0.0.1:5173';
const launchOptions = {
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  // Lets a test cluster be reached by its real hostname without changing DNS.
  ...(process.env.HOST_RESOLVER_RULES ? { args: [`--host-resolver-rules=${process.env.HOST_RESOLVER_RULES}`] } : {}),
};
const ignoreHTTPSErrors = process.env.ALLOW_TEST_CERTIFICATE === 'true';
const screenshots = process.env.DEMO_SCREENSHOT_DIR;

async function loaded(page) {
  await page.waitForFunction(() => ![...document.querySelectorAll('main [role=status]')].some(element => element.textContent.trim() === 'Loading…'));
}

async function main() {
  const browser = await chromium.launch({ headless: true, ...launchOptions });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors });
    page.setDefaultTimeout(20_000);
    const problems = [];
    page.on('pageerror', error => problems.push(error.message));
    page.on('console', message => { if (/Content Security Policy/i.test(message.text())) problems.push(message.text()); });
    const open = async (name, heading = name) => {
      const menu = page.getByRole('button', { name: 'Menu', exact: true });
      if (await menu.isVisible()) await menu.click();
      await page.getByRole('navigation', { name: 'Dashboard' }).getByRole('link', { name, exact: true }).click();
      await page.getByRole('heading', { name: heading, exact: true, level: 1 }).waitFor();
      await loaded(page);
      if (screenshots) await page.screenshot({ path: `${screenshots}/${page.viewportSize().width}-${name.replaceAll(' ', '-').toLowerCase()}.png`, fullPage: true });
    };
    const rows = label => page.getByRole('region', { name: label, exact: true }).locator('tbody tr');

    await page.goto(frontend);
    await page.getByRole('button', { name: 'Explore the live demo', exact: true }).click();
    await page.getByText('Demo sandbox', { exact: true }).waitFor();
    await loaded(page);
    await open('Overview');
    await page.getByText('Authorization rate', { exact: true }).waitFor();
    const plot = page.getByRole('img', { name: /^Captured volume by day/ });
    const heights = await plot.locator('span').evaluateAll(bars => bars.map(bar => bar.getBoundingClientRect().height));
    assert.ok(heights.length >= 5 && heights.every(height => height > 1), 'Chart bars must render under the deployed security policy.');
    await page.getByLabel('Volume currency').selectOption('EUR');
    await page.getByText(/^EUR [\d,.]+ in 14 days\.$/).waitFor();

    // An unknown outcome is recovered from a tab that never held the original key.
    await open('Payments');
    await page.getByRole('button', { name: 'New payment', exact: true }).click();
    await page.getByLabel('Amount in minor units', { exact: true }).fill('4200');
    await page.getByRole('button', { name: 'Create payment', exact: true }).click();
    const details = page.getByRole('region', { name: 'Payment details' });
    await details.getByRole('combobox', { name: 'Simulated instrument' }).selectOption('tok_unknown');
    await details.getByRole('button', { name: 'Authorize payment', exact: true }).click();
    await details.getByRole('button', { name: 'Resume pending operation', exact: true }).waitFor();
    await page.evaluate(() => { for (const key of Object.keys(sessionStorage)) if (key.includes('operation')) sessionStorage.removeItem(key); });
    await page.reload();
    await details.getByRole('button', { name: 'Resume pending operation', exact: true }).click();
    await details.locator('.panel-header .status').filter({ hasText: /^Authorized$/ }).waitFor();
    await details.getByRole('listitem').filter({ hasText: 'payment.authorized' }).filter({ hasText: 'Payment event' }).waitFor();

    await open('Chaos testing');
    await page.getByRole('button', { name: 'Run demonstration', exact: true }).click();
    await page.getByText(/^Three failed payments open the STRIPE circuit/).waitFor();
    const runs = await rows('Failover demonstration results').evaluateAll(items => items.map(row => [...row.cells].slice(1).map(cell => cell.textContent)));
    assert.deepEqual(runs, [['Authorized', 'ADYEN', '3', 'Closed'], ['Authorized', 'ADYEN', '3', 'Closed'], ['Authorized', 'ADYEN', '3', 'Open'], ['Authorized', 'ADYEN', '0', 'Open']]);
    assert.equal(await page.getByLabel('Network failure rate (%)').first().inputValue(), '0');
    await open('Gateways');
    const stripe = rows('Simulated gateways').filter({ hasText: 'STRIPE' });
    await stripe.getByText('Open', { exact: true }).waitFor();
    await stripe.getByRole('button', { name: 'Reset STRIPE circuit' }).click();
    await stripe.getByText('Closed', { exact: true }).waitFor();

    await open('Ledger');
    await page.getByText(/^\d+ journals balanced$/).waitFor();
    for (const currency of ['USD', 'EUR', 'GBP', 'INR']) assert.equal(await rows('Balances by currency').filter({ hasText: currency }).count(), 3);

    await open('Reconciliation');
    assert.equal(await rows('Reconciliation history').count(), 2);
    await page.getByRole('button', { name: 'Load simulated feed', exact: true }).click();
    await page.getByRole('button', { name: 'Run reconciliation', exact: true }).click();
    await page.getByRole('heading', { name: /^Run rec_/ }).waitFor();
    assert.equal(await rows('Reconciliation discrepancies').count(), 1);

    // The separate worker process delivers these over HTTP.
    await open('Webhooks');
    await page.getByRole('combobox', { name: 'Status', exact: true }).selectOption('dead_letter');
    const dead = rows('Webhook deliveries').first();
    for (let attempt = 0; attempt < 30 && !(await dead.isVisible()); attempt += 1) {
      await page.waitForTimeout(500);
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await loaded(page);
    }
    await dead.getByRole('button').click();
    await page.getByRole('button', { name: 'Replay delivery', exact: true }).click();
    const delivered = page.locator('.detail .panel-header .status').filter({ hasText: /^Delivered$/ });
    for (let attempt = 0; attempt < 30 && !(await delivered.isVisible()); attempt += 1) {
      await page.waitForTimeout(500);
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await loaded(page);
    }
    assert.equal(await rows('Webhook attempt history').count(), 2);
    await page.getByLabel('Built-in receiver').selectOption('demo-receiver:healthy');
    await page.getByRole('button', { name: 'Add endpoint', exact: true }).click();
    await page.getByLabel('Webhook signing secret').waitFor();

    await open('System health');
    await page.getByText('Operations awaiting an outcome', { exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'API process metrics' }).count(), 0);
    await open('Guide');

    await page.setViewportSize({ width: 390, height: 844 });
    for (const name of ['Overview', 'Payments', 'Ledger', 'Reconciliation', 'Gateways', 'Webhooks', 'Chaos testing', 'System health', 'API credentials', 'Guide']) {
      await open(name);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ' extends beyond the mobile viewport.');
    }
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    assert.deepEqual(problems, []);
    console.log('Demo smoke PASS: sandbox entry, analytics, recovery, failover, circuit reset, balances, simulated feed, dead-letter replay and mobile layouts.');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
