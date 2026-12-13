import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';

const PREVIEW_URL = 'http://127.0.0.1:4173';
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

function findBrowser() {
  if (fs.existsSync(CHROME_PATH)) return CHROME_PATH;
  if (fs.existsSync(EDGE_PATH)) return EDGE_PATH;
  throw new Error('Neither Chrome nor Edge found on system.');
}

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulltrace-e2e-'));
  const viteBin = path.resolve('node_modules/vite/bin/vite.js');
  const server = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', '4173', '--strictPort'], {
    stdio: 'ignore',
  });

  try {
    await waitForServer(PREVIEW_URL);
    const browser = await chromium.launch({
      executablePath: findBrowser(),
      headless: true,
    });

    const context = await browser.newContext({
      acceptDownloads: true,
      viewport: { width: 1366, height: 900 },
    });
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    const externalRequests = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith(PREVIEW_URL) && !u.startsWith('blob:') && !u.startsWith('data:')) {
        externalRequests.push(u);
      }
    });

    await page.goto(PREVIEW_URL, { waitUntil: 'networkidle' });

    // 1. Check strict monochrome palette (R === G === B on computed styles)
    const colorCheck = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('body, header, button, .pill, .telemetry-cell, .dropzone'));
      const nonMono = [];
      const parseRgb = (s) => {
        const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3])];
      };
      for (const el of els) {
        const cs = getComputedStyle(el);
        for (const prop of ['color', 'backgroundColor', 'borderTopColor']) {
          const rgb = parseRgb(cs[prop]);
          if (rgb && (rgb[0] !== rgb[1] || rgb[1] !== rgb[2])) {
            nonMono.push({ tag: el.tagName, prop, val: cs[prop] });
          }
        }
      }
      return nonMono;
    });
    if (colorCheck.length > 0) {
      throw new Error(`Non-monochrome colors detected: ${JSON.stringify(colorCheck)}`);
    }

    // 2. Toggle Light / Dark monochrome theme
    await page.getByRole('button', { name: 'Toggle monochrome theme' }).click();
    const themeLight = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    if (themeLight !== 'light') throw new Error(`Expected light theme, got ${themeLight}`);
    await page.getByRole('button', { name: 'Toggle monochrome theme' }).click();
    const themeDark = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    if (themeDark !== 'dark') throw new Error(`Expected dark theme, got ${themeDark}`);

    // 3. Click Test Samples and verify Web Worker scrubbing + Bit-Exact SHA-256
    await page.getByRole('button', { name: 'Test Samples' }).click();
    await page.waitForFunction(() => {
      const cells = document.querySelectorAll('.telemetry-value');
      return cells[0]?.textContent?.trim() === '3' && cells[3]?.textContent?.trim() === '3 / 3';
    }, null, { timeout: 15000 });

    const badgeText = await page.locator('.proof-card').textContent();
    if (!badgeText?.includes('0% COMPRESSION VERIFIED') || !badgeText?.includes('0 UNWANTED TAGS LEFT')) {
      throw new Error(`Unexpected proof card text: ${badgeText}`);
    }

    // 4. Test Orientation policy toggle re-scrubs cleanly
    await page.locator('.queue-item', { hasText: 'leica_street_gps.jpg' }).locator('.queue-select-btn').click();
    await page.locator('label.toggle-row', { hasText: 'Preserve EXIF Orientation Only' }).click();
    await page.waitForFunction(() => {
      const text = document.body.textContent || '';
      return text.includes('Post-Scrub Audit (1)');
    }, null, { timeout: 10000 });
    await page.locator('label.toggle-row', { hasText: 'Preserve EXIF Orientation Only' }).click();
    await page.waitForFunction(() => {
      const text = document.body.textContent || '';
      return text.includes('Post-Scrub Audit (0)');
    }, null, { timeout: 10000 });

    // 5. Test ZIP Batch Export and verify contents have 0 leaked secrets
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export All' }).click(),
    ]);
    const zipPath = path.join(downloadDir, download.suggestedFilename());
    await download.saveAs(zipPath);
    const zipBytes = new Uint8Array(fs.readFileSync(zipPath));
    const unzipped = unzipSync(zipBytes);
    const names = Object.keys(unzipped);
    if (names.length !== 3) {
      throw new Error(`Expected 3 files in exported ZIP, got ${names.join(', ')}`);
    }
    for (const [fname, content] of Object.entries(unzipped)) {
      const rawStr = Buffer.from(content).toString('latin1');
      if (rawStr.includes('Leica Camera AG') || rawStr.includes('+47.3769') || rawStr.includes('Studio Workstation')) {
        throw new Error(`Metadata leak found inside exported ZIP entry ${fname}`);
      }
    }

    // 6. Test unsupported file graceful error handling
    const badPath = path.join(downloadDir, 'not_media.txt');
    fs.writeFileSync(badPath, 'hello plain text');
    await page.locator('input[type="file"]').setInputFiles(badPath);
    await page.locator('.queue-item', { hasText: 'not_media.txt' }).waitFor({ timeout: 5000 });
    await page.locator('.queue-item', { hasText: 'not_media.txt' }).click();
    const errBanner = await page.locator('.error-banner').textContent();
    if (!errBanner?.includes('Unsupported')) {
      throw new Error(`Expected graceful error banner, got: ${errBanner}`);
    }

    // 7. Test responsive mobile viewport (390x844) with zero horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    if (overflow) {
      throw new Error('Horizontal overflow detected on mobile 390px viewport.');
    }

    // 8. Test Offline Service Worker reload
    await page.evaluate(async () => {
      if ('serviceWorker' in navigator) {
        await navigator.serviceWorker.ready;
      }
    });
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Test Samples' }).click();
    await page.waitForFunction(() => {
      const cells = document.querySelectorAll('.telemetry-value');
      return cells[0]?.textContent?.trim() === '3';
    }, null, { timeout: 15000 });

    if (consoleErrors.length > 0) {
      throw new Error(`Console errors: ${consoleErrors.join(' | ')}`);
    }
    if (pageErrors.length > 0) {
      throw new Error(`Page errors: ${pageErrors.join(' | ')}`);
    }
    if (externalRequests.length > 0) {
      throw new Error(`External network requests detected: ${externalRequests.join(', ')}`);
    }

    console.log('E2E_ALL_PASSED', {
      zipEntries: names,
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
      externalRequests: externalRequests.length,
    });

    await browser.close();
  } finally {
    server.kill();
    fs.rmSync(downloadDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('E2E_FAILED:', err);
  process.exit(1);
});
