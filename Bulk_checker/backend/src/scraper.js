import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import {
  classifyResultText,
  detectCaptchaSignals,
  isMissingActivationDetails,
  isTransientVerificationText,
} from './classifier.js';

const CDP_HTTP_BASE = 'http://127.0.0.1:9222';
const CHROME_USER_DATA_DIR = 'C:\\ChromeAutomationProfile';
const DEFAULT_TARGET_URL = 'https://imeicheck.com/imei-check';

const DEVICE_INPUT_SELECTORS = [
  '#imeiFld',
  'input[name*="imei" i]',
  'input[id*="imei" i]',
  'input[name*="serial" i]',
  'input[id*="serial" i]',
  'input[placeholder*="imei" i]',
  'input[placeholder*="serial" i]',
  'form input[type="text"]',
  'form input[type="search"]',
  'form input:not([type="hidden"]):not([type="submit"]):not([type="button"])',
];

const SUBMIT_BUTTON_SELECTORS = [
  'button.checkImeiBtn',
  'button[type="submit"]',
  '#submitBtn',
  '.btn-check',
  'input[type="submit"]',
  'button:has-text("Check IMEI")',
  'button:has-text("Check")',
  'button:has-text("Submit")',
];

const DEDICATED_RESULT_SELECTORS = [
  '#result',
  '.result',
  '#imei-result',
  '.imei-result',
  '.mobile-info',
  '.swal2-html-container',
  '.swal2-popup',
];

const RESULT_CONTENT_REGEX =
  /(?:model\s*(?:description|name)?\s*[:\t]|imei\s*(?:number)?\s*[:\t]|serial\s*(?:number)?\s*[:\t]|activated\s*[:\t-]?\s*(?:yes|no)\b|warranty|sim[-\s]?lock\s*[:\t]|unlocked\s*[:\t]|error\s*!|invalid\s+(?:imei|serial)|not\s+found|daily\s+limit)/i;

function findChromeExecutable() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          process.env.LOCALAPPDATA
            ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe')
            : '',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ];

  return candidates.filter(Boolean).find((p) => fs.existsSync(p)) || null;
}

function killStaleAutomationChrome() {
  if (process.platform !== 'win32') return;

  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" | Where-Object { $_.CommandLine -like '*ChromeAutomationProfile*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      ],
      { stdio: 'ignore', timeout: 5000 }
    );
  } catch {
    // Ignore if no stale ChromeAutomationProfile process exists
  }

  for (const lockName of [
    'SingletonLock',
    'SingletonSocket',
    'SingletonCookie',
    'DevToolsActivePort',
  ]) {
    try {
      const lockPath = path.join(CHROME_USER_DATA_DIR, lockName);
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Ignore lock file cleanup errors
    }
  }
}

async function getCdpWebSocketUrl(fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetchImpl(`${CDP_HTTP_BASE}/json/version`, {
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`CDP /json/version returned HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data?.webSocketDebuggerUrl) {
      throw new Error('CDP /json/version did not return webSocketDebuggerUrl');
    }
    return String(data.webSocketDebuggerUrl).replace('ws://localhost:', 'ws://127.0.0.1:');
  } finally {
    clearTimeout(timer);
  }
}

export function buildChromeLaunchArgs(targetUrl = DEFAULT_TARGET_URL) {
  return [
    '--remote-debugging-port=9222',
    '--remote-allow-origins=*',
    `--user-data-dir=${CHROME_USER_DATA_DIR}`,
    '--start-maximized',
    '--new-window',
    targetUrl || DEFAULT_TARGET_URL,
  ];
}

function randomBetween(minMs, maxMs) {
  return Math.floor(minMs + Math.random() * (maxMs - minMs));
}

/**
 * Strips leading 'S'/'s' barcode prefix from 11-char Apple Serial Numbers
 * (e.g., "SC394LD7MN9" -> "C394LD7MN9").
 */
export function cleanAppleSerial(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[\s-]+/g, '')
    .toUpperCase();
  if (cleaned.length === 11 && cleaned.startsWith('S')) {
    return cleaned.slice(1);
  }
  return cleaned;
}

/**
 * Clean, single-site Playwright runner connected to real Chrome over CDP.
 * Supports IMEI-only, Serial-only, and paired IMEI+Serial fallback on the same All-in-One page.
 */
export class ImeiCheckerRunner {
  constructor({ onUpdate, onLog }) {
    this.onUpdate = onUpdate;
    this.onLog = onLog;
    this.resetState();
  }

  resetState() {
    this.status = 'IDLE'; // IDLE | RUNNING | PAUSED_CAPTCHA | PAUSED_MANUAL | COMPLETED | STOPPED | ERROR
    this.targetUrl = DEFAULT_TARGET_URL;
    this.minDelayMs = 10000;
    this.maxDelayMs = 16000;
    this.queue = [];
    this.currentIndex = 0;
    this.currentDevice = null;
    this.results = [];
    this.logs = [];
    this.captchaMessage = '';
    this.rateLimitMessage = '';
    this.consecutiveErrors = 0;
    this.stopRequested = false;
    this.pauseResolver = null;
    this.sleepCancel = null;
    this.cdpBrowser = null;
    this.context = null;
    this.page = null;
    this.createdPage = null;
  }

  getSnapshot() {
    const perfectCount = this.results.filter(
      (r) => r.classification === 'Perfect_Non_Activated'
    ).length;
    const preActivatedCount = this.results.filter(
      (r) => r.classification === 'Pre_Activated_Used'
    ).length;
    const reviewCount = this.results.filter(
      (r) => r.classification === 'Needs_Review'
    ).length;

    return {
      status: this.status,
      targetUrl: this.targetUrl,
      total: this.queue.length,
      processed: this.results.length,
      currentIndex: this.currentIndex,
      currentImei: this.currentDevice?.checkValue || null,
      currentDevice: this.currentDevice,
      captchaMessage: this.captchaMessage,
      rateLimitMessage: this.rateLimitMessage,
      consecutiveErrors: this.consecutiveErrors,
      counts: {
        perfect: perfectCount,
        preActivated: preActivatedCount,
        needsReview: reviewCount,
      },
      results: this.results,
      logs: this.logs.slice(-150),
    };
  }

  log(level, message) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
      level,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > 300) {
      this.logs.shift();
    }
    this.onLog?.(entry);
    this.emitUpdate();
  }

  emitUpdate() {
    this.onUpdate?.(this.getSnapshot());
  }

  async start({ devices, targetUrl, minDelaySec = 10, maxDelaySec = 16 }) {
    if (
      this.status === 'RUNNING' ||
      this.status === 'PAUSED_CAPTCHA' ||
      this.status === 'PAUSED_MANUAL' ||
      this.status === 'PAUSED_RATE_LIMIT'
    ) {
      throw new Error('A check session is already active. Stop it before starting a new one.');
    }

    this.resetState();
    this.queue = [...devices];
    this.targetUrl = (targetUrl || DEFAULT_TARGET_URL).trim();
    const minSec = Math.max(1, Number(minDelaySec) || 10);
    const maxSec = Math.max(minSec, Number(maxDelaySec) || 16);
    this.minDelayMs = minSec * 1000;
    this.maxDelayMs = maxSec * 1000;
    this.status = 'RUNNING';

    this.log(
      'info',
      `Starting Chrome automation for ${this.queue.length} device(s) on ${this.targetUrl} (${minSec}-${maxSec}s pacing).`
    );

    this.runLoop().catch((err) => {
      if (!this.stopRequested) {
        this.status = 'ERROR';
        this.log('error', `Unexpected runner error: ${err.message}`);
      }
    });
  }

  async connectOrLaunchRealChrome({
    spawnFn = spawn,
    cleanupFn = killStaleAutomationChrome,
    getWsUrlFn = getCdpWebSocketUrl,
    connectCdpFn = (wsUrl) => chromium.connectOverCDP(wsUrl),
    chromeExePath = null,
    pollIntervalMs = 500,
    pollTimeoutMs = 10000,
  } = {}) {
    const remoteCdpUrl = process.env.CHROME_CDP_URL?.trim();
    if (remoteCdpUrl) {
      this.log('info', `Connecting to remote Chrome CDP (${remoteCdpUrl})...`);
      this.cdpBrowser = await connectCdpFn(remoteCdpUrl);
      this.launchedFreshChrome = false;
      this.log('success', `Connected to remote Chrome CDP session.`);
      return;
    }

    if (process.env.VERCEL && !chromeExePath) {
      throw new Error(
        'Chrome Auto-Check cannot launch desktop Chrome inside Vercel serverless containers. Run the local backend (npm start) on your PC for the Local Chrome Bridge, or use Smart-Paste / Bulk API.'
      );
    }

    try {
      this.log('info', `Checking running Chrome CDP on ${CDP_HTTP_BASE}/json/version...`);
      const wsUrl = await getWsUrlFn();
      this.cdpBrowser = await connectCdpFn(wsUrl);
      this.launchedFreshChrome = false;
      this.log('success', `Connected to existing Chrome DevTools session (${wsUrl}).`);
      return;
    } catch (firstErr) {
      this.log(
        'info',
        `${CDP_HTTP_BASE}/json/version not responding (${firstErr.message}) — cleaning up hung ChromeAutomationProfile processes...`
      );
    }

    cleanupFn();
    await new Promise((r) => setTimeout(r, 800));

    const chromeExe = chromeExePath || findChromeExecutable();
    if (!chromeExe) {
      throw new Error('Google Chrome executable not found in Program Files or LocalAppData.');
    }

    fs.mkdirSync(CHROME_USER_DATA_DIR, { recursive: true });

    const launchUrl = this.targetUrl || DEFAULT_TARGET_URL;
    const args = buildChromeLaunchArgs(launchUrl);
    const child = spawnFn(chromeExe, args, { detached: true, stdio: 'ignore' });
    child.unref?.();

    this.log(
      'info',
      `Launched Chrome for ${launchUrl}; polling ${CDP_HTTP_BASE}/json/version every ${pollIntervalMs}ms (up to ${pollTimeoutMs / 1000}s)...`
    );

    const deadline = Date.now() + pollTimeoutMs;
    let readyWsUrl = '';
    let lastErr = null;

    while (Date.now() < deadline && !this.stopRequested) {
      try {
        readyWsUrl = await getWsUrlFn();
        if (readyWsUrl) break;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    if (!readyWsUrl) {
      throw new Error(
        `Chrome CDP did not respond on ${CDP_HTTP_BASE}/json/version within ${pollTimeoutMs / 1000}s: ${lastErr?.message || 'timeout'}`
      );
    }

    this.cdpBrowser = await connectCdpFn(readyWsUrl);
    this.launchedFreshChrome = true;
    this.log('success', `Connected to real Google Chrome via ${readyWsUrl}`);
  }

  async runLoop() {
    try {
      try {
        await this.connectOrLaunchRealChrome();
      } catch (launchErr) {
        this.status = 'ERROR';
        this.log('error', launchErr.message);
        this.emitUpdate();
        return;
      }

      const contexts = this.cdpBrowser.contexts();
      if (!contexts || contexts.length === 0) {
        throw new Error('Connected to Chrome over CDP, but no browser context was available.');
      }

      this.context = contexts[0];
      const existingPages = this.context.pages();
      const targetOrigin = (() => {
        try {
          return new URL(this.targetUrl).origin;
        } catch {
          return '';
        }
      })();
      const openedTargetPage =
        this.launchedFreshChrome && existingPages.length > 0
          ? existingPages.find((p) => targetOrigin && p.url().startsWith(targetOrigin)) ||
            existingPages[0]
          : null;

      if (openedTargetPage) {
        this.page = openedTargetPage;
        this.createdPage = null;
        await this.page.bringToFront().catch(() => {});
        await this.focusAndMaximizeWindow();
        if (!this.page.url().startsWith(this.targetUrl)) {
          this.log('info', `Opening ${this.targetUrl}`);
          await this.page.goto(this.targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        } else {
          await this.page
            .waitForLoadState('domcontentloaded', { timeout: 15000 })
            .catch(() => {});
        }
      } else {
        this.page = await this.context.newPage();
        this.createdPage = this.page;
        await this.page.bringToFront().catch(() => {});
        await this.focusAndMaximizeWindow();
        this.log('info', `Opening ${this.targetUrl}`);
        await this.page.goto(this.targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }

      await this.page.bringToFront().catch(() => {});
      await this.focusAndMaximizeWindow();

      // Human-like 3-5 second settle delay after initial page load
      const loadSettleMs = randomBetween(3000, 5000);
      this.log('info', `Waiting ${(loadSettleMs / 1000).toFixed(1)}s for page scripts to settle...`);
      await this.interruptibleSleep(loadSettleMs);

      let resumedFromCaptcha = false;

      while (this.currentIndex < this.queue.length && !this.stopRequested) {
        const device = this.queue[this.currentIndex];
        this.currentDevice = device;
        this.emitUpdate();

        this.log(
          'info',
          `[${this.currentIndex + 1}/${this.queue.length}] Checking ${device.checkType} ${device.checkValue}...`
        );

        const outcome = await this.checkDeviceWithFallback(device, { resumedFromCaptcha });
        resumedFromCaptcha = false;

        if (this.stopRequested) break;

        if (outcome.needsCaptcha) {
          await this.waitForCaptchaResolution(outcome.reason);
          if (this.stopRequested) break;
          resumedFromCaptcha = true;
          continue;
        }

        if (this.status === 'PAUSED_MANUAL') {
          await this.waitForManualResume();
          if (this.stopRequested) break;
        }

        this.results.push({
          ...outcome.result,
          checkedAt: new Date().toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }),
        });

        this.log(
          outcome.result.classification === 'Perfect_Non_Activated' ? 'success' : 'info',
          `${device.checkValue} -> ${outcome.result.model} | ${outcome.result.activationStatus} | Unlock: ${outcome.result.unlockStatus}`
        );

        this.currentIndex += 1;

        if (this.isFailedOrEmptyResult(outcome.result)) {
          this.consecutiveErrors += 1;
        } else {
          this.consecutiveErrors = 0;
        }

        this.emitUpdate();

        // Consecutive Error Auto-Pause (3 in a row): protect remaining queue from IP rate-limit
        if (this.consecutiveErrors >= 3 && !this.stopRequested) {
          await this.waitForRateLimitResolution();
          if (this.stopRequested) break;
          await this.ensureCleanTargetPage();
          continue;
        }

        if (this.currentIndex < this.queue.length && !this.stopRequested) {
          const delayMs = randomBetween(this.minDelayMs, this.maxDelayMs);
          this.log('info', `Human pacing delay: waiting ${(delayMs / 1000).toFixed(1)}s...`);
          await this.interruptibleSleep(delayMs);

          if (!this.stopRequested) {
            await this.ensureCleanTargetPage();
          }
        }
      }

      if (this.stopRequested) {
        this.status = 'STOPPED';
        this.log('warn', 'Automation stopped by user.');
      } else {
        this.status = 'COMPLETED';
        this.currentDevice = null;
        this.log('success', `Finished checking all ${this.results.length} device(s)!`);
      }
    } catch (err) {
      if (!this.stopRequested) {
        this.status = 'ERROR';
        this.log('error', `Chrome automation error: ${err.message}`);
      }
    } finally {
      await this.closeBrowser();
      this.emitUpdate();
    }
  }

  async ensureCleanTargetPage() {
    try {
      await this.dismissOverlaysAndPopups();
      const currentUrl = this.page.url();
      const hasInput = await this.findFirstVisible(DEVICE_INPUT_SELECTORS, 1500);

      if (!hasInput || !currentUrl.startsWith(this.targetUrl)) {
        await this.page.goto(this.targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        });
        const settleMs = randomBetween(3000, 5000);
        await this.interruptibleSleep(settleMs);
      }
    } catch {
      // Next iteration recovers cleanly
    }
  }

  async checkDeviceWithFallback(device, { resumedFromCaptcha = false } = {}) {
    const pages = this.context?.pages() || [];
    if (pages.length > 0 && !pages.includes(this.page)) {
      this.page = pages[pages.length - 1];
    }

    const primaryOutcome = await this.submitAndReadOnSameSite(device, {
      resumedFromCaptcha,
    });
    if (primaryOutcome.needsCaptcha) {
      return primaryOutcome;
    }

    let finalResult = primaryOutcome.result;

    // Smart Alternate Check: if IMEI check failed or lacked Activation/Warranty/Dates,
    // and this row ALSO has a valid Serial Number, check the Serial Number on the same All-in-One page!
    if (
      !this.stopRequested &&
      device.checkType === 'IMEI' &&
      device.imei &&
      device.serialNumber &&
      isMissingActivationDetails(finalResult)
    ) {
      this.log(
        'info',
        `Trying alternate Serial check (${device.serialNumber}) on ${this.targetUrl} for fuller details...`
      );
      await this.interruptibleSleep(randomBetween(3000, 5000));
      if (!this.stopRequested) {
        await this.ensureCleanTargetPage();
        const serialDevice = {
          ...device,
          checkValue: device.serialNumber,
          checkType: 'SERIAL',
        };
        const secondaryOutcome = await this.submitAndReadOnSameSite(serialDevice, {
          resumedFromCaptcha: false,
        });
        if (secondaryOutcome.needsCaptcha) {
          return secondaryOutcome;
        }

        const sec = secondaryOutcome.result;
        const primarySucceeded =
          finalResult.classification !== 'Needs_Review' && !finalResult.errorReason;

        if (sec.classification !== 'Needs_Review' && !sec.errorReason) {
          finalResult = {
            ...sec,
            imei: device.imei,
            serialNumber: device.serialNumber,
            checkValue: device.imei,
            checkType: 'IMEI+SERIAL',
            model:
              finalResult.model &&
              !['Unknown Model', 'Check Error', 'Needs Verification'].includes(finalResult.model)
                ? finalResult.model
                : sec.model,
            unlockStatus:
              sec.unlockStatus !== '—' ? sec.unlockStatus : finalResult.unlockStatus,
            rawSummary: `[IMEI] ${finalResult.rawSummary} || [SERIAL] ${sec.rawSummary}`.slice(
              0,
              600
            ),
          };
        } else if (primarySucceeded) {
          this.log(
            'info',
            `Alternate Serial check returned no extra details (${sec.errorReason || 'skipped'}); keeping valid IMEI result.`
          );
        } else {
          finalResult = {
            ...sec,
            imei: device.imei,
            serialNumber: device.serialNumber,
            checkValue: device.imei,
            checkType: 'IMEI+SERIAL',
            errorReason: finalResult.errorReason || sec.errorReason || '',
          };
        }
      }
    }

    return { needsCaptcha: false, result: finalResult };
  }

  async submitAndReadOnSameSite(device, { resumedFromCaptcha = false } = {}) {
    let inputLocator = null;

    if (resumedFromCaptcha) {
      // Immediately check #imeiFld visibility on Resume and proceed straight to typing
      this.log('info', 'Resuming on already-open Chrome tab without reloading...');
      const quickReady = await this.isInputBoxVisible();
      if (quickReady.visible && quickReady.locator) {
        inputLocator = quickReady.locator;
      } else {
        await this.dismissOverlaysAndPopups();
        const afterDismiss = await this.isInputBoxVisible();
        if (afterDismiss.visible && afterDismiss.locator) {
          inputLocator = afterDismiss.locator;
        } else {
          const stillBlocked = await this.inspectForCaptcha();
          if (stillBlocked.detected) {
            return { needsCaptcha: true, reason: stillBlocked.reason };
          }
          inputLocator = await this.findFirstVisible(DEVICE_INPUT_SELECTORS, 2500);
        }
      }
    } else {
      // Prioritize input box visibility over background text/scripts
      const quickReady = await this.isInputBoxVisible();
      if (quickReady.visible && quickReady.locator) {
        inputLocator = quickReady.locator;
      } else {
        const preCheck = await this.inspectForCaptcha();
        if (preCheck.detected) {
          return { needsCaptcha: true, reason: preCheck.reason };
        }

        await this.dismissOverlaysAndPopups();
        inputLocator = await this.findFirstVisible(DEVICE_INPUT_SELECTORS, 5000);
        if (!inputLocator) {
          const secondCheck = await this.inspectForCaptcha();
          if (secondCheck.detected) {
            return { needsCaptcha: true, reason: secondCheck.reason };
          }

          await this.page.goto(this.targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await this.interruptibleSleep(randomBetween(3000, 5000));

          const afterNavCheck = await this.inspectForCaptcha();
          if (afterNavCheck.detected) {
            return { needsCaptcha: true, reason: afterNavCheck.reason };
          }
          await this.dismissOverlaysAndPopups();
          inputLocator = await this.findFirstVisible(DEVICE_INPUT_SELECTORS, 5000);
        }
      }
    }

    if (!inputLocator) {
      return {
        needsCaptcha: false,
        result: {
          imei: device.imei,
          serialNumber: device.serialNumber,
          checkValue: device.checkValue,
          checkType: device.checkType,
          model: 'Check Error',
          activationStatus: 'Check Error',
          warrantyStatus: '—',
          unlockStatus: '—',
          purchaseDate: '—',
          activationDate: '—',
          warrantyExpiry: '—',
          errorReason: 'Could not locate input field on check page.',
          classification: 'Needs_Review',
          rawSummary: 'Could not locate input field on check page.',
        },
      };
    }

    const beforeUrl = this.page.url();
    const beforeText = await this.getBodyTextSafe();
    const beforeResultText = await this.extractDedicatedResultText();

    const valueToType =
      device.checkType === 'SERIAL'
        ? cleanAppleSerial(device.checkValue)
        : device.checkValue;

    if (device.checkType === 'SERIAL' && valueToType !== device.checkValue) {
      this.log(
        'info',
        `Stripped leading 'S' prefix for check: ${device.checkValue} -> ${valueToType}`
      );
    }

    await this.dismissOverlaysAndPopups();
    await inputLocator.click({ force: true }).catch(() => {});
    await inputLocator.focus().catch(() => {});
    await inputLocator.fill('').catch(() => {});
    await this.humanTypeWithJitter(inputLocator, valueToType);
    await this.page.waitForTimeout(300);

    // Verify the input box holds the exact entered IMEI/Serial before submitting
    if (typeof inputLocator.inputValue === 'function') {
      const typedValue = await inputLocator.inputValue().catch(() => '');
      if (String(typedValue).trim() !== String(valueToType).trim()) {
        this.log('warn', `Input mismatch ("${typedValue}"), re-filling ${valueToType}...`);
        await inputLocator.fill(String(valueToType)).catch(() => {});
        if (typeof inputLocator.dispatchEvent === 'function') {
          await inputLocator.dispatchEvent('input').catch(() => {});
          await inputLocator.dispatchEvent('change').catch(() => {});
        }
      }
    }

    await this.submitDeviceForm(inputLocator, beforeUrl, beforeResultText);

    const resultText = await this.waitForResultOrCaptcha(
      beforeText,
      beforeUrl,
      25000,
      beforeResultText
    );
    if (resultText.needsCaptcha) {
      return { needsCaptcha: true, reason: resultText.reason };
    }

    const snippet = String(resultText.text || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 260);
    this.log('info', `Raw result snippet: ${snippet || '(empty)'}`);

    const classified = classifyResultText(resultText.text, device);
    if (device.checkType === 'SERIAL' && classified.errorReason) {
      classified.errorReason = classified.errorReason.replace(
        /invalid\s+imei/gi,
        'Invalid Serial / Not Found'
      );
    }

    return {
      needsCaptcha: false,
      result: classified,
    };
  }

  async hasSubmissionStarted(beforeUrl, beforeResultText = '') {
    try {
      const currentUrl = this.page.url();
      if (currentUrl && beforeUrl && currentUrl !== beforeUrl) {
        return true;
      }
      const hasLoadingOrNewResult = await this.page.evaluate((prevResText) => {
        const proc = document.querySelector('#processingArea');
        if (proc && window.getComputedStyle(proc).display !== 'none') {
          return true;
        }
        const selectors = [
          '#result',
          '.result',
          '#imei-result',
          '.imei-result',
          '.mobile-info',
          '.swal2-html-container',
          '.swal2-popup',
        ];
        return selectors.some((sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const style = window.getComputedStyle(el);
          const txt = (el.innerText || '').trim();
          return (
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            txt.length > 0 &&
            txt !== String(prevResText || '').trim()
          );
        });
      }, beforeResultText);
      return Boolean(hasLoadingOrNewResult);
    } catch {
      return false;
    }
  }

  async submitDeviceForm(inputLocator, beforeUrl, beforeResultText = '') {
    await this.dismissOverlaysAndPopups();

    // (a) Click the submit button (force click if overlaid)
    const submitLocator = await this.findFirstVisible(SUBMIT_BUTTON_SELECTORS, 1500);
    if (submitLocator) {
      await submitLocator.click({ force: true }).catch(() => {});
      await this.page.waitForTimeout(900);
      if (await this.hasSubmissionStarted(beforeUrl, beforeResultText)) return;
    }

    // (b) Press Enter inside the input field
    await inputLocator.press('Enter').catch(() => {});
    await this.page.waitForTimeout(1100);
    if (await this.hasSubmissionStarted(beforeUrl, beforeResultText)) return;

    // (c) Direct DOM form submission fallback if still not submitted after 2 seconds
    this.log('info', 'Triggering fallback DOM form.submit() after button/Enter check...');
    await this.page
      .evaluate(() => {
        const fld = document.querySelector('#imeiFld');
        const form = fld ? fld.closest('form') : document.querySelector('form');
        if (form) {
          form.submit();
        }
      })
      .catch(() => {});
  }

  async humanTypeWithJitter(locator, text) {
    for (const ch of String(text || '')) {
      if (this.stopRequested) break;
      await locator.type(ch, { delay: 0 });
      await this.page.waitForTimeout(randomBetween(110, 160));
    }
  }

  async waitForResultOrCaptcha(beforeText, beforeUrl, timeoutMs = 25000) {
    this.log('info', 'Waiting up to 25s specifically for result container...');

    try {
      await this.page.waitForFunction(
        ({ prevText, prevUrl }) => {
          const explicitResultRegexes = [
            /model\s*(?:description|name)?\s*[:\t]/i,
            /imei\s*(?:number)?\s*[:\t]/i,
            /serial\s*(?:number)?\s*[:\t]/i,
            /activated\s*[:\t-]?\s*(?:yes|no)\b/i,
            /\bnon[-\s]?activated\b/i,
            /\bnot\s+activated\b/i,
            /\bunactivated\b/i,
            /valid\s+purchase\s+date/i,
            /repairs\s+and\s+service\s+coverage/i,
            /apple\s+limited\s+warranty/i,
            /warranty\s*(?:status|expired|expiration)?/i,
            /out\s+of\s+warranty/i,
            /unlocked\s*[:\t]/i,
            /sim[-\s]?lock/i,
            /error\s*!/i,
            /\binvalid\b/i,
            /not\s+found/i,
            /daily\s+limit/i,
          ];

          const isVisible = (el) => {
            if (!el) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden';
          };

          const resultSelectors = [
            '#result',
            '.result',
            '#imei-result',
            '.imei-result',
            '.mobile-info',
            '.swal2-html-container',
            '.swal2-popup',
          ];

          for (const sel of resultSelectors) {
            const el = document.querySelector(sel);
            if (isVisible(el)) {
              const txt = (el.innerText || '').trim();
              if (txt && explicitResultRegexes.some((re) => re.test(txt))) {
                return true;
              }
            }
          }

          const procArea = document.querySelector('#processingArea');
          if (isVisible(procArea)) {
            return false;
          }

          // Scan non-navigation result containers for result keywords
          const candidates = document.querySelectorAll(
            'main div, main section, main article, main table, .container div, .card, .card-body'
          );
          for (const el of candidates) {
            if (el.closest('header, nav, footer') || !isVisible(el)) continue;
            const txt = (el.innerText || '').trim();
            if (!txt || txt.length > 2500) continue;
            if (/^home\s+(?:\|\s*)?free\s+imei\s+check\b/i.test(txt)) continue;
            if (explicitResultRegexes.some((re) => re.test(txt))) {
              if (window.location.href !== prevUrl || txt !== prevText) {
                return true;
              }
            }
          }

          return false;
        },
        { prevText: beforeText, prevUrl: beforeUrl },
        { timeout: timeoutMs, polling: 400 }
      );
    } catch {
      // Timeout handled below
    }

    if (this.stopRequested) {
      return { needsCaptcha: false, text: '' };
    }

    await this.page.waitForTimeout(1000);

    // Check explicit challenge block if input box disappeared
    const captcha = await this.inspectForCaptcha();
    if (captcha.detected) {
      await this.page.bringToFront().catch(() => {});
      await this.focusAndMaximizeWindow();
      return { needsCaptcha: true, reason: captcha.reason };
    }

    // Extract ONLY from dedicated/result containers (never top navbar)
    const candidateText = await this.extractDedicatedResultText();

    if (!candidateText || isTransientVerificationText(candidateText)) {
      const currentUrl = this.page.url();
      const inputStillVisible = await this.isInputBoxVisible();
      if (inputStillVisible.visible || currentUrl === beforeUrl) {
        this.log(
          'warn',
          'Submission stayed on home form with no result container — bringing Chrome to front and pausing queue.'
        );
        await this.page.bringToFront().catch(() => {});
        await this.focusAndMaximizeWindow();
        return {
          needsCaptcha: true,
          reason:
            'Site blocked or stalled form submission (possible expired Turnstile/CAPTCHA token). Verify in Chrome window, then click Resume.',
        };
      }

      return {
        needsCaptcha: false,
        text: 'No result text returned from website.',
      };
    }

    return {
      needsCaptcha: false,
      text: candidateText,
    };
  }

  async extractDedicatedResultText() {
    for (const sel of DEDICATED_RESULT_SELECTORS) {
      try {
        const el = this.page.locator(sel).first();
        if (await el.isVisible()) {
          const txt = (await el.innerText()).trim();
          if (
            txt &&
            RESULT_CONTENT_REGEX.test(txt) &&
            !/^home\s+(?:\|\s*)?free\s+imei\s+check\b/i.test(txt)
          ) {
            return txt;
          }
        }
      } catch {
        // Ignore missing/detached selectors
      }
    }

    // Fallback: locate the smallest visible non-nav result container in DOM
    try {
      const containerText = await this.page.evaluate(() => {
        const resultRe =
          /(?:model\s*(?:description|name)?\s*[:\t]|imei\s*(?:number)?\s*[:\t]|serial\s*(?:number)?\s*[:\t]|activated\s*[:\t-]?\s*(?:yes|no)\b|warranty|sim[-\s]?lock|unlocked\s*[:\t]|error\s*!|\binvalid\b|not\s+found|daily\s+limit)/i;
        const navNoiseRe = /^home\s+(?:\|\s*)?free\s+imei\s+check\b/i;

        const elements = Array.from(
          document.querySelectorAll('div, section, article, table, ul, p')
        );
        let best = '';
        for (const el of elements) {
          if (el.closest('header, nav, footer')) continue;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const txt = (el.innerText || '').trim();
          if (!txt || txt.length > 2500 || navNoiseRe.test(txt)) continue;
          if (!resultRe.test(txt)) continue;
          if (!best || txt.length < best.length) {
            best = txt;
          }
        }
        return best;
      });
      if (containerText && RESULT_CONTENT_REGEX.test(containerText)) {
        return containerText;
      }
    } catch {
      // Ignore DOM scan errors
    }

    return '';
  }

  trimNavHeaderFromResult(fullText) {
    const lines = String(fullText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const startIdx = lines.findIndex((l) =>
      /^(?:model\s*(?:description|name)?\s*[:\t]|brand\s*[:\t]|imei\s*(?:number)?\s*[:\t]|serial\s*(?:number)?\s*[:\t]|activated\s*[:\t]|error\s*!|invalid\s+(?:imei|serial)|not\s+found|daily\s+limit)/i.test(
        l
      )
    );
    if (startIdx >= 0) {
      return lines.slice(startIdx).join('\n');
    }
    return lines.join('\n');
  }

  extractNewlyRenderedText(beforeText, fullText) {
    const prevLines = new Set(
      String(beforeText || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    );
    const addedLines = String(fullText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !prevLines.has(l));
    return addedLines.join('\n');
  }

  async dismissOverlaysAndPopups() {
    if (!this.page) return;
    try {
      await this.page.keyboard.press('Escape').catch(() => {});
      for (const btnSel of ['.swal2-confirm', '.swal2-close']) {
        try {
          const btn = this.page.locator(btnSel).first();
          if (await btn.isVisible()) {
            await btn.click({ force: true, timeout: 1000 }).catch(() => {});
          }
        } catch {
          // Ignore missing SweetAlert buttons
        }
      }
      await this.page
        .evaluate(() => {
          document
            .querySelectorAll(
              'ins.adsbygoogle, .swal2-container, [id^="aswift_"], [id*="google_vignette"]'
            )
            .forEach((el) => el.remove());
        })
        .catch(() => {});
    } catch {
      // Ignore cleanup errors
    }
  }

  async isInputBoxVisible() {
    if (!this.page) return { visible: false, locator: null };
    try {
      const imeiFld = this.page.locator('#imeiFld').first();
      if (await imeiFld.isVisible()) {
        return { visible: true, locator: imeiFld };
      }
    } catch {
      // Fallback to generic selectors
    }

    for (const sel of DEVICE_INPUT_SELECTORS) {
      if (sel === '#imeiFld') continue;
      try {
        const locator = this.page.locator(sel).first();
        if (await locator.isVisible()) {
          return { visible: true, locator };
        }
      } catch {
        // Ignore missing/invalid selector
      }
    }

    return { visible: false, locator: null };
  }

  async inspectForCaptcha() {
    try {
      // 1. Prioritize #imeiFld / input visibility over background scripts or HTML text
      const { visible } = await this.isInputBoxVisible();
      if (visible) {
        return { detected: false, reason: '' };
      }
      // 2. Only trigger CAPTCHA pause if input is NOT visible AND document.body.innerText
      // explicitly contains "Verify you are human" or "Checking your browser"
      const bodyText = await this.getBodyTextSafe();
      return detectCaptchaSignals({ bodyText, inputVisible: false });
    } catch {
      return { detected: false, reason: '' };
    }
  }

  async hasVisibleCaptchaChallengeBox() {
    try {
      return await this.page.evaluate(() => {
        const frames = document.querySelectorAll(
          'iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha.com"]'
        );
        return Array.from(frames).some((frame) => {
          const rect = frame.getBoundingClientRect();
          const style = window.getComputedStyle(frame);
          return (
            rect.width > 40 &&
            rect.height > 40 &&
            style.display !== 'none' &&
            style.visibility !== 'hidden'
          );
        });
      });
    } catch {
      return false;
    }
  }

  async focusAndMaximizeWindow() {
    if (!this.page || !this.context) return;
    try {
      const cdp = await this.context.newCDPSession(this.page);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState: 'maximized' },
      });
      await cdp.detach().catch(() => {});
    } catch {
      // Ignore if CDP bounds call is unsupported
    }
    await this.page.bringToFront().catch(() => {});
  }

  async waitForCaptchaResolution(reason) {
    await this.focusAndMaximizeWindow();
    this.status = 'PAUSED_CAPTCHA';
    this.captchaMessage =
      'CAPTCHA Detected: Please solve it in the open Chrome window, then click Resume';
    this.log('warn', `${this.captchaMessage} (${reason})`);
    this.emitUpdate();

    await new Promise((resolve) => {
      this.pauseResolver = resolve;
    });

    this.captchaMessage = '';
    if (!this.stopRequested) {
      this.status = 'RUNNING';
      this.log('info', 'Resuming on already-open Chrome page...');
      this.emitUpdate();
    }
  }

  isFailedOrEmptyResult(res) {
    if (!res) return true;
    return (
      res.classification === 'Needs_Review' ||
      res.model === 'Check Error' ||
      res.activationStatus === 'Check Error' ||
      res.activationStatus === 'Needs Verification' ||
      String(res.errorReason || '').includes('No device details returned') ||
      /home\s*\|\s*free\s*imei/i.test(res.rawSummary || '')
    );
  }

  async waitForRateLimitResolution() {
    this.status = 'PAUSED_RATE_LIMIT';
    this.rateLimitMessage =
      'IP Rate Limit Reached on imeicheck.com — Switch Wi-Fi / Mobile Hotspot (toggle Airplane Mode) or switch Check Site in Settings, then click Retry Failed & Resume.';
    this.log('warn', this.rateLimitMessage);
    this.emitUpdate();

    await new Promise((resolve) => {
      this.pauseResolver = resolve;
    });

    this.rateLimitMessage = '';
    this.consecutiveErrors = 0;
    if (!this.stopRequested) {
      this.status = 'RUNNING';
      this.log('info', `Resuming queue on ${this.targetUrl}...`);
      this.emitUpdate();
    }
  }

  async waitForManualResume() {
    this.log('warn', 'Queue paused by user. Click Resume to continue.');
    this.emitUpdate();
    await new Promise((resolve) => {
      this.pauseResolver = resolve;
    });
    if (!this.stopRequested) {
      this.status = 'RUNNING';
      this.log('info', 'Queue resumed.');
      this.emitUpdate();
    }
  }

  pause() {
    if (this.status === 'RUNNING') {
      this.status = 'PAUSED_MANUAL';
      this.log('warn', 'Pause requested. Will pause after current step.');
      this.emitUpdate();
    }
  }

  resume({ targetUrl, retryFailed = false } = {}) {
    if (targetUrl && typeof targetUrl === 'string' && targetUrl.trim()) {
      const nextUrl = targetUrl.trim();
      if (nextUrl !== this.targetUrl) {
        this.targetUrl = nextUrl;
        this.log('info', `Switched Check Site URL to ${this.targetUrl}`);
      }
    }

    if (retryFailed) {
      const failed = this.results.filter((r) => this.isFailedOrEmptyResult(r));
      if (failed.length > 0) {
        this.results = this.results.filter((r) => !this.isFailedOrEmptyResult(r));
        const requeueDevices = failed.map((r) => {
          const checkValue = r.checkValue || r.imei || r.serialNumber || '';
          return {
            id: `dev-${checkValue}`,
            imei: r.imei || '',
            serialNumber: r.serialNumber || '',
            checkValue,
            checkType: r.imei ? 'IMEI' : 'SERIAL',
          };
        });
        this.queue.splice(this.currentIndex, 0, ...requeueDevices);
        this.log(
          'info',
          `Re-queued ${requeueDevices.length} failed device(s) at front of remaining queue.`
        );
        this.emitUpdate();
      }
    }

    if (this.pauseResolver) {
      const resolve = this.pauseResolver;
      this.pauseResolver = null;
      resolve();
    }
  }

  async stop() {
    this.stopRequested = true;
    if (this.sleepCancel) {
      this.sleepCancel();
      this.sleepCancel = null;
    }
    if (this.pauseResolver) {
      const resolve = this.pauseResolver;
      this.pauseResolver = null;
      resolve();
    }
    await this.closeBrowser();
    if (
      this.status === 'RUNNING' ||
      this.status === 'PAUSED_CAPTCHA' ||
      this.status === 'PAUSED_MANUAL' ||
      this.status === 'PAUSED_RATE_LIMIT'
    ) {
      this.status = 'STOPPED';
      this.emitUpdate();
    }
  }

  async closeBrowser() {
    if (this.createdPage) {
      try {
        await this.createdPage.close();
      } catch {
        // Ignore if already closed
      }
      this.createdPage = null;
    }
    if (this.cdpBrowser) {
      try {
        await this.cdpBrowser.close();
      } catch {
        // Ignore disconnect errors
      }
      this.cdpBrowser = null;
    }
    this.context = null;
    this.page = null;
  }

  async findFirstVisible(selectors, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.stopRequested) {
      for (const selector of selectors) {
        try {
          const locator = this.page.locator(selector).first();
          if (await locator.isVisible()) {
            return locator;
          }
        } catch {
          // Ignore invalid selector checks
        }
      }
      await this.page.waitForTimeout(250);
    }
    return null;
  }

  async getBodyTextSafe() {
    try {
      return await this.page.evaluate(() => document.body?.innerText || '');
    } catch {
      return '';
    }
  }

  async interruptibleSleep(ms) {
    const endAt = Date.now() + Math.max(0, Number(ms) || 0);
    while (Date.now() < endAt && !this.stopRequested) {
      if (this.status === 'PAUSED_MANUAL') {
        await this.waitForManualResume();
        if (this.stopRequested) break;
      }
      const chunk = Math.min(250, Math.max(0, endAt - Date.now()));
      if (chunk <= 0) break;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.sleepCancel = null;
          resolve();
        }, chunk);
        this.sleepCancel = () => {
          clearTimeout(timer);
          this.sleepCancel = null;
          resolve();
        };
      });
    }
  }
}
