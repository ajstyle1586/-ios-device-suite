import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import {
  validateImei,
  validateSerialNumber,
  normalizeDeviceInput,
  classifyResultText,
  detectCaptchaSignals,
  isTransientVerificationText,
  isMissingActivationDetails,
} from '../src/classifier.js';
import { buildSortedWorkbookBuffer } from '../src/excel.js';
import {
  buildChromeLaunchArgs,
  cleanAppleSerial,
  ImeiCheckerRunner,
} from '../src/scraper.js';

test('validateImei validates Luhn checksum correctly', () => {
  assert.equal(validateImei('353915102509322').valid, true);
  assert.equal(validateImei('35-391510-250932-2').cleaned, '353915102509322');
  assert.equal(validateImei('353915102509321').valid, false);
  assert.equal(validateImei('12345').valid, false);
});

test('validateSerialNumber validates 10-12 char Apple serials', () => {
  const sn1 = validateSerialNumber('c02z9123md6r');
  assert.equal(sn1.valid, true);
  assert.equal(sn1.cleaned, 'C02Z9123MD6R');

  assert.equal(validateSerialNumber('SC394LD7MN9').valid, true);
  assert.equal(validateSerialNumber('SERIALNUMBER').valid, false);
  assert.equal(validateSerialNumber('1234567890').valid, false);
  assert.equal(validateSerialNumber('ABC12').valid, false);
});

test('normalizeDeviceInput pairs IMEI + Serial and prefers IMEI as primary', () => {
  const paired = normalizeDeviceInput({
    imei: '353915102509322',
    serialNumber: 'f2l1234567ab',
  });
  assert.equal(paired.valid, true);
  assert.equal(paired.checkType, 'IMEI');
  assert.equal(paired.checkValue, '353915102509322');
  assert.equal(paired.serialNumber, 'F2L1234567AB');

  const fallback = normalizeDeviceInput({
    imei: '353915102509321',
    serialNumber: 'g6t1234567cd',
  });
  assert.equal(fallback.valid, true);
  assert.equal(fallback.checkType, 'SERIAL');
  assert.equal(fallback.checkValue, 'G6T1234567CD');
});

test('strict classification: Model without activation fields -> Model_Verified, ONLY SERIAL -> Needs Verification', () => {
  const unlockedModel = classifyResultText(
    'Model: iPhone 16 Pro (A3714) [Global]\nUnlocked: ON',
    { imei: '353915102509322', checkType: 'IMEI' }
  );
  assert.equal(unlockedModel.classification, 'Model_Verified');
  assert.equal(unlockedModel.model, 'iPhone 16 Pro (A3714) [Global]');
  assert.equal(unlockedModel.activationStatus, 'Unlocked: ON');
  assert.equal(unlockedModel.unlockStatus, 'Unlocked: ON');
  assert.equal(unlockedModel.errorReason, '');

  const modelOnly = classifyResultText(
    'Success\nModel: iPhone 15 Pro 256GB\nSimLock: Unlocked',
    { imei: '353915102509322', serialNumber: 'SC394LD7MN9', checkType: 'IMEI' }
  );
  assert.equal(modelOnly.classification, 'Model_Verified');
  assert.equal(modelOnly.activationStatus, 'Unlocked');
  assert.equal(modelOnly.errorReason, '');
  assert.equal(isMissingActivationDetails(modelOnly), true);

  const onlySerialErr = classifyResultText(
    'Error!\nONLY SERIAL ALLOWED',
    { imei: '353915102509322', checkType: 'IMEI' }
  );
  assert.equal(onlySerialErr.classification, 'Needs_Review');
  assert.equal(onlySerialErr.activationStatus, 'Needs Verification');
  assert.equal(onlySerialErr.errorReason, 'ONLY SERIAL ALLOWED');

  const noModelOrActivation = classifyResultText(
    'Success\nRegion: USA',
    { imei: '353915102509322', checkType: 'IMEI' }
  );
  assert.equal(noModelOrActivation.classification, 'Needs_Review');
  assert.equal(noModelOrActivation.activationStatus, 'Check Error');
  assert.ok(noModelOrActivation.errorReason.length > 0);
});

test('classifyResultText handles Valid Purchase Date: No, Apple Limited Warranty, and limit errors', () => {
  const nonAct = classifyResultText(
    'Model Description: iPhone 15 Pro Max 256GB\nValid Purchase Date: No',
    { imei: '353915102509322', serialNumber: 'F2L1234567AB', checkType: 'IMEI' }
  );
  assert.equal(nonAct.classification, 'Perfect_Non_Activated');
  assert.equal(nonAct.activationStatus, 'Perfect (Non-Activated)');
  assert.equal(nonAct.purchaseDate, 'Not Activated');
  assert.equal(nonAct.activationDate, 'Not Activated');

  const limitedWarranty = classifyResultText(
    'Model: iPhone 14 Pro 128GB\nApple Limited Warranty: Active\nWarranty Expiration: 2026-11-14',
    { imei: '356938035643809', checkType: 'IMEI' }
  );
  assert.equal(limitedWarranty.classification, 'Pre_Activated_Used');
  assert.equal(limitedWarranty.activationStatus, 'Pre-Activated / Used');
  assert.equal(limitedWarranty.warrantyExpiry, '2026-11-14');
  assert.equal(limitedWarranty.purchaseDate, '2025-11-14 (Est.)');
  assert.equal(limitedWarranty.activationDate, '2025-11-14 (Est.)');

  const rateLimited = classifyResultText(
    'Daily limit reached. Please try again tomorrow.',
    { imei: '356938035643809', checkType: 'IMEI' }
  );
  assert.equal(rateLimited.classification, 'Needs_Review');
  assert.equal(rateLimited.activationStatus, 'Needs Verification');
  assert.equal(rateLimited.errorReason, 'Daily limit reached. Please try again tomorrow.');
});

test('detectCaptchaSignals and isTransientVerificationText behave accurately', () => {
  assert.equal(
    detectCaptchaSignals({ bodyText: 'Verify you are human', inputVisible: false }).detected,
    true
  );
  assert.equal(
    detectCaptchaSignals({ bodyText: 'Checking your browser before continuing', inputVisible: false }).detected,
    true
  );
  assert.equal(
    detectCaptchaSignals({ bodyText: 'Verify you are human', inputVisible: true }).detected,
    false
  );
  assert.equal(
    detectCaptchaSignals({
      bodyText: 'Completing Cloudflare security verification loading...',
      inputVisible: false,
    }).detected,
    false
  );
  assert.equal(
    detectCaptchaSignals({
      bodyText: 'Enter IMEI Number (15 Digits) Or Serial Number Check IMEI',
    }).detected,
    false
  );
  assert.equal(
    isTransientVerificationText(
      'Security Verification... | Completing Cloudflare verification. Please wait... | Loading...'
    ),
    true
  );
  assert.equal(isTransientVerificationText('Completed! | Displaying results...'), true);
  assert.equal(isTransientVerificationText('Home | FREE IMEI CHECK'), true);
  assert.equal(
    isTransientVerificationText('Model: iPhone 15 Pro\nActivated: No\nPlease activate your iPhone'),
    false
  );
});

test('buildSortedWorkbookBuffer uses required column headers across 2 sheets', () => {
  const buf = buildSortedWorkbookBuffer([
    {
      imei: '353915102509322',
      serialNumber: 'F2L1234567AB',
      checkType: 'IMEI',
      model: 'iPhone 15 Pro',
      activationStatus: 'Perfect (Non-Activated)',
      warrantyStatus: 'Unactivated',
      purchaseDate: 'Not Activated',
      activationDate: 'Not Activated',
      warrantyExpiry: '—',
      unlockStatus: 'Unlocked: ON',
      errorReason: '',
      classification: 'Perfect_Non_Activated',
      rawSummary: 'Activated: No',
      checkedAt: '2026-12-03',
    },
    {
      imei: '',
      serialNumber: 'SC394LD7MN9',
      checkType: 'SERIAL',
      model: 'iPhone 14',
      activationStatus: 'Pre-Activated / Used',
      warrantyStatus: 'Warranty Expired',
      purchaseDate: '2024-01-10',
      activationDate: '2024-01-10',
      warrantyExpiry: '2025-01-10',
      unlockStatus: 'Sim-Lock: Unlocked',
      errorReason: '',
      classification: 'Pre_Activated_Used',
      rawSummary: 'Warranty Expired',
      checkedAt: '2026-12-03',
    },
  ]);

  const wb = XLSX.read(buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['Perfect_Non_Activated', 'Pre_Activated_Used']);
  const sheet1 = XLSX.utils.sheet_to_json(wb.Sheets['Perfect_Non_Activated']);
  const sheet2 = XLSX.utils.sheet_to_json(wb.Sheets['Pre_Activated_Used']);
  assert.equal(sheet1[0].IMEI, '353915102509322');
  assert.equal(sheet1[0].Serial_Number, 'F2L1234567AB');
  assert.equal(sheet1[0].Model, 'iPhone 15 Pro');
  assert.equal(sheet1[0].Activation_Status, 'Perfect (Non-Activated)');
  assert.equal(sheet1[0].Purchase_Activation_Date, 'Not Activated');
  assert.equal(sheet1[0].Unlock_Status, 'Unlocked: ON');
  assert.equal(sheet2[0].Serial_Number, 'SC394LD7MN9');
  assert.equal(sheet2[0].Purchase_Activation_Date, '2024-01-10');
  assert.equal(sheet2[0].Warranty_Expiry, '2025-01-10');
  assert.equal(sheet2[0].Unlock_Status, 'Sim-Lock: Unlocked');
});

test('ImeiCheckerRunner exposes interruptibleSleep and cleanAppleSerial strips leading S from 11-char serials', async () => {
  assert.equal(cleanAppleSerial('SC394LD7MN9'), 'C394LD7MN9');
  assert.equal(cleanAppleSerial('sc394ld7mn9'), 'C394LD7MN9');
  assert.equal(cleanAppleSerial('C02Z9123MD6R'), 'C02Z9123MD6R'); // 12-char unchanged
  assert.equal(cleanAppleSerial('C394LD7MN9'), 'C394LD7MN9'); // 10-char unchanged

  const runner = new ImeiCheckerRunner({});
  assert.equal(typeof runner.interruptibleSleep, 'function');
  await runner.interruptibleSleep(30);
  runner.stopRequested = true;
  await runner.interruptibleSleep(500);
});

test('ImeiCheckerRunner detects failed/empty results and re-queues failed rows on resume({ targetUrl, retryFailed })', async () => {
  const runner = new ImeiCheckerRunner({});
  assert.equal(
    runner.isFailedOrEmptyResult({
      model: 'Check Error',
      activationStatus: 'Check Error',
      errorReason: 'No device details returned',
    }),
    true
  );
  assert.equal(
    runner.isFailedOrEmptyResult({
      model: 'iPhone 15 Pro',
      activationStatus: 'Perfect (Non-Activated)',
      errorReason: '',
    }),
    false
  );

  runner.consecutiveErrors = 3;
  runner.targetUrl = 'https://imeicheck.com/imei-check';
  runner.queue = [
    { imei: '353915102509322', serialNumber: '', checkValue: '353915102509322' },
    { imei: '353915102509323', serialNumber: '', checkValue: '353915102509323' },
    { imei: '353915102509324', serialNumber: '', checkValue: '353915102509324' },
  ];
  runner.currentIndex = 2;
  runner.results = [
    {
      imei: '353915102509322',
      serialNumber: '',
      checkValue: '353915102509322',
      model: 'iPhone 15 Pro',
      activationStatus: 'Perfect (Non-Activated)',
      classification: 'Perfect_Non_Activated',
      errorReason: '',
    },
    {
      imei: '353915102509323',
      serialNumber: '',
      checkValue: '353915102509323',
      model: 'Check Error',
      activationStatus: 'Check Error',
      classification: 'Needs_Review',
      errorReason: 'No device details returned',
    },
  ];

  const pausePromise = runner.waitForRateLimitResolution();
  assert.equal(runner.status, 'PAUSED_RATE_LIMIT');
  assert.match(runner.rateLimitMessage, /IP Rate Limit Reached on imeicheck\.com/);

  runner.resume({
    targetUrl: 'https://ifreeicloud.co.uk/free-check',
    retryFailed: true,
  });
  await pausePromise;

  assert.equal(runner.status, 'RUNNING');
  assert.equal(runner.consecutiveErrors, 0);
  assert.equal(runner.rateLimitMessage, '');
  assert.equal(runner.targetUrl, 'https://ifreeicloud.co.uk/free-check');
  assert.equal(runner.results.length, 1);
  assert.equal(runner.results[0].imei, '353915102509322');
  assert.equal(runner.queue.length, 4);
  assert.equal(runner.queue[2].imei, '353915102509323');
  assert.equal(runner.queue[3].imei, '353915102509324');
});

test('ImeiCheckerRunner prioritizes #imeiFld visibility over Cloudflare text and resumes straight to typing', async () => {
  const runner = new ImeiCheckerRunner({});
  let imeiVisible = true;
  let visibleBody = 'cloudflare loading please wait Verify you are human';
  let typedText = '';
  let pressedEnter = false;

  const imeiLocator = {
    first() {
      return this;
    },
    async isVisible() {
      return imeiVisible;
    },
    async click() {},
    async focus() {},
    async fill() {
      typedText = '';
    },
    async type(ch) {
      typedText += ch;
    },
    async inputValue() {
      return typedText;
    },
    async dispatchEvent() {},
    async press(key) {
      if (key === 'Enter') pressedEnter = true;
    },
  };

  runner.page = {
    locator(sel) {
      if (sel === '#imeiFld') return imeiLocator;
      return {
        first() {
          return {
            async isVisible() {
              return false;
            },
          };
        },
      };
    },
    async evaluate() {
      return visibleBody;
    },
    url() {
      return 'https://imeicheck.com/imei-check';
    },
    async waitForTimeout() {},
    keyboard: { async press() {} },
  };

  // #imeiFld visible -> NEVER triggers CAPTCHA even if page mentions cloudflare/loading/verify
  assert.deepEqual(await runner.inspectForCaptcha(), { detected: false, reason: '' });

  // #imeiFld hidden + background script keywords only -> still does NOT trigger CAPTCHA
  imeiVisible = false;
  visibleBody = 'cloudflare loading please wait';
  assert.deepEqual(await runner.inspectForCaptcha(), { detected: false, reason: '' });

  // #imeiFld hidden + visible text explicitly says "Checking your browser" -> triggers CAPTCHA
  visibleBody = 'Checking your browser before accessing imeicheck.com';
  const blocked = await runner.inspectForCaptcha();
  assert.equal(blocked.detected, true);

  // When Resume is clicked and #imeiFld is visible, proceeds straight to typing without waiting
  imeiVisible = true;
  visibleBody = 'cloudflare loading Home | FREE IMEI CHECK';
  runner.waitForResultOrCaptcha = async () => ({
    needsCaptcha: false,
    text: 'Model: iPhone 15 Pro\nActivated: No\nUnlocked: ON',
  });

  const outcome = await runner.submitAndReadOnSameSite(
    {
      imei: '353915102509322',
      serialNumber: '',
      checkValue: '353915102509322',
      checkType: 'IMEI',
    },
    { resumedFromCaptcha: true }
  );

  assert.equal(outcome.needsCaptcha, false);
  assert.equal(typedText, '353915102509322');
  assert.equal(pressedEnter, true);
  assert.equal(outcome.result.model, 'iPhone 15 Pro');
});

test('ImeiCheckerRunner submits via fallback chain and auto-pauses + brings Chrome to front if stuck on static form', async () => {
  const runner = new ImeiCheckerRunner({});
  let currentInputValue = '';
  let enterPressed = false;
  let formSubmitted = false;
  let broughtToFront = false;
  let hasResultContainer = false;

  const imeiLocator = {
    first() {
      return this;
    },
    async isVisible() {
      return true;
    },
    async click() {},
    async focus() {},
    async fill(v) {
      currentInputValue = v || '';
    },
    async type(ch) {
      currentInputValue += ch;
    },
    async inputValue() {
      return currentInputValue;
    },
    async dispatchEvent() {},
    async press(key) {
      if (key === 'Enter') enterPressed = true;
    },
  };

  const resultLocator = {
    first() {
      return this;
    },
    async isVisible() {
      return hasResultContainer;
    },
    async innerText() {
      return 'Model: iPhone 16 Pro\nActivated: No\nUnlocked: ON';
    },
  };

  runner.page = {
    locator(sel) {
      if (sel === '#imeiFld') return imeiLocator;
      if (sel === '#result') return resultLocator;
      return {
        first() {
          return {
            async isVisible() {
              return false;
            },
          };
        },
      };
    },
    async evaluate(fn) {
      const src = String(fn);
      if (src.includes('form.submit()')) {
        formSubmitted = true;
        return undefined;
      }
      if (src.includes('document.body?.innerText')) {
        return 'Home FREE IMEI CHECK Pricing Contact EN CLIENT AREA';
      }
      if (src.includes('navNoiseRe')) {
        return '';
      }
      return false;
    },
    async waitForFunction() {
      if (!hasResultContainer) {
        throw new Error('Timed out waiting for result container');
      }
    },
    url() {
      return 'https://imeicheck.com/imei-check';
    },
    async waitForTimeout() {},
    async bringToFront() {
      broughtToFront = true;
    },
    keyboard: { async press() {} },
  };

  // Case 1: Stuck on static form -> verifies input value, tries Enter + form.submit(), never scrapes navbar, brings Chrome to front & pauses
  const stalled = await runner.submitAndReadOnSameSite({
    imei: '351840760315816',
    serialNumber: '',
    checkValue: '351840760315816',
    checkType: 'IMEI',
  });

  assert.equal(currentInputValue, '351840760315816');
  assert.equal(enterPressed, true);
  assert.equal(formSubmitted, true);
  assert.equal(broughtToFront, true);
  assert.equal(stalled.needsCaptcha, true);

  // Case 2: Result container #result appears -> extracts ONLY #result (ignores navbar)
  hasResultContainer = true;
  const succeeded = await runner.submitAndReadOnSameSite({
    imei: '351840760315816',
    serialNumber: '',
    checkValue: '351840760315816',
    checkType: 'IMEI',
  });

  assert.equal(succeeded.needsCaptcha, false);
  assert.equal(succeeded.result.model, 'iPhone 16 Pro');
  assert.equal(succeeded.result.activationStatus, 'Perfect (Non-Activated)');
});

test('Chrome launcher cleans hung ChromeAutomationProfile processes, spawns with required flags, and polls port 9222 before connectOverCDP', async () => {
  const args = buildChromeLaunchArgs('https://imeicheck.com/imei-check');
  assert.deepEqual(args, [
    '--remote-debugging-port=9222',
    '--remote-allow-origins=*',
    '--user-data-dir=C:\\ChromeAutomationProfile',
    '--start-maximized',
    '--new-window',
    'https://imeicheck.com/imei-check',
  ]);

  const runner = new ImeiCheckerRunner({});
  runner.targetUrl = 'https://imeicheck.com/imei-check';

  let cleanupCalled = false;
  let spawnedArgs = null;
  let pollCalls = 0;
  let connectedWsUrl = '';

  await runner.connectOrLaunchRealChrome({
    chromeExePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    pollIntervalMs: 25,
    pollTimeoutMs: 2000,
    cleanupFn: () => {
      cleanupCalled = true;
    },
    spawnFn: (_exe, launchArgs) => {
      spawnedArgs = launchArgs;
      return { unref() {} };
    },
    getWsUrlFn: async () => {
      pollCalls += 1;
      if (pollCalls < 3) {
        throw new Error('ECONNREFUSED');
      }
      return 'ws://127.0.0.1:9222/devtools/browser/test-id';
    },
    connectCdpFn: async (wsUrl) => {
      connectedWsUrl = wsUrl;
      return { contexts: () => [] };
    },
  });

  assert.equal(cleanupCalled, true);
  assert.deepEqual(spawnedArgs, args);
  assert.equal(pollCalls, 3);
  assert.equal(connectedWsUrl, 'ws://127.0.0.1:9222/devtools/browser/test-id');
  assert.equal(runner.launchedFreshChrome, true);
});

test('connectOrLaunchRealChrome fails cleanly on Vercel serverless without CHROME_CDP_URL and connects via CHROME_CDP_URL when provided', async () => {
  const prevVercel = process.env.VERCEL;
  const prevCdp = process.env.CHROME_CDP_URL;
  try {
    process.env.VERCEL = '1';
    delete process.env.CHROME_CDP_URL;
    const runner = new ImeiCheckerRunner({});
    await assert.rejects(
      () => runner.connectOrLaunchRealChrome(),
      /cannot launch desktop Chrome inside Vercel serverless/i
    );

    process.env.CHROME_CDP_URL = 'wss://remote-cdp.example.com/devtools/browser/abc';
    let connectedRemote = '';
    await runner.connectOrLaunchRealChrome({
      connectCdpFn: async (url) => {
        connectedRemote = url;
        return { contexts: () => [] };
      },
    });
    assert.equal(connectedRemote, 'wss://remote-cdp.example.com/devtools/browser/abc');
  } finally {
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    if (prevCdp === undefined) delete process.env.CHROME_CDP_URL;
    else process.env.CHROME_CDP_URL = prevCdp;
  }
});
