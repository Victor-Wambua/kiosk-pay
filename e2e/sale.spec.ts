import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const PINS = { owner: '246810', achieng: '135792', brian: '864213' };
let phoneSeq = 100;
const nextPhone = () => `07110${String(phoneSeq++).padStart(5, '0')}`;

async function pushes(page: Page): Promise<number> {
  const r = await page.request.get('http://127.0.0.1:8788/__stub/stats');
  return (await r.json()).data.pushes;
}

async function setFault(page: Page, mode: 'none' | 'html404' | 'http503' | 'drop') {
  await page.request.post(`http://127.0.0.1:8788/__stub/fault?mode=${mode}`);
}

async function keypad(page: Page, digits: string) {
  for (const d of digits) await page.getByRole('button', { name: d, exact: true }).click();
}

async function signIn(page: Page, name: RegExp, pin: string) {
  await page.goto('/');
  await page.getByRole('button', { name }).click();
  await keypad(page, pin);
  await expect(page.getByRole('navigation', { name: 'Main menu' })).toBeVisible();
}

async function startSale(page: Page, phone: string, amount: string, scenario = 'success') {
  await page.getByRole('button', { name: 'New sale' }).click();
  await keypad(page, phone);
  await expect(page.getByText('Looks right.')).toBeVisible();
  await page.getByRole('button', { name: 'Next: amount' }).click();
  await keypad(page, amount);
  await page.getByLabel('Demo outcome (mock gateway only)').selectOption(scenario);
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

test('a sale goes waiting, confirming, then Paid, and a double tap sends one prompt', async ({ page }) => {
  await signIn(page, /Achieng/, PINS.achieng);
  await axe(page);
  const before = await pushes(page);
  await page.getByRole('button', { name: 'New sale' }).click();
  await axe(page);
  await keypad(page, '0712345678');
  await expect(page.locator('output.readout')).toHaveText('0712 345 678');
  await page.getByRole('button', { name: 'Next: amount' }).click();
  await keypad(page, '350');
  await expect(page.locator('output.readout')).toContainText('350');
  await axe(page);
  await page.getByRole('button', { name: 'Request payment' }).dblclick();
  await expect(page.getByRole('heading', { name: 'Waiting for the customer' })).toBeVisible();
  await expect(page.getByText(/Prompt expires in \d:\d\d/)).toBeVisible();
  await axe(page);
  await expect(page.getByRole('heading', { name: 'Confirming the payment' })).toBeVisible({ timeout: 10_000 });
  // While the gateway verifies, nothing says Paid and no receipt is shown.
  await expect(page.getByRole('heading', { name: 'Paid', exact: true })).toHaveCount(0);
  await expect(page.getByText('M-Pesa receipt')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Mark as paid another way' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Paid', exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Verified by the gateway', { exact: true })).toBeVisible();
  await expect(page.getByText(/^MOCK/)).toBeVisible();
  await axe(page);
  expect((await pushes(page)) - before).toBe(1);
});

test('an unreachable gateway is said plainly, with Retry now and Cancel, and recovers without a second prompt', async ({
  page,
}) => {
  await signIn(page, /Achieng/, PINS.achieng);
  await startSale(page, nextPhone(), '60', 'timeout_no_callback');
  const before = await pushes(page);
  await setFault(page, 'html404'); // what the gateway's Cloudflare error 1042 looks like
  try {
    await page.getByRole('button', { name: 'Request payment' }).click();
    // Not an error and not Paid: the outcome is unknown until the service answers.
    await expect(page.getByRole('heading', { name: 'Sending the request' })).toBeVisible();
    await expect(page.getByText(/Cannot reach the payment service yet/)).toHaveCount(0);
    const message = page.getByText(
      'Cannot reach the payment service yet. We are still trying. As far as we know nothing has been charged.',
    );
    await expect(message).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Paid', exact: true })).toHaveCount(0);
    await expect(page.getByText(/Trying for \d:\d\d\. If there is still no answer in \d:\d\d/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry now' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel sale' })).toBeVisible();
    await expect(page.getByText(/Customer can pay with the till/)).toHaveCount(0);
    await axe(page);

    // Retry now while the service is still down changes nothing and sends nothing.
    await page.getByRole('button', { name: 'Retry now' }).click();
    await expect(message).toBeVisible();
    expect((await pushes(page)) - before).toBe(0);

    // The service comes back: Retry now reaches it with the same key and one prompt is sent.
    await setFault(page, 'none');
    await page.getByRole('button', { name: 'Retry now' }).click();
    await expect(page.getByRole('heading', { name: 'Waiting for the customer' })).toBeVisible({ timeout: 10_000 });
    await expect(message).toHaveCount(0);
    expect((await pushes(page)) - before).toBe(1);
    // Leave nothing waiting for the tests that follow.
    await page.getByRole('button', { name: 'Cancel sale' }).click();
    await page.getByRole('button', { name: 'Yes, cancel the sale' }).click();
    await expect(page.getByRole('heading', { name: 'Sale cancelled' })).toBeVisible();
  } finally {
    await setFault(page, 'none');
  }
});

test('cancelling while the gateway has not answered warns that the request may already be out', async ({ page }) => {
  await signIn(page, /Brian/, PINS.brian);
  await startSale(page, nextPhone(), '75', 'timeout_no_callback');
  await setFault(page, 'http503');
  try {
    await page.getByRole('button', { name: 'Request payment' }).click();
    await expect(page.getByText(/Cannot reach the payment service yet/)).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Cancel sale' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('The request may already have reached the payment service');
    await expect(dialog).toContainText('check with the customer and your M-Pesa statement');
    await page.getByRole('button', { name: 'Yes, cancel the sale' }).click();
    await expect(page.getByRole('heading', { name: 'Sale cancelled' })).toBeVisible();
    await expect(page.locator('.status-body')).toContainText('Check with the customer and your M-Pesa statement');
    await expect(
      page.getByRole('listitem').filter({ hasText: 'Cancelled before the payment service answered' }),
    ).toBeVisible();
  } finally {
    await setFault(page, 'none');
  }
});

test('cancelled by the customer, then one retry sends exactly one new prompt', async ({ page }) => {
  await signIn(page, /Achieng/, PINS.achieng);
  await startSale(page, nextPhone(), '120', 'cancelled_by_user');
  const before = await pushes(page);
  await page.getByRole('button', { name: 'Request payment' }).click();
  await expect(page.getByRole('heading', { name: 'Cancelled by the customer' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/Customer can pay with the till instead/)).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('(prompt 2)')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Cancelled by the customer' })).toBeVisible({ timeout: 10_000 });
  expect((await pushes(page)) - before).toBe(2);
  await page.getByRole('button', { name: 'Cancel sale' }).click();
  await page.getByRole('button', { name: 'Yes, cancel the sale' }).click();
  await expect(page.getByRole('heading', { name: 'Sale cancelled' })).toBeVisible();
});

test('no response in time warns before a retry, and can be recorded as paid another way', async ({ page }) => {
  await signIn(page, /Brian/, PINS.brian);
  await startSale(page, nextPhone(), '90', 'timeout_no_callback');
  await page.getByRole('button', { name: 'Request payment' }).click();
  await expect(page.getByRole('heading', { name: 'No response in time' })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('dialog')).toContainText('check their M-Pesa message first');
  await page.getByRole('button', { name: 'Keep the sale' }).click();
  await page.getByRole('button', { name: 'Mark as paid another way' }).click();
  await page.getByLabel('How was it paid? (required)').fill('Paid at the till');
  await page.getByRole('button', { name: 'Record as paid another way' }).click();
  await expect(page.getByRole('heading', { name: 'Recorded as paid another way' })).toBeVisible();
  await expect(page.locator('.status-body')).toContainText('Not verified by the gateway.');
});

test('needs review is never shown as Paid', async ({ page }) => {
  await signIn(page, /Brian/, PINS.brian);
  await startSale(page, nextPhone(), '700', 'callback_then_query_disagree');
  await page.getByRole('button', { name: 'Request payment' }).click();
  await expect(page.getByRole('heading', { name: 'Needs a person to check' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('heading', { name: 'Paid', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await axe(page);
});

test('a reload while waiting finds the same sale and sends no new prompt', async ({ page }) => {
  await signIn(page, /Achieng/, PINS.achieng);
  await startSale(page, nextPhone(), '45', 'timeout_no_callback');
  const before = await pushes(page);
  await page.getByRole('button', { name: 'Request payment' }).click();
  await expect(page.getByRole('heading', { name: 'Waiting for the customer' })).toBeVisible();
  await page.goto('/');
  await expect(page.getByText('A sale is still waiting')).toBeVisible();
  await page.getByRole('button', { name: 'Open it' }).click();
  await expect(page.getByRole('heading', { name: 'Waiting for the customer' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: /Waiting for the customer|No response in time/ })).toBeVisible();
  expect((await pushes(page)) - before).toBe(1);
});

test('offline: says so, switches off payment requests, keeps the dashboard with its age', async ({ page, context }) => {
  await signIn(page, /Achieng/, PINS.achieng);
  await page.getByRole('link', { name: 'Today' }).click();
  await expect(page.getByText(/Updated \d\d:\d\d/)).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText(/^Offline\. Payments need the network/)).toBeVisible();
  await expect(page.getByText(/Offline: showing the last figures received/)).toBeVisible();
  await expect(page.getByText('Collected via M-Pesa, verified by the gateway')).toBeVisible();
  await page.getByRole('link', { name: 'Sell' }).click();
  await expect(page.getByRole('button', { name: 'New sale' })).toBeDisabled();
  await context.setOffline(false);
  await expect(page.getByRole('button', { name: 'New sale' })).toBeEnabled();
  await page.getByRole('button', { name: 'New sale' }).click();
  await keypad(page, nextPhone());
  await page.getByRole('button', { name: 'Next: amount' }).click();
  await keypad(page, '10');
  await context.setOffline(true);
  await expect(page.getByRole('button', { name: 'Request payment' })).toBeDisabled();
  await context.setOffline(false);
});

test('locks after inactivity and unlocks with the PIN', async ({ page }) => {
  await page.clock.install();
  await signIn(page, /Brian/, PINS.brian);
  await page.clock.runFor(200_000);
  await expect(page.getByRole('heading', { name: 'Locked' })).toBeVisible();
  await keypad(page, PINS.brian);
  await expect(page.getByRole('button', { name: 'New sale' })).toBeVisible();
});

test('attendants and the owner see different screens', async ({ page }) => {
  await signIn(page, /Achieng/, PINS.achieng);
  await expect(page.getByRole('link', { name: 'Shop' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Today' }).click();
  await expect(page.getByText('Collected via M-Pesa, verified by the gateway')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'By attendant' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out' }).click();

  await signIn(page, /Joseph Mwangi/, PINS.owner);
  await page.getByRole('link', { name: 'Today' }).click();
  await expect(page.getByRole('heading', { name: 'By attendant' })).toBeVisible();
  await axe(page);
  await page.getByRole('link', { name: 'Shop' }).click();
  await expect(page.getByRole('heading', { name: 'People' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Download CSV' })).toBeVisible();
  await axe(page);
});

test.describe('at 320 px', () => {
  test.use({ viewport: { width: 320, height: 640 } });
  test('screens fit without sideways scrolling', async ({ page }) => {
    const noOverflow = async () =>
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
      ).toBeLessThanOrEqual(0);
    await signIn(page, /Brian/, PINS.brian);
    await noOverflow();
    await startSale(page, nextPhone(), '25000', 'success');
    await noOverflow();
    await page.getByRole('button', { name: 'Request payment' }).click();
    await expect(page.getByRole('dialog')).toContainText('KES 25,000');
    await page.getByRole('button', { name: 'Yes, request it' }).click();
    await expect(page.getByRole('heading', { name: 'Paid', exact: true })).toBeVisible({ timeout: 15_000 });
    await noOverflow();
    await page.getByRole('link', { name: 'Today' }).click();
    await expect(page.getByText('Collected via M-Pesa, verified by the gateway')).toBeVisible();
    await noOverflow();
    await axe(page);
  });
});
