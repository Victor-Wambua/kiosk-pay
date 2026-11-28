// Phone-size screenshots of the main screens, taken from a local demo run against the gateway stub.
// Needs `npm run stub` and `npm run dev` running. Run: PW_CHROMIUM=/path/to/chrome node scripts/screenshots.mjs
// All data is synthetic (the demo shop and made-up 07XX numbers).
import { chromium } from '@playwright/test';

const base = process.env.BASE_URL ?? 'http://localhost:8790';
const out = 'docs/screenshots';
const browser = await chromium.launch({
  executablePath: process.env.PW_CHROMIUM || process.env.CHROME_PATH || undefined,
});
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  colorScheme: process.env.SCHEME === 'dark' ? 'dark' : 'light',
  serviceWorkers: 'block',
});
const page = await context.newPage();
const suffix = process.env.SCHEME === 'dark' ? '-dark' : '';
const shot = (name, fullPage = false) => page.screenshot({ path: `${out}/${name}${suffix}.png`, fullPage });

async function pin(digits) {
  for (const d of digits) await page.getByRole('button', { name: d, exact: true }).click();
}

async function sale(phone, amount, scenario) {
  await page.goto(`${base}/#/sale/new`);
  await page.getByRole('heading', { name: "Customer's M-Pesa number" }).waitFor();
  await pin(phone);
  if (phone === '0712345678') await shot('2-number');
  await page.getByRole('button', { name: 'Next: amount' }).click();
  await pin(amount);
  if (scenario) await page.getByLabel('Demo outcome (mock gateway only)').selectOption(scenario);
  if (phone === '0712345678') await shot('3-amount');
  await page.getByRole('button', { name: 'Request payment' }).click();
  await page.locator('.status-card').waitFor();
}

await page.goto(base);
await page.getByRole('button', { name: /Achieng/ }).waitFor();
await shot('1-login');
await page.getByRole('button', { name: /Achieng/ }).click();
await pin('135792');
await page.getByRole('button', { name: 'New sale' }).waitFor();

await sale('0712345678', '350', 'success');
await page.getByRole('heading', { name: 'Waiting for the customer' }).waitFor();
await shot('4-waiting');
await page.getByRole('heading', { name: 'Confirming the payment' }).waitFor({ timeout: 15_000 });
await shot('5-confirming');
await page.getByRole('heading', { name: 'Paid', exact: true }).waitFor({ timeout: 15_000 });
await shot('6-paid');

await sale('0722000111', '1200', 'callback_then_query_disagree');
await page.getByRole('heading', { name: 'Needs a person to check' }).waitFor({ timeout: 15_000 });
await shot('7-needs-review');

// A few more sales so the dashboard has something to show.
await sale('0733000222', '80', 'success');
await page.getByRole('heading', { name: 'Paid', exact: true }).waitFor({ timeout: 15_000 });
await sale('0744000333', '560', 'cancelled_by_user');
await page.getByRole('heading', { name: 'Cancelled by the customer' }).waitFor({ timeout: 15_000 });

// The owner's dashboard.
await page.getByRole('button', { name: 'Sign out' }).click();
await page.getByRole('button', { name: /Joseph Mwangi/ }).click();
await pin('246810');
await page.goto(`${base}/#/dashboard`);
await page.locator('.ledger-total').waitFor();
await page.waitForTimeout(500);
// The bottom bar is fixed; keep it out of the middle of a full-page capture.
await page.addStyleTag({ content: '.nav { position: static; }' });
await shot('8-dashboard', true);
await page.getByRole('button', { name: 'Close the day' }).click();
await page.getByRole('button', { name: 'Yes, close the day' }).click();
await page.getByText(/Closed by/).waitFor();
await page.locator('#close-title').scrollIntoViewIfNeeded();
await shot('9-day-close');

await browser.close();
console.log(`Saved screenshots to ${out}/`);
