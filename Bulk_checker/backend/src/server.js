import express from 'express';
import cors from 'cors';
import { classifyResultText, normalizeDeviceInput } from './classifier.js';
import { buildSortedWorkbookBuffer } from './excel.js';
import { ImeiCheckerRunner } from './scraper.js';

const PORT = process.env.PORT || 5000;
const app = express();

app.use((req, res, next) => {
  if (req.headers['access-control-request-private-network']) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  next();
});
app.use(cors());
app.use(express.json({ limit: '5mb' }));

function isVercelWithoutRemoteCdp() {
  return Boolean(process.env.VERCEL) && !process.env.CHROME_CDP_URL?.trim();
}

const sseClients = new Set();

function broadcast(eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

const runner = new ImeiCheckerRunner({
  onUpdate: (snapshot) => broadcast('state', snapshot),
  onLog: (entry) => broadcast('log', entry),
});

app.get('/api/health', (_req, res) => {
  const cloudLimited = isVercelWithoutRemoteCdp();
  res.json({
    ok: true,
    mode: cloudLimited ? 'vercel-serverless' : 'chrome-persistent',
    serverless: Boolean(process.env.VERCEL),
    chromeSupported: !cloudLimited,
    status: runner.status,
  });
});

app.get('/api/status', (_req, res) => {
  res.json(runner.getSnapshot());
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  sseClients.add(res);
  res.write(`event: state\ndata: ${JSON.stringify(runner.getSnapshot())}\n\n`);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

app.post('/api/start', async (req, res) => {
  try {
    if (isVercelWithoutRemoteCdp()) {
      return res.status(400).json({
        error:
          'Chrome Auto-Check requires your local Chrome Runner (http://localhost:5000) or CHROME_CDP_URL because Vercel serverless containers cannot open desktop Chrome. Start your local backend on your PC or switch to Smart-Paste / Bulk API.',
      });
    }

    const {
      devices,
      imeis,
      targetUrl,
      minDelaySec = 10,
      maxDelaySec = 16,
    } = req.body || {};

    const rawEntries = Array.isArray(devices) && devices.length > 0 ? devices : imeis;

    if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
      return res.status(400).json({ error: 'Provide a non-empty array of devices or IMEIs.' });
    }

    const seenKeys = new Set();
    const validDevices = [];
    const rejected = [];

    for (const entry of rawEntries) {
      const normalized = normalizeDeviceInput(entry);
      if (normalized.valid) {
        if (!seenKeys.has(normalized.checkValue)) {
          seenKeys.add(normalized.checkValue);
          validDevices.push(normalized);
        }
      } else {
        rejected.push({ raw: entry, reason: normalized.reason });
      }
    }

    if (validDevices.length === 0) {
      return res.status(400).json({
        error: 'No valid 15-digit Luhn IMEIs or 10-12 char Apple Serial Numbers found.',
        rejected,
      });
    }

    await runner.start({
      devices: validDevices,
      targetUrl,
      minDelaySec,
      maxDelaySec,
    });

    res.json({
      message: 'Chrome automation started',
      acceptedCount: validDevices.length,
      rejectedCount: rejected.length,
    });
  } catch (err) {
    res.status(409).json({ error: err.message });
  }
});

app.post('/api/pause', (_req, res) => {
  runner.pause();
  res.json({ status: runner.status });
});

app.post('/api/resume', (req, res) => {
  const { targetUrl, retryFailed } = req.body || {};
  runner.resume({ targetUrl, retryFailed: Boolean(retryFailed) });
  res.json({ status: runner.status });
});

app.post('/api/stop', async (_req, res) => {
  await runner.stop();
  res.json({ status: runner.status });
});

app.post('/api/reset', (_req, res) => {
  if (
    runner.status === 'RUNNING' ||
    runner.status === 'PAUSED_CAPTCHA' ||
    runner.status === 'PAUSED_MANUAL' ||
    runner.status === 'PAUSED_RATE_LIMIT'
  ) {
    return res.status(409).json({ error: 'Cannot reset while automation is active.' });
  }
  runner.resetState();
  runner.emitUpdate();
  res.json({ status: runner.status });
});

app.post('/api/proxy-check', async (req, res) => {
  try {
    const { apiUrl, apiKey = '', method = 'GET', device } = req.body || {};
    if (!apiUrl || typeof apiUrl !== 'string') {
      return res.status(400).json({ error: 'API URL is required.' });
    }

    const normalized = normalizeDeviceInput(device);
    if (!normalized.valid) {
      return res.status(400).json({ error: normalized.reason || 'Invalid device identifier.' });
    }

    const resolvedUrl = apiUrl
      .replace(/\{imei\}/gi, encodeURIComponent(normalized.imei || normalized.checkValue))
      .replace(/\{serial\}/gi, encodeURIComponent(normalized.serialNumber || normalized.checkValue))
      .replace(/\{value\}/gi, encodeURIComponent(normalized.checkValue))
      .replace(/\{key\}/gi, encodeURIComponent(apiKey));

    const fetchOptions = {
      method: method.toUpperCase() === 'POST' ? 'POST' : 'GET',
      headers: {
        Accept: 'application/json, text/plain, */*',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}`, 'X-API-Key': apiKey } : {}),
      },
    };

    if (fetchOptions.method === 'POST') {
      fetchOptions.headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify({
        imei: normalized.imei,
        serialNumber: normalized.serialNumber,
        value: normalized.checkValue,
        apiKey,
      });
    }

    const upstream = await fetch(resolvedUrl, fetchOptions);
    const rawText = await upstream.text();

    if (!upstream.ok) {
      return res.status(upstream.status).json({
        error: `Upstream API returned HTTP ${upstream.status}`,
        rawText: rawText.slice(0, 400),
      });
    }

    let parsedText = rawText;
    try {
      const json = JSON.parse(rawText);
      parsedText = flattenApiJsonToText(json);
    } catch {
      // Plain text / HTML
    }

    const classified = classifyResultText(parsedText, normalized);
    res.json({
      ...classified,
      checkedAt: new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    });
  } catch (err) {
    res.status(502).json({ error: `API proxy error: ${err.message}` });
  }
});

app.get('/api/export', (_req, res) => {
  sendWorkbook(res, runner.results);
});

app.post('/api/export', (req, res) => {
  const results = Array.isArray(req.body?.results) ? req.body.results : runner.results;
  sendWorkbook(res, results);
});

function sendWorkbook(res, results) {
  const buffer = buildSortedWorkbookBuffer(results);
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="Sorted_iOS_Devices_${stamp}.xlsx"`
  );
  res.send(buffer);
}

function flattenApiJsonToText(obj) {
  if (!obj || typeof obj !== 'object') return String(obj ?? '');
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') {
      parts.push(flattenApiJsonToText(v));
    } else if (v !== undefined && v !== null && String(v).trim() !== '') {
      parts.push(`${k}: ${v}`);
    }
  }
  return parts.join('\n');
}

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`iOS Device Intelligence Backend ready on http://localhost:${PORT}`);
  });
}

export default app;
