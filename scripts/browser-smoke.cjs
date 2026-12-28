const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const frontend = process.env.FRONTEND_URL || 'http://127.0.0.1:5173';
const username = process.env.SMOKE_USERNAME || process.env.AETHERPAY_ADMIN_USERNAME || process.env.AETHERPAY_BOOTSTRAP_USERNAME;
const password = process.env.SMOKE_PASSWORD || process.env.AETHERPAY_ADMIN_PASSWORD || process.env.AETHERPAY_BOOTSTRAP_PASSWORD;
const webhookUrl = process.env.SMOKE_WEBHOOK_URL;
const launchOptions = process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {};

async function waitForPageData(page) {
  await page.waitForFunction(() => ![...document.querySelectorAll('main [role=status]')].some(element => element.textContent.trim() === 'Loading…'));
}

async function navigate(page, name) {
  const menu = page.getByRole('button', { name: 'Menu', exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('navigation', { name: 'Dashboard' }).getByRole('link', { name, exact: true }).click();
  await page.getByRole('heading', { name, exact: true, level: 1 }).waitFor();
  await waitForPageData(page);
}

async function waitForPaymentStatus(details, status) {
  await details.locator('.panel-header .status').filter({ hasText: new RegExp('^' + status + '$') }).waitFor();
}

async function createPayment(page, { amount = '5000', currency = 'USD' } = {}) {
  await page.getByRole('button', { name: 'New payment', exact: true }).click();
  await page.getByLabel('Amount in minor units', { exact: true }).fill(amount);
  const form = page.getByRole('region', { name: 'New payment' });
  await form.getByRole('combobox', { name: 'Currency', exact: true }).selectOption(currency);
  await form.getByRole('button', { name: 'Create payment', exact: true }).click();
  const details = page.getByRole('region', { name: 'Payment details' });
  await waitForPaymentStatus(details, 'Awaiting authorization');
  const id = await details.locator('.panel-header code').textContent();
  assert.match(id, /^pi_/);
  return { id, details };
}

async function checkWidth(page, label) {
  const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, viewport: innerWidth }));
  assert.ok(widths.page <= widths.viewport, label + ' extends beyond the mobile viewport.');
}

function capturedDeliveries(page, endpointUrl) {
  return page.getByRole('region', { name: 'Webhook deliveries' }).getByRole('row')
    .filter({ has: page.getByRole('cell', { name: endpointUrl, exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'payment.captured', exact: true }) });
}

async function main() {
  if (!username || !password) throw new Error('Set SMOKE_USERNAME and SMOKE_PASSWORD to a local dashboard account.');
  const browser = await chromium.launch({ headless: true, ...launchOptions });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('/payments', frontend).href);
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Payment activity' }).count(), 0);
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password', { exact: true }).fill('wrong-browser-smoke-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: /invalid username or password/i }).waitFor();
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'Payments', exact: true, level: 1 }).waitFor();

    const priorCaptureEvents = new Set();
    if (webhookUrl) {
      await navigate(page, 'Webhooks');
      const endpoint = page.getByRole('region', { name: 'Webhook endpoints' }).getByRole('row')
        .filter({ has: page.getByText(webhookUrl, { exact: true }) }).first();
      if (!(await endpoint.count())) {
        await page.getByLabel('Endpoint URL').fill(webhookUrl);
        await page.getByRole('button', { name: 'Add endpoint', exact: true }).click();
        await page.getByLabel('Webhook signing secret').waitFor();
        await page.getByRole('button', { name: 'Dismiss' }).click();
        await endpoint.waitFor();
      } else if (await endpoint.getByRole('button', { name: 'Enable', exact: true }).isVisible()) {
        await endpoint.getByRole('button', { name: 'Enable', exact: true }).click();
        await endpoint.getByRole('button', { name: 'Disable', exact: true }).waitFor();
      }
      await page.getByRole('combobox', { name: 'Status', exact: true }).selectOption('delivered');
      await waitForPageData(page);
      for (const eventId of await capturedDeliveries(page, webhookUrl).locator('code').allTextContents()) {
        priorCaptureEvents.add(eventId);
      }
      await navigate(page, 'Payments');
    }

    const { id, details } = await createPayment(page);
    await details.getByRole('button', { name: 'Authorize payment', exact: true }).click();
    await waitForPaymentStatus(details, 'Authorized');
    await details.getByRole('button', { name: 'Capture', exact: true }).click();
    await waitForPaymentStatus(details, 'Captured');
    await details.getByLabel('Refund amount in minor units').fill('2000');
    await details.getByRole('button', { name: 'Refund', exact: true }).click();
    await waitForPaymentStatus(details, 'Partially refunded');
    await details.getByRole('button', { name: 'Refund', exact: true }).click();
    await waitForPaymentStatus(details, 'Refunded');
    await details.getByRole('heading', { name: 'Refund history' }).waitFor();
    if (process.env.SMOKE_SCREENSHOT) await page.screenshot({ path: process.env.SMOKE_SCREENSHOT, fullPage: true });

    await details.getByRole('button', { name: 'View ledger', exact: true }).click();
    const journal = page.getByRole('region', { name: 'Journal postings' });
    await journal.getByRole('button', { name: id, exact: true }).first().waitFor();
    assert.ok(await journal.getByRole('row').count() >= 7, 'Capture and refunds should have corresponding postings.');
    await page.getByRole('button', { name: 'Open payment', exact: true }).click();
    await waitForPaymentStatus(details, 'Refunded');
    await details.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByLabel('Search payments').fill(id);
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByRole('combobox', { name: 'Status', exact: true }).selectOption('Refunded');
    await page.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('USD');
    await page.getByRole('region', { name: 'Payments' }).getByRole('button', { name: id, exact: true }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name: 'Payments', exact: true, level: 1 }).waitFor();

    const cancelled = await createPayment(page, { amount: '1000', currency: 'EUR' });
    await cancelled.details.getByRole('button', { name: 'Authorize payment', exact: true }).click();
    await waitForPaymentStatus(cancelled.details, 'Authorized');
    await cancelled.details.getByRole('button', { name: 'Cancel authorization', exact: true }).click();
    await waitForPaymentStatus(cancelled.details, 'Cancelled');

    const challenge = await createPayment(page, { amount: '1100', currency: 'GBP' });
    await challenge.details.getByRole('combobox', { name: 'Simulated instrument', exact: true }).selectOption('tok_challenge');
    await challenge.details.getByRole('button', { name: 'Authorize payment', exact: true }).click();
    await waitForPaymentStatus(challenge.details, 'Action required');
    await challenge.details.getByRole('button', { name: 'Approve simulated challenge', exact: true }).click();
    await waitForPaymentStatus(challenge.details, 'Authorized');

    await navigate(page, 'Gateways');
    await page.getByRole('heading', { name: 'Routing priority' }).waitFor();
    const execution = page.getByRole('row').filter({ hasText: id }).filter({ hasText: 'Confirm' }).first();
    await execution.getByRole('button', { name: 'Inspect trace' }).click();
    await page.getByRole('heading', { name: 'Gateway execution trace' }).waitFor();
    if (await page.getByRole('link', { name: 'Chaos testing', exact: true }).count()) {
      await navigate(page, 'Chaos testing');
      await page.getByRole('heading', { name: 'Failure laboratory' }).waitFor();
    }

    await navigate(page, 'Reconciliation');
    const csv = 'acquirer_tx_id,intent_id,gross_amount,fee_amount,currency\nstripe_test,' + id + ',4900,37,USD\n';
    await page.getByLabel('Settlement CSV').setInputFiles({
      name: 'settlement.csv', mimeType: 'text/csv', buffer: Buffer.from(csv),
    });
    await page.getByRole('button', { name: 'Run reconciliation' }).click();
    const report = page.getByRole('heading', { name: /^Run rec_/ });
    await report.waitFor();
    const reportId = (await report.textContent()).replace('Run ', '');
    await page.getByRole('region', { name: 'Reconciliation discrepancies' }).getByText(id, { exact: true }).first().waitFor();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('region', { name: 'Reconciliation history' }).getByRole('button', { name: reportId, exact: true }).click();
    await report.waitFor();

    await navigate(page, 'API credentials');
    const label = 'Browser smoke ' + Date.now();
    await page.getByLabel('Label', { exact: true }).fill(label);
    await page.getByRole('button', { name: 'Create credential', exact: true }).click();
    await page.getByLabel('API credential secret').waitFor();
    assert.ok((await page.getByLabel('API credential secret').inputValue()).length >= 24);
    await page.getByRole('button', { name: 'Dismiss' }).click();
    const credential = page.getByRole('row').filter({ hasText: label });
    await credential.getByRole('button', { name: 'Revoke', exact: true }).click();
    await credential.getByRole('button', { name: 'Confirm revoke', exact: true }).click();
    await credential.getByText('Revoked', { exact: true }).waitFor();

    await navigate(page, 'Webhooks');
    await page.getByRole('heading', { name: 'Recent deliveries' }).waitFor();
    if (webhookUrl) {
      const deliveries = capturedDeliveries(page, webhookUrl);
      await page.getByRole('combobox', { name: 'Status', exact: true }).selectOption('delivered');
      let deliveredEventId;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await waitForPageData(page);
        deliveredEventId = (await deliveries.locator('code').allTextContents()).find(eventId => !priorCaptureEvents.has(eventId));
        if (deliveredEventId) break;
        await new Promise(resolve => setTimeout(resolve, 750));
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      }
      assert.ok(deliveredEventId, 'No newly delivered capture event was recorded for the test endpoint.');
      await deliveries.filter({ has: page.getByText(deliveredEventId, { exact: true }) }).getByRole('button').click();
      await page.getByRole('heading', { name: 'Attempt history' }).waitFor();
      await page.getByRole('region', { name: 'Webhook attempt history' }).getByRole('cell', { name: /^2\d{2}$/ }).first().waitFor();
    }

    await navigate(page, 'System health');
    for (const service of ['PostgreSQL', 'Redis']) {
      const health = page.locator('dl > div').filter({ has: page.getByText(service, { exact: true }) });
      await health.getByText('Connected', { exact: true }).waitFor();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    for (const name of ['Overview', 'Payments', 'Ledger', 'Reconciliation', 'Gateways', 'Webhooks', 'System health', 'API credentials']) {
      await navigate(page, name);
      await checkWidth(page, name);
    }
    const revocation = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/auth/session' && response.request().method() === 'DELETE',
    );
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    assert.equal((await revocation).status(), 204);
    await checkWidth(page, 'Sign in');
    assert.deepEqual(errors, []);
    console.log('Browser smoke PASS: sign-in, captures, refunds, cancellation, simulated challenge, filters, ledger, gateway traces, reconciliation history, credentials, health, mobile layouts and sign-out.');
    console.log(webhookUrl ? 'Browser webhook delivery inspection PASS.' : 'Browser webhook management page checked. Delivery verification requires SMOKE_WEBHOOK_URL.');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

