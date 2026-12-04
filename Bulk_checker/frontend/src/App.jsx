import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileSpreadsheet,
  Globe,
  KeyRound,
  Pause,
  Play,
  Plus,
  RotateCcw,
  ScanBarcode,
  Search,
  Settings,
  ShieldAlert,
  SkipForward,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  UploadCloud,
  X,
  Zap,
} from 'lucide-react';
import { parseAndValidateExcelFile, parseSingleEntry } from './utils/imei.js';
import { downloadSampleExcel, downloadSortedExcel } from './utils/exportExcel.js';
import { classifyPastedResult } from './utils/classifier.js';

const DEFAULT_CHECK_SITE = 'https://imeicheck.com/imei-check';

const CHECK_SITE_PRESETS = [
  { label: 'https://imeicheck.com/imei-check (Default)', url: 'https://imeicheck.com/imei-check' },
  { label: 'https://ifreeicloud.co.uk/free-check', url: 'https://ifreeicloud.co.uk/free-check' },
];

const SETTINGS_STORAGE_KEY = 'ios_device_inspector_settings_v6';

function loadSavedSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function formatFileSize(bytes = 0) {
  if (!bytes) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function App() {
  const saved = useMemo(() => loadSavedSettings(), []);

  // Mode: 'chrome-auto' | 'smart-paste' | 'bulk-api'
  const [engineMode, setEngineMode] = useState('chrome-auto');
  const [backendOnline, setBackendOnline] = useState(false);
  const [cloudServerless, setCloudServerless] = useState(false);
  const [localBridgeOnline, setLocalBridgeOnline] = useState(false);
  const [bridgeCheckTick, setBridgeCheckTick] = useState(0);
  const [localBridgeUrl, setLocalBridgeUrl] = useState(
    saved?.localBridgeUrl || 'http://localhost:5000'
  );

  // Settings Modal state
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [checkSiteUrl, setCheckSiteUrl] = useState(
    saved?.checkSiteUrl || DEFAULT_CHECK_SITE
  );
  const [customSiteMode, setCustomSiteMode] = useState(() =>
    Boolean(
      saved?.checkSiteUrl &&
        !CHECK_SITE_PRESETS.some((p) => p.url === saved.checkSiteUrl)
    )
  );
  const [minDelaySec, setMinDelaySec] = useState(saved?.minDelaySec ?? 10);
  const [maxDelaySec, setMaxDelaySec] = useState(saved?.maxDelaySec ?? 16);

  // Bulk API Settings (Mode 3)
  const [apiUrl, setApiUrl] = useState(saved?.apiUrl || '');
  const [apiKey, setApiKey] = useState(saved?.apiKey || '');
  const [apiMethod, setApiMethod] = useState(saved?.apiMethod || 'GET');
  const [apiDelayMs, setApiDelayMs] = useState(saved?.apiDelayMs ?? 1200);
  const [useBackendProxy, setUseBackendProxy] = useState(
    saved?.useBackendProxy ?? true
  );
  const [showApiKey, setShowApiKey] = useState(false);

  // Device queue & results
  const [queuedDevices, setQueuedDevices] = useState([]);
  const [invalidItems, setInvalidItems] = useState([]);
  const [skippedKeys, setSkippedKeys] = useState([]);
  const [localResults, setLocalResults] = useState([]);
  const [uploadMeta, setUploadMeta] = useState(null);

  // Quick Scan / Single Entry
  const [scanInput, setScanInput] = useState('');
  const [scanFeedback, setScanFeedback] = useState(null);
  const scannerRef = useRef(null);

  // Smart-Paste Workspace state
  const [pasteBuffer, setPasteBuffer] = useState('');
  const [clipboardNotice, setClipboardNotice] = useState(null);
  const [lastClassified, setLastClassified] = useState(null);
  const pasteAreaRef = useRef(null);

  // Playwright SSE Server State
  const [serverState, setServerState] = useState({
    status: 'IDLE',
    total: 0,
    processed: 0,
    currentImei: null,
    currentDevice: null,
    captchaMessage: '',
    results: [],
    logs: [],
  });

  // Bulk API runner state
  const [apiStatus, setApiStatus] = useState('IDLE');
  const [activeApiDeviceKey, setActiveApiDeviceKey] = useState(null);
  const apiStopRef = useRef(false);
  const apiPauseRef = useRef(false);

  // Table & Console state
  const [activeTab, setActiveTab] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [localLogs, setLocalLogs] = useState([]);
  const [uiError, setUiError] = useState('');
  const [errorBoxDismissed, setErrorBoxDismissed] = useState(false);
  const prevErrorCountRef = useRef(0);

  const logEndRef = useRef(null);

  const appendLocalLog = (level, message) => {
    setLocalLogs((prev) => [
      ...prev.slice(-149),
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }),
        level,
        message,
      },
    ]);
  };

  useEffect(() => {
    try {
      localStorage.setItem(
        SETTINGS_STORAGE_KEY,
        JSON.stringify({
          checkSiteUrl,
          minDelaySec,
          maxDelaySec,
          apiUrl,
          apiKey,
          apiMethod,
          apiDelayMs,
          useBackendProxy,
          localBridgeUrl,
        })
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [
    checkSiteUrl,
    minDelaySec,
    maxDelaySec,
    apiUrl,
    apiKey,
    apiMethod,
    apiDelayMs,
    useBackendProxy,
    localBridgeUrl,
  ]);

  const isLocalHostOrigin =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1'].includes(window.location.hostname);

  const normalizedBridgeBase = useMemo(
    () => String(localBridgeUrl || 'http://localhost:5000').trim().replace(/\/+$/, ''),
    [localBridgeUrl]
  );

  const chromeApiBase =
    !isLocalHostOrigin && localBridgeOnline ? normalizedBridgeBase : '';

  const chromeApiUrl = (apiPath) => `${chromeApiBase}${apiPath}`;

  const chromeRunnerReady = localBridgeOnline || (backendOnline && !cloudServerless);

  // Detect cloud serverless mode vs local Chrome runner & connect SSE cleanly
  useEffect(() => {
    let cancelled = false;
    let eventSource;
    let reconnectTimer;
    let bridgePollTimer;

    const connectSse = (baseUrl) => {
      eventSource?.close();
      eventSource = new EventSource(`${baseUrl}/api/events`);

      eventSource.addEventListener('open', () => {
        if (!cancelled) setBackendOnline(true);
      });

      eventSource.addEventListener('state', (evt) => {
        if (cancelled) return;
        setBackendOnline(true);
        try {
          setServerState(JSON.parse(evt.data));
        } catch {
          // Ignore malformed SSE payload
        }
      });

      eventSource.onerror = () => {
        eventSource.close();
        if (cancelled) return;
        if (baseUrl) {
          setLocalBridgeOnline(false);
        } else {
          setBackendOnline(false);
        }
        reconnectTimer = setTimeout(() => {
          if (!cancelled) connectSse(baseUrl);
        }, 3000);
      };
    };

    const probeTargets = async () => {
      let originChromeSupported = false;
      try {
        const res = await fetch('/api/health');
        if (res.ok) {
          const data = await res.json();
          if (!cancelled) {
            setBackendOnline(true);
            const isServerlessOnly = data.chromeSupported === false;
            setCloudServerless(isServerlessOnly);
            originChromeSupported = !isServerlessOnly;
          }
        }
      } catch {
        if (!cancelled) setBackendOnline(false);
      }

      if (!isLocalHostOrigin && normalizedBridgeBase) {
        try {
          const bridgeRes = await fetch(`${normalizedBridgeBase}/api/health`);
          if (bridgeRes.ok) {
            const bridgeData = await bridgeRes.json();
            if (!cancelled && bridgeData.chromeSupported !== false) {
              setLocalBridgeOnline(true);
              connectSse(normalizedBridgeBase);
              return;
            }
          }
        } catch {
          if (!cancelled) setLocalBridgeOnline(false);
        }
      }

      if (originChromeSupported && !cancelled) {
        connectSse('');
      } else if (!cancelled && !isLocalHostOrigin) {
        bridgePollTimer = setTimeout(probeTargets, 5000);
      } else if (!cancelled) {
        reconnectTimer = setTimeout(probeTargets, 2500);
      }
    };

    probeTargets();
    return () => {
      cancelled = true;
      clearTimeout(reconnectTimer);
      clearTimeout(bridgePollTimer);
      eventSource?.close();
    };
  }, [isLocalHostOrigin, normalizedBridgeBase, bridgeCheckTick]);

  const isChromeActive = [
    'RUNNING',
    'PAUSED_CAPTCHA',
    'PAUSED_MANUAL',
    'PAUSED_RATE_LIMIT',
  ].includes(serverState.status);

  // Merge Playwright server results and local Smart-Paste / Bulk API results
  const results = useMemo(() => {
    const byKey = new Map();
    for (const r of localResults) {
      byKey.set(r.checkValue || r.imei || r.serialNumber, r);
    }
    for (const r of serverState.results || []) {
      byKey.set(r.checkValue || r.imei || r.serialNumber, r);
    }
    return Array.from(byKey.values());
  }, [localResults, serverState.results]);

  const combinedLogs = useMemo(() => {
    if (engineMode === 'chrome-auto' && serverState.logs.length > 0) {
      return serverState.logs;
    }
    return [...serverState.logs, ...localLogs].slice(-150);
  }, [engineMode, serverState.logs, localLogs]);

  useEffect(() => {
    if (
      serverState.status === 'PAUSED_CAPTCHA' ||
      serverState.status === 'PAUSED_RATE_LIMIT' ||
      serverState.status === 'ERROR'
    ) {
      setConsoleOpen(true);
    }
    if (consoleOpen) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [combinedLogs, serverState.status, consoleOpen]);

  const checkedKeySet = useMemo(
    () => new Set(results.map((r) => r.checkValue)),
    [results]
  );

  const skippedKeySet = useMemo(() => new Set(skippedKeys), [skippedKeys]);

  const pendingQueue = useMemo(
    () =>
      queuedDevices.filter(
        (d) => !checkedKeySet.has(d.checkValue) && !skippedKeySet.has(d.checkValue)
      ),
    [queuedDevices, checkedKeySet, skippedKeySet]
  );

  const currentPending = pendingQueue[0] || null;

  const perfectRows = useMemo(
    () => results.filter((r) => r.classification === 'Perfect_Non_Activated'),
    [results]
  );

  const preActivatedRows = useMemo(
    () => results.filter((r) => r.classification === 'Pre_Activated_Used'),
    [results]
  );

  const reviewRows = useMemo(
    () => results.filter((r) => r.classification === 'Needs_Review'),
    [results]
  );

  const allDeviceRows = useMemo(() => {
    const resultMap = new Map(results.map((r) => [r.checkValue, r]));
    const rows = queuedDevices.map((dev) => {
      const done = resultMap.get(dev.checkValue);
      if (done) return done;
      const isSkipped = skippedKeySet.has(dev.checkValue);
      const isRunningNow =
        serverState.currentImei === dev.checkValue ||
        activeApiDeviceKey === dev.checkValue;
      return {
        imei: dev.imei,
        serialNumber: dev.serialNumber,
        checkValue: dev.checkValue,
        checkType: dev.checkType,
        model: isRunningNow ? 'Inspecting…' : '—',
        activationStatus: isRunningNow
          ? 'In Progress'
          : isSkipped
            ? 'Skipped'
            : 'Pending',
        warrantyStatus: '—',
        unlockStatus: '—',
        purchaseDate: '—',
        activationDate: '—',
        warrantyExpiry: '—',
        classification: isSkipped ? 'Skipped' : 'Pending',
        checkedAt: '—',
      };
    });

    for (const r of results) {
      if (!queuedDevices.some((d) => d.checkValue === r.checkValue)) {
        rows.push(r);
      }
    }
    return rows;
  }, [queuedDevices, results, skippedKeySet, serverState.currentImei, activeApiDeviceKey]);

  const invalidAndReviewRows = useMemo(() => {
    const localInvalid = invalidItems.map((item, i) => ({
      imei: item.raw,
      serialNumber: '',
      checkValue: item.raw,
      checkType: 'INVALID',
      model: 'Rejected Locally',
      activationStatus: item.reason,
      warrantyStatus: 'Filtered before queue',
      unlockStatus: '—',
      purchaseDate: '—',
      activationDate: '—',
      warrantyExpiry: '—',
      errorReason: item.reason,
      classification: 'Invalid_Local',
      checkedAt: `Row #${i + 1}`,
    }));
    return [...reviewRows, ...localInvalid];
  }, [reviewRows, invalidItems]);

  // Re-open the Error & Failed Checks box automatically if new failures arrive
  useEffect(() => {
    if (invalidAndReviewRows.length > prevErrorCountRef.current) {
      setErrorBoxDismissed(false);
    }
    prevErrorCountRef.current = invalidAndReviewRows.length;
  }, [invalidAndReviewRows.length]);

  const activeRows = useMemo(() => {
    const base =
      activeTab === 'perfect'
        ? perfectRows
        : activeTab === 'preActivated'
          ? preActivatedRows
          : activeTab === 'invalid'
            ? invalidAndReviewRows
            : allDeviceRows;

    const q = searchQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter((row) =>
      [
        row.imei,
        row.serialNumber,
        row.model,
        row.activationStatus,
        row.warrantyStatus,
        row.unlockStatus,
        row.purchaseDate,
        row.activationDate,
        row.warrantyExpiry,
        row.errorReason,
        row.classification,
      ]
        .filter(Boolean)
        .some((val) => String(val).toLowerCase().includes(q))
    );
  }, [
    activeTab,
    allDeviceRows,
    perfectRows,
    preActivatedRows,
    invalidAndReviewRows,
    searchQuery,
  ]);

  const copyToClipboardSafe = async (text) => {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  const handleCopyTableCell = async (text, key) => {
    const ok = await copyToClipboardSafe(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? '' : prev)), 1400);
    }
  };

  const handleFileChange = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setUiError('');
    try {
      const parsed = await parseAndValidateExcelFile(file);
      setQueuedDevices((prev) => {
        const existing = new Set(prev.map((d) => d.checkValue));
        const merged = [...prev];
        for (const dev of parsed.validDevices) {
          if (!existing.has(dev.checkValue)) {
            existing.add(dev.checkValue);
            merged.push(dev);
          }
        }
        return merged;
      });
      setInvalidItems(parsed.invalidItems);
      setUploadMeta({
        fileName: parsed.fileName,
        fileSize: parsed.fileSize,
        addedCount: parsed.validDevices.length,
        duplicatesRemoved: parsed.duplicatesRemoved,
      });
      appendLocalLog(
        'info',
        `Loaded ${parsed.validDevices.length} valid device(s) from ${parsed.fileName}.`
      );
    } catch (err) {
      setUiError(`Unable to parse spreadsheet: ${err.message}`);
    }
    event.target.value = '';
  };

  const handleQuickAdd = (e) => {
    e.preventDefault();
    setScanFeedback(null);
    const parsed = parseSingleEntry(scanInput);
    if (!parsed.valid) {
      setScanFeedback({ type: 'error', text: parsed.reason });
      return;
    }
    if (queuedDevices.some((d) => d.checkValue === parsed.device.checkValue)) {
      setScanFeedback({
        type: 'warn',
        text: `${parsed.device.checkValue} is already queued.`,
      });
      setScanInput('');
      return;
    }
    setQueuedDevices((prev) => [...prev, parsed.device]);
    setScanFeedback({
      type: 'success',
      text: `Queued ${parsed.device.checkType}: ${parsed.device.checkValue}`,
    });
    appendLocalLog('info', `Quick added ${parsed.device.checkType} ${parsed.device.checkValue}`);
    setScanInput('');
    scannerRef.current?.focus();
  };

  const removeQueuedDevice = (checkValue) => {
    setQueuedDevices((prev) => prev.filter((d) => d.checkValue !== checkValue));
    setLocalResults((prev) => prev.filter((r) => r.checkValue !== checkValue));
    setSkippedKeys((prev) => prev.filter((k) => k !== checkValue));
  };

  const clearAll = () => {
    if (isChromeActive) return;
    setQueuedDevices([]);
    setInvalidItems([]);
    setSkippedKeys([]);
    setLocalResults([]);
    setUploadMeta(null);
    setScanFeedback(null);
    setClipboardNotice(null);
    setLastClassified(null);
    setPasteBuffer('');
    setApiStatus('IDLE');
    if (chromeRunnerReady) {
      fetch(chromeApiUrl('/api/reset'), { method: 'POST' }).catch(() => {});
    }
  };

  // =========================================================================
  // PLAYWRIGHT CHROME AUTO-CHECK HANDLERS
  // =========================================================================
  const handleStartChromeAuto = async () => {
    setUiError('');
    const toProcess = pendingQueue.length > 0 ? pendingQueue : queuedDevices;
    if (toProcess.length === 0) {
      setUiError('Upload an Excel/CSV file or scan at least one valid IMEI / Serial Number.');
      return;
    }

    // Preserve completed rows in localResults when running only remaining pending rows
    if (pendingQueue.length > 0 && results.length > 0) {
      setLocalResults(results);
    } else if (pendingQueue.length === 0) {
      setLocalResults([]);
    }

    try {
      const res = await fetch(chromeApiUrl('/api/start'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          devices: toProcess,
          targetUrl: checkSiteUrl,
          minDelaySec: Number(minDelaySec) || 10,
          maxDelaySec: Number(maxDelaySec) || 16,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setUiError(data.error || 'Failed to launch Chrome automation.');
      }
    } catch (err) {
      setUiError(`Backend unreachable: ${err.message}`);
    }
  };

  const handlePauseChrome = async () => fetch(chromeApiUrl('/api/pause'), { method: 'POST' });
  const handleResumeChrome = async () =>
    fetch(chromeApiUrl('/api/resume'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: checkSiteUrl }),
    });
  const handleRetryFailedAndResume = async () =>
    fetch(chromeApiUrl('/api/resume'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: checkSiteUrl, retryFailed: true }),
    });
  const handleStopChrome = async () => fetch(chromeApiUrl('/api/stop'), { method: 'POST' });

  const retryableFailedRows = useMemo(
    () =>
      results.filter(
        (r) =>
          r.model === 'Check Error' ||
          r.activationStatus === 'Check Error' ||
          r.activationStatus === 'Needs Verification' ||
          String(r.errorReason || '').includes('No device details returned') ||
          r.classification === 'Needs_Review'
      ),
    [results]
  );

  const handleRetryFailed = async () => {
    setUiError('');
    if (retryableFailedRows.length === 0) return;

    const failedKeys = new Set(retryableFailedRows.map((r) => r.checkValue));
    // Preserve already-succeeded rows before /api/start resets backend serverState.results
    setLocalResults(results.filter((r) => !failedKeys.has(r.checkValue)));

    const retryDevices = retryableFailedRows.map((r) => ({
      id: `dev-${r.checkValue}`,
      imei: r.imei || '',
      serialNumber: r.serialNumber || '',
      checkValue: r.checkValue,
      checkType: r.imei ? 'IMEI' : 'SERIAL',
    }));

    try {
      const res = await fetch(chromeApiUrl('/api/start'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          devices: retryDevices,
          targetUrl: checkSiteUrl,
          minDelaySec: Number(minDelaySec) || 10,
          maxDelaySec: Number(maxDelaySec) || 16,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setUiError(data.error || 'Failed to retry failed devices.');
      }
    } catch (err) {
      setUiError(`Backend unreachable: ${err.message}`);
    }
  };

  // =========================================================================
  // SMART-PASTE HANDLERS
  // =========================================================================
  const handleCopyAndOpenSite = async () => {
    if (!currentPending) return;
    const copied = await copyToClipboardSafe(currentPending.checkValue);
    window.open(checkSiteUrl || DEFAULT_CHECK_SITE, '_blank', 'noopener,noreferrer');
    setClipboardNotice({
      type: copied ? 'success' : 'warn',
      text: copied
        ? `Copied ${currentPending.checkValue} & opened check site. Paste result below when ready.`
        : `Opened check site. Copy ${currentPending.checkValue} manually if clipboard was blocked.`,
    });
    pasteAreaRef.current?.focus();
  };

  const handleCopyCurrentOnly = async () => {
    if (!currentPending) return;
    const copied = await copyToClipboardSafe(currentPending.checkValue);
    setClipboardNotice({
      type: copied ? 'success' : 'warn',
      text: copied
        ? `Copied ${currentPending.checkValue} to clipboard.`
        : 'Clipboard access blocked — copy manually.',
    });
    pasteAreaRef.current?.focus();
  };

  const handleSkipCurrent = async () => {
    if (!currentPending) return;
    const skippedVal = currentPending.checkValue;
    const nextDevice = pendingQueue[1] || null;
    setSkippedKeys((prev) => [...prev, skippedVal]);

    if (nextDevice) {
      const copied = await copyToClipboardSafe(nextDevice.checkValue);
      setClipboardNotice({
        type: 'info',
        text: copied
          ? `Skipped ${skippedVal}. Auto-copied next: ${nextDevice.checkValue}`
          : `Skipped ${skippedVal}. Next: ${nextDevice.checkValue}`,
      });
    } else {
      setClipboardNotice({ type: 'info', text: `Skipped ${skippedVal}. Queue complete.` });
    }
  };

  const processPastedText = async (rawText) => {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed || !currentPending) return;

    const classified = classifyPastedResult(trimmed, currentPending);
    const nextDevice = pendingQueue[1] || null;

    setLocalResults((prev) => [...prev, classified]);
    setLastClassified(classified);
    setPasteBuffer('');

    appendLocalLog(
      classified.classification === 'Perfect_Non_Activated' ? 'success' : 'info',
      `[Smart-Paste] ${currentPending.checkValue} → ${classified.model} · ${classified.activationStatus}`
    );

    if (nextDevice) {
      const copiedNext = await copyToClipboardSafe(nextDevice.checkValue);
      setClipboardNotice({
        type: copiedNext ? 'success' : 'info',
        text: copiedNext
          ? `Saved! Auto-copied NEXT ${nextDevice.checkType}: ${nextDevice.checkValue}`
          : `Saved! Next device: ${nextDevice.checkValue}`,
      });
    } else {
      setClipboardNotice({
        type: 'success',
        text: 'All queued devices processed! Ready to Export Sorted Excel.',
      });
    }
  };

  const handleSmartPaste = (e) => {
    const pasted = e.clipboardData?.getData('text');
    if (!pasted || !currentPending) return;
    e.preventDefault();
    processPastedText(pasted);
  };

  // =========================================================================
  // BULK API HANDLERS
  // =========================================================================
  const runBulkApiQueue = async () => {
    setUiError('');
    if (!apiUrl.trim()) {
      setSettingsOpen(true);
      setUiError('Enter your Bulk API Endpoint URL in Settings first.');
      return;
    }
    if (pendingQueue.length === 0) {
      setUiError('No pending devices left to check.');
      return;
    }

    apiStopRef.current = false;
    apiPauseRef.current = false;
    setApiStatus('RUNNING');
    appendLocalLog('info', `[Bulk API] Starting check for ${pendingQueue.length} device(s)...`);

    const snapshot = [...pendingQueue];

    for (const dev of snapshot) {
      if (apiStopRef.current) break;
      while (apiPauseRef.current && !apiStopRef.current) {
        await new Promise((r) => setTimeout(r, 300));
      }
      if (apiStopRef.current) break;

      setActiveApiDeviceKey(dev.checkValue);

      try {
        let itemResult;
        if (useBackendProxy) {
          const res = await fetch('/api/proxy-check', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiUrl, apiKey, method: apiMethod, device: dev }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          itemResult = data;
        } else {
          const resolvedUrl = apiUrl
            .replace(/\{imei\}/gi, encodeURIComponent(dev.imei || dev.checkValue))
            .replace(/\{serial\}/gi, encodeURIComponent(dev.serialNumber || dev.checkValue))
            .replace(/\{value\}/gi, encodeURIComponent(dev.checkValue))
            .replace(/\{key\}/gi, encodeURIComponent(apiKey));

          const res = await fetch(resolvedUrl, {
            method: apiMethod,
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
          });
          const txt = await res.text();
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          itemResult = classifyPastedResult(txt, dev);
        }

        setLocalResults((prev) => [...prev, itemResult]);
        appendLocalLog(
          itemResult.classification === 'Perfect_Non_Activated' ? 'success' : 'info',
          `[Bulk API] ${dev.checkValue} → ${itemResult.model} · ${itemResult.activationStatus}`
        );
      } catch (err) {
        setLocalResults((prev) => [
          ...prev,
          {
            imei: dev.imei,
            serialNumber: dev.serialNumber,
            checkValue: dev.checkValue,
            checkType: dev.checkType,
            model: 'API Error',
            activationStatus: err.message,
            warrantyStatus: '—',
            classification: 'Needs_Review',
            rawSummary: err.message,
            checkedAt: new Date().toLocaleTimeString(),
          },
        ]);
        appendLocalLog('error', `[Bulk API] ${dev.checkValue} failed: ${err.message}`);
      }

      setActiveApiDeviceKey(null);
      await new Promise((r) => setTimeout(r, Math.max(200, Number(apiDelayMs) || 1000)));
    }

    setActiveApiDeviceKey(null);
    setApiStatus(apiStopRef.current ? 'STOPPED' : 'COMPLETED');
  };

  // KPI Metrics
  const totalCount = Math.max(queuedDevices.length, serverState.total);
  const completionPct = totalCount ? Math.round((results.length / totalCount) * 100) : 0;
  const perfectPct = results.length
    ? Math.round((perfectRows.length / results.length) * 100)
    : 0;
  const preActivatedPct = results.length
    ? Math.round((preActivatedRows.length / results.length) * 100)
    : 0;
  const pendingInvalidTotal = pendingQueue.length + invalidAndReviewRows.length;

  const statusPill = useMemo(() => {
    if (engineMode === 'chrome-auto') {
      if (serverState.status === 'PAUSED_CAPTCHA') {
        return {
          label: 'CAPTCHA Paused',
          dot: 'bg-amber-500 animate-ping',
          classes: 'border-[#FDE68A] bg-[#FFFBEB] text-[#92400E]',
        };
      }
      if (serverState.status === 'RUNNING') {
        return {
          label: 'Running',
          dot: 'bg-emerald-500 animate-pulse',
          classes: 'border-[#A7F3D0] bg-[#ECFDF5] text-[#065F46]',
        };
      }
      if (serverState.status === 'PAUSED_RATE_LIMIT') {
        return {
          label: 'Rate Limited',
          dot: 'bg-rose-500',
          classes: 'border-[#FECDD3] bg-[#FFF1F2] text-[#9F1239]',
        };
      }
      if (serverState.status === 'PAUSED_MANUAL') {
        return {
          label: 'Paused',
          dot: 'bg-amber-500',
          classes: 'border-[#FDE68A] bg-[#FFFBEB] text-[#92400E]',
        };
      }
      if (serverState.status === 'COMPLETED') {
        return {
          label: 'Completed',
          dot: 'bg-[#C5A059]',
          classes: 'border-[#E5E7EB] bg-white text-[#0F172A]',
        };
      }
      if (cloudServerless && !localBridgeOnline) {
        return {
          label: 'Cloud · API / Paste Ready',
          dot: 'bg-amber-500',
          classes: 'border-[#FDE68A] bg-[#FFFBEB] text-[#92400E]',
        };
      }
    }
    return {
      label: backendOnline ? 'Ready' : 'Offline',
      dot: backendOnline ? 'bg-emerald-500' : 'bg-rose-500',
      classes: backendOnline
        ? 'border-[#E5E7EB] bg-white text-[#0F172A]'
        : 'border-[#FECDD3] bg-[#FFF1F2] text-[#9F1239]',
    };
  }, [engineMode, serverState.status, backendOnline, cloudServerless, localBridgeOnline]);

  return (
    <div className="luxury-canvas min-h-screen text-[#0F172A]">
      {/* Top Glassmorphic Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-[#E5E7EB] bg-white/80 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-6 py-4">
          <div className="flex items-center gap-3.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#E5E7EB] bg-[#0F172A] shadow-sm">
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                aria-hidden="true"
              >
                <path
                  d="M12 2.75L4.75 5.75V11.5C4.75 16.35 7.84 20.65 12 21.75C16.16 20.65 19.25 16.35 19.25 11.5V5.75L12 2.75Z"
                  stroke="#FAF9F6"
                  strokeWidth="1.5"
                  strokeLinejoin="round"
                />
                <circle cx="12" cy="11.5" r="2.75" stroke="#C5A059" strokeWidth="1.6" />
              </svg>
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-base font-semibold tracking-[-0.02em] text-[#0F172A] sm:text-lg">
                  iOS Device Intelligence Suite
                </h1>
                <span className="hidden rounded-full border border-[#E5E7EB] bg-[#FAF9F6] px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[#64748B] sm:inline-block">
                  Persistent Chrome
                </span>
              </div>
              <p className="text-xs text-[#64748B]">
                Automated Apple IMEI &amp; Serial Verification Platform
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Engine Mode Switcher */}
            <div className="inline-flex rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] p-1">
              <button
                type="button"
                onClick={() => setEngineMode('chrome-auto')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  engineMode === 'chrome-auto'
                    ? 'bg-white text-[#0F172A] shadow-sm ring-1 ring-[#E5E7EB]'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                <Globe className="h-3.5 w-3.5 text-[#C5A059]" />
                Chrome Auto
              </button>
              <button
                type="button"
                onClick={() => setEngineMode('smart-paste')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  engineMode === 'smart-paste'
                    ? 'bg-white text-[#0F172A] shadow-sm ring-1 ring-[#E5E7EB]'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5 text-[#C5A059]" />
                Smart-Paste
              </button>
              <button
                type="button"
                onClick={() => setEngineMode('bulk-api')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  engineMode === 'bulk-api'
                    ? 'bg-white text-[#0F172A] shadow-sm ring-1 ring-[#E5E7EB]'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                <Zap className="h-3.5 w-3.5 text-[#C5A059]" />
                Bulk API
              </button>
            </div>

            <div
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium shadow-sm ${statusPill.classes}`}
            >
              <span className={`h-2 w-2 rounded-full ${statusPill.dot}`} />
              <span>{statusPill.label}</span>
            </div>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#0F172A] shadow-sm transition hover:border-[#C5A059] hover:bg-[#FAF9F6]"
            >
              <Settings className="h-3.5 w-3.5 text-[#64748B]" />
              Settings
            </button>

            <button
              type="button"
              onClick={() => downloadSortedExcel(results)}
              disabled={results.length === 0}
              className="inline-flex items-center gap-2 rounded-xl border border-[#0F172A] bg-[#0F172A] px-4 py-2 text-xs font-semibold text-white shadow-sm transition-all duration-200 hover:border-[#C5A059] hover:bg-[#1E293B] disabled:cursor-not-allowed disabled:border-[#E5E7EB] disabled:bg-slate-100 disabled:text-[#64748B] sm:text-sm"
            >
              <Download className="h-4 w-4 text-[#C5A059]" />
              Export Sorted Excel
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-6 py-8">
        {/* Prominent Rate-Limit Auto-Pause Banner */}
        {serverState.status === 'PAUSED_RATE_LIMIT' && (
          <div className="flex flex-col justify-between gap-4 rounded-2xl border border-[#FECDD3] bg-[#FFF1F2] p-6 shadow-[0_8px_30px_rgb(0,0,0,0.04)] lg:flex-row lg:items-center">
            <div className="flex items-start gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#FECDD3] bg-white text-[#9F1239]">
                <ShieldAlert className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[#9F1239] sm:text-base">
                  {serverState.rateLimitMessage ||
                    'IP Rate Limit Reached on imeicheck.com — Switch Wi-Fi / Mobile Hotspot (toggle Airplane Mode) or switch Check Site in Settings, then click Retry Failed & Resume.'}
                </h2>
                <p className="mt-1 text-xs text-[#9F1239]/80 sm:text-sm">
                  Auto-paused after {serverState.consecutiveErrors || 3} consecutive failed checks to protect your remaining queue. Active site:{' '}
                  <span className="tabular-mono font-semibold text-[#0F172A]">
                    {checkSiteUrl}
                  </span>
                </p>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-[#FECDD3] bg-white px-4 py-2.5 text-sm font-semibold text-[#9F1239] shadow-sm transition hover:border-[#9F1239]"
              >
                <Settings className="h-4 w-4" />
                Switch Check Site
              </button>
              <button
                type="button"
                onClick={handleRetryFailedAndResume}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-[#0F172A] bg-[#0F172A] px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:border-[#C5A059] hover:bg-[#1E293B]"
              >
                <RotateCcw className="h-4 w-4 text-[#C5A059]" />
                Retry Failed &amp; Resume
              </button>
            </div>
          </div>
        )}

        {/* Prominent CAPTCHA / Cloudflare Pause Banner */}
        {serverState.status === 'PAUSED_CAPTCHA' && (
          <div className="flex flex-col justify-between gap-4 rounded-2xl border border-[#FDE68A] bg-[#FFFBEB] p-6 shadow-[0_8px_30px_rgb(0,0,0,0.04)] sm:flex-row sm:items-center">
            <div className="flex items-start gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#FDE68A] bg-white text-[#92400E]">
                <ShieldAlert className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[#92400E] sm:text-base">
                  CAPTCHA Detected: Please solve it in the open Chrome window, then click Resume
                </h2>
                <p className="mt-1 text-xs text-[#92400E]/80 sm:text-sm">
                  Queue paused at{' '}
                  <span className="tabular-mono font-semibold text-[#0F172A]">
                    {serverState.currentImei || 'current device'}
                  </span>
                  . Clicking Resume checks the already-open Chrome tab without reloading.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleResumeChrome}
              className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl border border-[#0F172A] bg-[#0F172A] px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:border-[#C5A059] hover:bg-[#1E293B]"
            >
              <Play className="h-4 w-4 text-[#C5A059]" />
              Resume Queue
            </button>
          </div>
        )}

        {uiError && (
          <div className="flex items-center gap-3 rounded-2xl border border-[#FECDD3] bg-[#FFF1F2] px-5 py-3.5 text-sm text-[#9F1239] shadow-sm">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{uiError}</span>
          </div>
        )}

        {/* Executive KPI Metric Cards */}
        <section className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
          <ExecutiveKpiCard
            title="Total Devices"
            value={totalCount}
            metricBadge={`${completionPct}% Complete`}
            footer={`${queuedDevices.filter((d) => d.checkType === 'IMEI').length} IMEI · ${
              queuedDevices.filter((d) => d.checkType === 'SERIAL').length
            } Serial`}
            accentClass="bg-[#0F172A]"
            badgeClass="border-[#E5E7EB] bg-[#FAF9F6] text-[#0F172A]"
          />
          <ExecutiveKpiCard
            title="Perfect · Non-Activated"
            value={perfectRows.length}
            metricBadge={`${perfectPct}% Yield`}
            footer="Classified for Sheet 1"
            accentClass="bg-[#10B981]"
            badgeClass="border-[#A7F3D0] bg-[#ECFDF5] text-[#065F46]"
          />
          <ExecutiveKpiCard
            title="Pre-Activated · Used"
            value={preActivatedRows.length}
            metricBadge={`${preActivatedPct}% Used`}
            footer="Classified for Sheet 2"
            accentClass="bg-[#C5A059]"
            badgeClass="border-[#FDE68A] bg-[#FFFBEB] text-[#92400E]"
          />
          <ExecutiveKpiCard
            title="Pending / Invalid"
            value={pendingInvalidTotal}
            metricBadge={`${invalidItems.length} Filtered`}
            footer={`${pendingQueue.length} pending · ${reviewRows.length} review`}
            accentClass="bg-[#E11D48]"
            badgeClass="border-[#FECDD3] bg-[#FFF1F2] text-[#9F1239]"
          />
        </section>

        {/* Dedicated Dismissible Error & Failed Checks Box */}
        {invalidAndReviewRows.length > 0 && !errorBoxDismissed && (
          <section className="overflow-hidden rounded-2xl border border-[#FECDD3] bg-[#FFF1F2]/75 shadow-[0_8px_30px_rgb(0,0,0,0.03)]">
            <div className="flex items-center justify-between border-b border-[#FECDD3] bg-white/80 px-6 py-3.5">
              <div className="flex items-center gap-2.5">
                <AlertCircle className="h-4 w-4 text-[#9F1239]" />
                <h2 className="text-sm font-semibold text-[#9F1239]">
                  Error &amp; Failed Checks ({invalidAndReviewRows.length})
                </h2>
                <span className="rounded-full border border-[#FECDD3] bg-[#FFF1F2] px-2.5 py-0.5 text-[11px] font-medium text-[#9F1239]">
                  Invalid / Rate-Limited / Needs Verification
                </span>
              </div>
              <button
                type="button"
                onClick={() => setErrorBoxDismissed(true)}
                aria-label="Dismiss error box"
                className="rounded-lg p-1 text-[#9F1239]/70 transition hover:bg-[#FFF1F2] hover:text-[#9F1239]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="max-h-44 divide-y divide-[#FECDD3]/60 overflow-y-auto px-6 py-2">
              {invalidAndReviewRows.map((errRow, idx) => (
                <div
                  key={`err-${errRow.checkValue}-${idx}`}
                  className="flex flex-col justify-between gap-1 py-2.5 text-xs sm:flex-row sm:items-center"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="tabular-mono font-semibold text-[#0F172A]">
                      {errRow.imei || errRow.serialNumber || errRow.checkValue || 'Unknown'}
                    </span>
                    <span className="rounded-md border border-[#FECDD3] bg-white px-2 py-0.5 text-[10px] font-semibold uppercase text-[#9F1239]">
                      {errRow.activationStatus || 'Error'}
                    </span>
                  </div>
                  <span className="text-[#9F1239]">
                    {errRow.errorReason || errRow.rawSummary || 'Incomplete check result'}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Dual-Input Control Studio */}
        <section className="overflow-hidden rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_8px_30px_rgb(0,0,0,0.04)]">
          <div className="grid grid-cols-1 divide-y divide-[#E5E7EB] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
            {/* Left Side: Bulk Excel / CSV Dropzone */}
            <div className="flex flex-col justify-between p-6 lg:col-span-5">
              <div>
                <div className="mb-4 flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-semibold text-[#0F172A]">
                      Bulk Manifest Upload
                    </h2>
                    <p className="mt-0.5 text-xs text-[#64748B]">
                      Auto-detects IMEI, Serial Number, or paired columns
                    </p>
                  </div>
                  <span className="rounded-full border border-[#E5E7EB] bg-[#FAF9F6] px-2.5 py-1 text-[11px] font-medium text-[#0F172A]">
                    IMEI + Serial Supported
                  </span>
                </div>

                <label className="group flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-[#CBD5E1] bg-[#FAF9F6] px-5 py-6 text-center transition-all hover:border-[#C5A059] hover:bg-white">
                  <div className="mb-2.5 flex h-10 w-10 items-center justify-center rounded-full border border-[#E5E7EB] bg-white shadow-sm transition group-hover:border-[#C5A059]">
                    <UploadCloud className="h-5 w-5 text-[#0F172A]" />
                  </div>
                  <span className="text-sm font-medium text-[#0F172A]">
                    Click to upload <span className="underline decoration-[#C5A059]">.xlsx</span> or{' '}
                    <span className="underline decoration-[#C5A059]">.csv</span>
                  </span>
                  <span className="mt-1 text-xs text-[#64748B]">
                    Luhn checksum &amp; Apple Serial validation runs locally
                  </span>
                  <input
                    type="file"
                    accept=".xlsx,.xls,.csv"
                    onChange={handleFileChange}
                    className="hidden"
                    disabled={isChromeActive}
                  />
                </label>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 pt-1">
                {uploadMeta ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-[#FAF9F6] px-2.5 py-1 font-medium text-[#0F172A]">
                      <FileSpreadsheet className="h-3.5 w-3.5 text-[#C5A059]" />
                      <span className="max-w-[140px] truncate">{uploadMeta.fileName}</span>
                    </span>
                    <span className="tabular-mono rounded-lg border border-[#E5E7EB] bg-white px-2 py-1 text-[11px] text-[#64748B]">
                      {formatFileSize(uploadMeta.fileSize)}
                    </span>
                    <span className="rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] px-2 py-1 text-[11px] font-medium text-[#065F46]">
                      {uploadMeta.addedCount} valid
                    </span>
                  </div>
                ) : (
                  <span className="text-xs text-[#64748B]">No spreadsheet loaded yet</span>
                )}

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={downloadSampleExcel}
                    className="text-xs font-medium text-[#0F172A] underline decoration-[#C5A059] underline-offset-4 hover:text-[#C5A059]"
                  >
                    Sample .xlsx
                  </button>
                  {queuedDevices.length > 0 && !isChromeActive && (
                    <button
                      type="button"
                      onClick={clearAll}
                      className="text-xs font-medium text-[#9F1239] hover:underline"
                    >
                      Clear All
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Right Side: Quick Scan / Single Entry + Chrome Auto-Check Controls */}
            <div className="flex flex-col justify-between p-6 lg:col-span-7">
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-semibold text-[#0F172A]">
                      Quick Scan / Single Entry
                    </h2>
                    <p className="mt-0.5 text-xs text-[#64748B]">
                      Scan with a barcode reader or enter an IMEI / Apple Serial Number
                    </p>
                  </div>
                  <span className="tabular-mono rounded-full border border-[#E5E7EB] bg-[#FAF9F6] px-2.5 py-1 text-[11px] font-medium text-[#64748B]">
                    {minDelaySec}–{maxDelaySec}s pacing
                  </span>
                </div>

                <form onSubmit={handleQuickAdd} className="flex flex-col gap-2.5 sm:flex-row">
                  <div className="relative flex-1">
                    <ScanBarcode className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
                    <input
                      ref={scannerRef}
                      type="text"
                      value={scanInput}
                      onChange={(e) => setScanInput(e.target.value)}
                      disabled={isChromeActive}
                      placeholder="Enter 15-digit IMEI or 10–12 char Serial Number (Press Enter)..."
                      className="tabular-mono w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] py-2.5 pl-10 pr-4 text-sm text-[#0F172A] outline-none transition placeholder:font-sans placeholder:text-[#64748B] focus:border-[#0F172A] focus:bg-white disabled:opacity-60"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={isChromeActive || !scanInput.trim()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-4 py-2.5 text-sm font-medium text-[#0F172A] shadow-sm transition hover:border-[#C5A059] hover:bg-[#FAF9F6] disabled:opacity-40"
                  >
                    <Plus className="h-4 w-4" />
                    Add
                  </button>
                </form>

                {scanFeedback && (
                  <p
                    className={`text-xs font-medium ${
                      scanFeedback.type === 'success'
                        ? 'text-[#065F46]'
                        : scanFeedback.type === 'warn'
                          ? 'text-[#92400E]'
                          : 'text-[#9F1239]'
                    }`}
                  >
                    {scanFeedback.text}
                  </p>
                )}
              </div>

              {/* Execution Controls */}
              <div className="mt-5 space-y-3 border-t border-[#E5E7EB] pt-4">
                {engineMode === 'chrome-auto' && cloudServerless && !localBridgeOnline && (
                  <div className="mb-3 rounded-xl border border-[#FDE68A] bg-[#FFFBEB] p-4 text-xs text-[#92400E]">
                    <p className="font-semibold text-[#0F172A]">
                      Production Cloud Mode: Desktop Chrome cannot run inside Vercel servers
                    </p>
                    <p className="mt-1 leading-relaxed">
                      Start the local Chrome runner on your PC (<code className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px]">cd Bulk_checker/backend &amp;&amp; npm start</code>) to connect this live page to your Windows Chrome on <code className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px]">{normalizedBridgeBase}</code>, or use Smart-Paste / Bulk API right here in production.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setBridgeCheckTick((n) => n + 1)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#0F172A] bg-[#0F172A] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#1E293B]"
                      >
                        <RotateCcw className="h-3.5 w-3.5 text-[#C5A059]" />
                        Connect Local Chrome Bridge
                      </button>
                      <button
                        type="button"
                        onClick={() => setEngineMode('smart-paste')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-semibold text-[#0F172A] hover:border-[#C5A059]"
                      >
                        Switch to Smart-Paste
                      </button>
                      <button
                        type="button"
                        onClick={() => setEngineMode('bulk-api')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-semibold text-[#0F172A] hover:border-[#C5A059]"
                      >
                        Switch to Bulk API
                      </button>
                    </div>
                  </div>
                )}

                {engineMode === 'chrome-auto' && (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={handleStartChromeAuto}
                        disabled={!chromeRunnerReady || isChromeActive || queuedDevices.length === 0}
                        className="inline-flex items-center gap-2 rounded-xl border border-[#0F172A] bg-[#0F172A] px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition-all hover:border-[#C5A059] hover:bg-[#1E293B] disabled:cursor-not-allowed disabled:border-[#E5E7EB] disabled:bg-slate-100 disabled:text-[#64748B]"
                      >
                        <Play className="h-4 w-4 text-[#C5A059]" />
                        Start Auto-Check
                      </button>

                      {retryableFailedRows.length > 0 && !isChromeActive && (
                        <button
                          type="button"
                          onClick={handleRetryFailed}
                          disabled={!chromeRunnerReady}
                          className="inline-flex items-center gap-2 rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-4 py-2.5 text-sm font-semibold text-[#92400E] shadow-sm transition hover:bg-amber-100 disabled:opacity-40"
                        >
                          <RotateCcw className="h-4 w-4" />
                          Retry Failed ({retryableFailedRows.length})
                        </button>
                      )}

                      {serverState.status === 'RUNNING' && (
                        <button
                          type="button"
                          onClick={handlePauseChrome}
                          className="inline-flex items-center gap-2 rounded-xl border border-[#E5E7EB] bg-white px-4 py-2.5 text-sm font-medium text-[#0F172A] shadow-sm hover:border-[#C5A059]"
                        >
                          <Pause className="h-4 w-4" />
                          Pause
                        </button>
                      )}

                      {(serverState.status === 'PAUSED_MANUAL' ||
                        serverState.status === 'PAUSED_CAPTCHA') && (
                        <button
                          type="button"
                          onClick={handleResumeChrome}
                          className="inline-flex items-center gap-2 rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-4 py-2.5 text-sm font-semibold text-[#92400E] shadow-sm hover:bg-amber-100"
                        >
                          <Play className="h-4 w-4" />
                          Resume
                        </button>
                      )}

                      {serverState.status === 'PAUSED_RATE_LIMIT' && (
                        <button
                          type="button"
                          onClick={handleRetryFailedAndResume}
                          className="inline-flex items-center gap-2 rounded-xl border border-[#FECDD3] bg-[#FFF1F2] px-4 py-2.5 text-sm font-semibold text-[#9F1239] shadow-sm hover:bg-rose-100"
                        >
                          <RotateCcw className="h-4 w-4" />
                          Retry Failed &amp; Resume
                        </button>
                      )}

                      {isChromeActive && (
                        <button
                          type="button"
                          onClick={handleStopChrome}
                          className="inline-flex items-center gap-2 rounded-xl border border-[#FECDD3] bg-[#FFF1F2] px-4 py-2.5 text-sm font-medium text-[#9F1239] hover:bg-rose-100"
                        >
                          <Square className="h-3.5 w-3.5" />
                          Stop
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => setSettingsOpen(true)}
                      className="tabular-mono text-xs text-[#64748B] underline decoration-[#E5E7EB] underline-offset-4 hover:text-[#0F172A]"
                    >
                      {checkSiteUrl.replace(/^https?:\/\//, '')}
                    </button>
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-[#64748B]">
                    <span>
                      {serverState.currentImei
                        ? `Inspecting ${serverState.currentDevice?.checkType || 'Device'}: ${serverState.currentImei}`
                        : 'Overall Queue Progress'}
                    </span>
                    <span className="tabular-mono font-semibold text-[#0F172A]">
                      {results.length} / {totalCount} ({completionPct}%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-[#0F172A] to-[#C5A059] transition-all duration-500"
                      style={{ width: `${completionPct}%` }}
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* MODE 2: SMART-PASTE WORKSPACE (shown when Smart-Paste is selected) */}
        {engineMode === 'smart-paste' && (
          <section className="overflow-hidden rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_8px_30px_rgb(0,0,0,0.04)]">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E7EB] bg-[#FAF9F6]/70 px-6 py-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#E5E7EB] bg-white">
                  <Sparkles className="h-4 w-4 text-[#C5A059]" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-[#0F172A]">
                    Smart Paste Workspace
                  </h2>
                  <p className="text-xs text-[#64748B]">
                    Manual fallback · Uses your standard browser tab with zero automation flags
                  </p>
                </div>
              </div>
            </div>

            {currentPending ? (
              <div className="grid grid-cols-1 divide-y divide-[#E5E7EB] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
                <div className="flex flex-col justify-between space-y-4 p-6 lg:col-span-5">
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-semibold uppercase tracking-wider text-[#64748B]">
                        Current Pending Device
                      </span>
                      <span className="tabular-mono rounded-full border border-[#E5E7EB] bg-[#FAF9F6] px-2.5 py-0.5 text-[11px] font-medium text-[#0F172A]">
                        {pendingQueue.length} remaining
                      </span>
                    </div>

                    <div className="rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] p-5">
                      <span className="rounded-md border border-[#E5E7EB] bg-white px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                        Primary: {currentPending.checkType}
                      </span>
                      <div className="tabular-mono mt-2 break-all text-2xl font-semibold tracking-tight text-[#0F172A]">
                        {currentPending.checkValue}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    <button
                      type="button"
                      onClick={handleCopyAndOpenSite}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-[#0F172A] bg-[#0F172A] px-5 py-3 text-sm font-semibold text-white shadow-sm hover:border-[#C5A059]"
                    >
                      <ExternalLink className="h-4 w-4 text-[#C5A059]" />
                      Copy &amp; Open Check Site
                    </button>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleCopyCurrentOnly}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#0F172A] hover:border-[#C5A059]"
                      >
                        <Copy className="h-3.5 w-3.5 text-[#64748B]" />
                        Copy Only
                      </button>
                      <button
                        type="button"
                        onClick={handleSkipCurrent}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#64748B] hover:border-[#FECDD3] hover:text-[#9F1239]"
                      >
                        <SkipForward className="h-3.5 w-3.5" />
                        Skip
                      </button>
                    </div>

                    {clipboardNotice && (
                      <div className="flex items-center gap-2 rounded-xl border border-[#A7F3D0] bg-[#ECFDF5] px-3.5 py-2.5 text-xs font-medium text-[#065F46]">
                        <ClipboardCheck className="h-4 w-4 shrink-0" />
                        <span>{clipboardNotice.text}</span>
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex flex-col justify-between p-6 lg:col-span-7">
                  <div>
                    <label
                      htmlFor="smart-paste-textarea"
                      className="mb-2 block text-xs font-semibold uppercase tracking-wider text-[#64748B]"
                    >
                      Paste Result Here (Auto-Saves &amp; Copies Next IMEI Immediately)
                    </label>
                    <textarea
                      id="smart-paste-textarea"
                      ref={pasteAreaRef}
                      rows={5}
                      value={pasteBuffer}
                      onChange={(e) => setPasteBuffer(e.target.value)}
                      onPaste={handleSmartPaste}
                      placeholder="Paste copied Apple result text here (Ctrl+V) — classifies & copies next device automatically..."
                      className="tabular-mono w-full resize-none rounded-xl border border-[#CBD5E1] bg-[#FAF9F6] p-4 text-xs leading-relaxed text-[#0F172A] outline-none placeholder:font-sans placeholder:text-[#64748B] focus:border-[#0F172A] focus:bg-white"
                    />
                  </div>
                  <div className="mt-3 flex items-center justify-between">
                    {lastClassified ? (
                      <div className="flex items-center gap-2 text-xs text-[#64748B]">
                        <span>Last saved:</span>
                        <span className="font-semibold text-[#0F172A]">{lastClassified.model}</span>
                        <StatusPill
                          classification={lastClassified.classification}
                          label={lastClassified.activationStatus}
                        />
                      </div>
                    ) : (
                      <span className="text-xs text-[#64748B]">
                        Press Ctrl+V inside the box to parse &amp; advance.
                      </span>
                    )}
                    {pasteBuffer.trim() && (
                      <button
                        type="button"
                        onClick={() => processPastedText(pasteBuffer)}
                        className="rounded-xl bg-[#0F172A] px-3.5 py-2 text-xs font-semibold text-white"
                      >
                        Parse &amp; Save
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="px-6 py-8 text-center text-sm text-[#64748B]">
                Upload devices or scan an identifier above to use Smart-Paste.
              </div>
            )}
          </section>
        )}

        {/* MODE 3: BULK API PANEL (shown when Bulk API is selected) */}
        {engineMode === 'bulk-api' && (
          <section className="rounded-2xl border border-[#E5E7EB] bg-white p-6 shadow-[0_8px_30px_rgb(0,0,0,0.04)]">
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#E5E7EB] bg-[#FAF9F6]">
                  <Zap className="h-5 w-5 text-[#C5A059]" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-[#0F172A]">Bulk API Runner</h2>
                  <p className="mt-0.5 text-xs text-[#64748B]">
                    {apiUrl
                      ? `Endpoint: ${apiUrl} (${apiMethod})`
                      : 'Open Settings to configure your API Endpoint URL & Key.'}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-4 py-2.5 text-xs font-medium text-[#0F172A] hover:border-[#C5A059]"
                >
                  <KeyRound className="h-3.5 w-3.5 text-[#64748B]" />
                  Configure API
                </button>
                {apiStatus !== 'RUNNING' ? (
                  <button
                    type="button"
                    onClick={runBulkApiQueue}
                    disabled={pendingQueue.length === 0}
                    className="inline-flex items-center gap-2 rounded-xl border border-[#0F172A] bg-[#0F172A] px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:border-[#C5A059] disabled:opacity-40"
                  >
                    <Play className="h-4 w-4 text-[#C5A059]" />
                    Run Bulk API ({pendingQueue.length})
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        apiPauseRef.current = !apiPauseRef.current;
                        setApiStatus(apiPauseRef.current ? 'PAUSED' : 'RUNNING');
                      }}
                      className="rounded-xl border border-[#E5E7EB] bg-white px-4 py-2.5 text-sm font-medium text-[#0F172A]"
                    >
                      {apiPauseRef.current ? 'Resume' : 'Pause'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        apiStopRef.current = true;
                      }}
                      className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] px-4 py-2.5 text-sm font-medium text-[#9F1239]"
                    >
                      Stop
                    </button>
                  </>
                )}
              </div>
            </div>
          </section>
        )}

        {/* Luxury Data Table & Filter Tabs */}
        <section className="overflow-hidden rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_8px_30px_rgb(0,0,0,0.04)]">
          <div className="flex flex-col justify-between gap-4 border-b border-[#E5E7EB] px-6 py-4 md:flex-row md:items-center">
            <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] p-1">
              <SegmentedTab
                active={activeTab === 'all'}
                onClick={() => setActiveTab('all')}
                count={allDeviceRows.length}
              >
                All Devices
              </SegmentedTab>
              <SegmentedTab
                active={activeTab === 'perfect'}
                onClick={() => setActiveTab('perfect')}
                count={perfectRows.length}
              >
                Perfect (Non-Activated)
              </SegmentedTab>
              <SegmentedTab
                active={activeTab === 'preActivated'}
                onClick={() => setActiveTab('preActivated')}
                count={preActivatedRows.length}
              >
                Pre-Activated / Used
              </SegmentedTab>
              <SegmentedTab
                active={activeTab === 'invalid'}
                onClick={() => setActiveTab('invalid')}
                count={invalidAndReviewRows.length}
              >
                Invalid
              </SegmentedTab>
            </div>

            <div className="relative w-full md:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search IMEI, serial, model…"
                className="w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] py-2 pl-9 pr-3 text-xs text-[#0F172A] outline-none transition placeholder:text-[#64748B] focus:border-[#0F172A] focus:bg-white"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#E5E7EB] bg-[#FAF9F6]/70 text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
                  <th className="py-3.5 pl-6 pr-4">IMEI Number</th>
                  <th className="py-3.5 pr-4">Serial Number</th>
                  <th className="py-3.5 pr-4">Device Model</th>
                  <th className="py-3.5 pr-4">Activation &amp; Status</th>
                  <th className="py-3.5 pr-4">Warranty / Coverage</th>
                  <th className="py-3.5 pr-4">Unlock Status</th>
                  <th className="py-3.5 pr-4">Purchase / Activation Date</th>
                  <th className="py-3.5 pr-4">Warranty Expiry</th>
                  <th className="py-3.5 pr-4">Error Reason</th>
                  <th className="py-3.5 pr-4">Raw Response</th>
                  <th className="py-3.5 pr-6 text-right">Timestamp / Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB]/70">
                {activeRows.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="py-14 text-center">
                      <p className="text-sm font-medium text-[#0F172A]">
                        No matching devices in this view
                      </p>
                      <p className="mt-1 text-xs text-[#64748B]">
                        Upload an Excel/CSV sheet or scan a device above to populate the table.
                      </p>
                    </td>
                  </tr>
                ) : (
                  activeRows.map((row, idx) => {
                    const rowKey = `${row.checkValue || row.imei || row.serialNumber}-${idx}`;
                    return (
                      <tr key={rowKey} className="transition-colors hover:bg-slate-50/80">
                        <td className="py-4 pl-6 pr-4">
                          <CopyableCode
                            value={row.imei}
                            id={`imei-${rowKey}`}
                            copiedKey={copiedKey}
                            onCopy={handleCopyTableCell}
                          />
                        </td>
                        <td className="py-4 pr-4">
                          <CopyableCode
                            value={row.serialNumber}
                            id={`sn-${rowKey}`}
                            copiedKey={copiedKey}
                            onCopy={handleCopyTableCell}
                          />
                        </td>
                        <td className="py-4 pr-4 font-medium text-[#0F172A]">
                          {row.model || '—'}
                        </td>
                        <td className="py-4 pr-4">
                          <StatusPill
                            classification={row.classification}
                            label={row.activationStatus}
                          />
                        </td>
                        <td className="py-4 pr-4 text-xs text-[#64748B]">
                          {row.warrantyStatus || '—'}
                        </td>
                        <td className="py-4 pr-4">
                          <span className="tabular-mono text-xs font-medium text-[#0F172A]">
                            {row.unlockStatus || '—'}
                          </span>
                        </td>
                        <td className="py-4 pr-4">
                          <DatePairCell
                            purchaseDate={row.purchaseDate}
                            activationDate={row.activationDate}
                          />
                        </td>
                        <td className="py-4 pr-4">
                          <span className="tabular-mono text-xs text-[#0F172A]">
                            {row.warrantyExpiry || '—'}
                          </span>
                        </td>
                        <td className="py-4 pr-4">
                          {row.errorReason ? (
                            <span
                              title={row.errorReason}
                              className="inline-block max-w-[200px] truncate rounded-md border border-[#FECDD3] bg-[#FFF1F2] px-2 py-1 text-[11px] font-medium text-[#9F1239]"
                            >
                              {row.errorReason}
                            </span>
                          ) : (
                            <span className="text-xs text-[#64748B]">—</span>
                          )}
                        </td>
                        <td className="py-4 pr-4">
                          {row.rawSummary ? (
                            <div className="group relative inline-flex max-w-[220px] items-center gap-1.5">
                              <span
                                title={row.rawSummary}
                                className="tabular-mono truncate rounded-md border border-[#E5E7EB] bg-[#FAF9F6] px-2 py-1 text-[11px] text-[#64748B]"
                              >
                                {row.rawSummary}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleCopyTableCell(row.rawSummary, `raw-${rowKey}`)}
                                title="Copy raw response"
                                className="shrink-0 rounded-md p-1 text-[#64748B] transition hover:bg-slate-100 hover:text-[#0F172A]"
                              >
                                {copiedKey === `raw-${rowKey}` ? (
                                  <Check className="h-3.5 w-3.5 text-[#065F46]" />
                                ) : (
                                  <Copy className="h-3.5 w-3.5" />
                                )}
                              </button>
                            </div>
                          ) : (
                            <span className="text-xs text-[#64748B]">—</span>
                          )}
                        </td>
                        <td className="py-4 pr-6 text-right">
                          <div className="inline-flex items-center gap-2">
                            <span className="tabular-mono text-xs text-[#64748B]">
                              {row.checkedAt || '—'}
                            </span>
                            {(row.classification === 'Pending' ||
                              row.classification === 'Skipped') &&
                              !isChromeActive && (
                                <button
                                  type="button"
                                  onClick={() => removeQueuedDevice(row.checkValue)}
                                  title="Remove from queue"
                                  className="rounded-lg p-1 text-[#64748B] transition hover:bg-[#FFF1F2] hover:text-[#9F1239]"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Collapsible Live Automation Console */}
        <section className="overflow-hidden rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_8px_30px_rgb(0,0,0,0.04)]">
          <button
            type="button"
            onClick={() => setConsoleOpen((o) => !o)}
            className="flex w-full items-center justify-between px-6 py-4 text-left transition hover:bg-[#FAF9F6]"
          >
            <div className="flex items-center gap-3">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#E5E7EB] bg-[#FAF9F6]">
                <Terminal className="h-3.5 w-3.5 text-[#0F172A]" />
              </div>
              <div>
                <span className="text-sm font-semibold text-[#0F172A]">
                  Live Automation Console
                </span>
                <span className="ml-2.5 rounded-full border border-[#E5E7EB] bg-[#FAF9F6] px-2 py-0.5 text-[11px] font-medium text-[#64748B]">
                  {combinedLogs.length} events
                </span>
              </div>
            </div>
            {consoleOpen ? (
              <ChevronUp className="h-4 w-4 text-[#64748B]" />
            ) : (
              <ChevronDown className="h-4 w-4 text-[#64748B]" />
            )}
          </button>

          {consoleOpen && (
            <div className="border-t border-[#E5E7EB] bg-[#0F172A] px-6 py-4 text-xs text-slate-300">
              <div className="tabular-mono max-h-64 space-y-1.5 overflow-y-auto">
                {combinedLogs.length === 0 ? (
                  <p className="text-slate-400">
                    Automation console ready. Start Auto-Check to watch real-time Chrome steps.
                  </p>
                ) : (
                  combinedLogs.map((log) => (
                    <div key={log.id} className="leading-relaxed">
                      <span className="text-slate-500">[{log.timestamp}] </span>
                      <span
                        className={
                          log.level === 'error'
                            ? 'text-rose-300'
                            : log.level === 'warn'
                              ? 'text-[#FDE68A]'
                              : log.level === 'success'
                                ? 'text-[#A7F3D0]'
                                : 'text-slate-200'
                        }
                      >
                        {log.message}
                      </span>
                    </div>
                  ))
                )}
                <div ref={logEndRef} />
              </div>
            </div>
          )}
        </section>
      </main>

      {/* Settings Modal */}
      {settingsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F172A]/40 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-[#E5E7EB] bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E5E7EB] px-6 py-4">
              <div>
                <h3 className="text-base font-semibold text-[#0F172A]">
                  Platform &amp; Automation Settings
                </h3>
                <p className="text-xs text-[#64748B]">
                  Configure target lookup URL, Chrome pacing, and optional Bulk API
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="rounded-lg p-1.5 text-[#64748B] hover:bg-[#FAF9F6] hover:text-[#0F172A]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-5 p-6">
              <div className="space-y-2.5">
                <label className="block text-xs font-semibold uppercase tracking-wider text-[#64748B]">
                  Target IMEI / Serial Check Website
                </label>
                <select
                  value={
                    customSiteMode ||
                    !CHECK_SITE_PRESETS.some((p) => p.url === checkSiteUrl)
                      ? 'custom'
                      : checkSiteUrl
                  }
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === 'custom') {
                      setCustomSiteMode(true);
                      if (CHECK_SITE_PRESETS.some((p) => p.url === checkSiteUrl)) {
                        setCheckSiteUrl('');
                      }
                    } else {
                      setCustomSiteMode(false);
                      setCheckSiteUrl(val);
                    }
                  }}
                  className="w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-3.5 py-2.5 text-xs font-medium text-[#0F172A] outline-none focus:border-[#0F172A] focus:bg-white"
                >
                  {CHECK_SITE_PRESETS.map((p) => (
                    <option key={p.url} value={p.url}>
                      {p.label}
                    </option>
                  ))}
                  <option value="custom">Custom URL</option>
                </select>
                {(customSiteMode ||
                  !CHECK_SITE_PRESETS.some((p) => p.url === checkSiteUrl)) && (
                  <input
                    type="url"
                    placeholder="https://example.com/imei-check"
                    value={checkSiteUrl}
                    onChange={(e) => {
                      const next = e.target.value;
                      setCheckSiteMode(
                        !CHECK_SITE_PRESETS.some((p) => p.url === next)
                      );
                      setCheckSiteUrl(next);
                    }}
                    className="tabular-mono w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-3.5 py-2.5 text-xs text-[#0F172A] outline-none focus:border-[#0F172A] focus:bg-white"
                  />
                )}

                <div className="grid grid-cols-2 gap-3 pt-2">
                  <div>
                    <span className="mb-1 block text-xs text-[#64748B]">Min Delay (seconds)</span>
                    <input
                      type="number"
                      min={1}
                      max={120}
                      value={minDelaySec}
                      onChange={(e) => setMinDelaySec(e.target.value)}
                      className="tabular-mono w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-3 py-2 text-xs text-[#0F172A]"
                    />
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[#64748B]">Max Delay (seconds)</span>
                    <input
                      type="number"
                      min={1}
                      max={120}
                      value={maxDelaySec}
                      onChange={(e) => setMaxDelaySec(e.target.value)}
                      className="tabular-mono w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-3 py-2 text-xs text-[#0F172A]"
                    />
                  </div>
                </div>

                <div className="pt-2">
                  <span className="mb-1 block text-xs text-[#64748B]">
                    Local Chrome Bridge URL (for connecting hosted Vercel UI to your PC&apos;s Chrome)
                  </span>
                  <input
                    type="url"
                    value={localBridgeUrl}
                    onChange={(e) => setLocalBridgeUrl(e.target.value)}
                    placeholder="http://localhost:5000"
                    className="tabular-mono w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-3.5 py-2 text-xs text-[#0F172A] outline-none focus:border-[#0F172A] focus:bg-white"
                  />
                </div>
              </div>

              <div className="space-y-3 border-t border-[#E5E7EB] pt-5">
                <label className="block text-xs font-semibold uppercase tracking-wider text-[#64748B]">
                  Bulk API Configuration (Optional)
                </label>

                <div>
                  <span className="mb-1 block text-xs text-[#64748B]">
                    API Endpoint URL (supports <code>{'{imei}'}</code>,{' '}
                    <code>{'{serial}'}</code>, <code>{'{value}'}</code>, <code>{'{key}'}</code>)
                  </span>
                  <input
                    type="url"
                    value={apiUrl}
                    onChange={(e) => setApiUrl(e.target.value)}
                    placeholder="https://api.example.com/check?imei={imei}&key={key}"
                    className="tabular-mono w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-3.5 py-2.5 text-xs text-[#0F172A] outline-none focus:border-[#0F172A] focus:bg-white"
                  />
                </div>

                <div>
                  <span className="mb-1 block text-xs text-[#64748B]">API Key</span>
                  <div className="relative">
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder="Enter API key or Bearer token…"
                      className="tabular-mono w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] py-2.5 pl-3.5 pr-10 text-xs text-[#0F172A] outline-none focus:border-[#0F172A] focus:bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey((v) => !v)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#64748B] hover:text-[#0F172A]"
                    >
                      {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <span className="mb-1 block text-xs text-[#64748B]">HTTP Method</span>
                    <select
                      value={apiMethod}
                      onChange={(e) => setApiMethod(e.target.value)}
                      className="w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-3 py-2 text-xs font-medium text-[#0F172A]"
                    >
                      <option value="GET">GET</option>
                      <option value="POST">POST</option>
                    </select>
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[#64748B]">API Delay (ms)</span>
                    <input
                      type="number"
                      min={100}
                      step={100}
                      value={apiDelayMs}
                      onChange={(e) => setApiDelayMs(e.target.value)}
                      className="tabular-mono w-full rounded-xl border border-[#E5E7EB] bg-[#FAF9F6] px-3 py-2 text-xs text-[#0F172A]"
                    />
                  </div>
                </div>

                <label className="flex items-center gap-2 pt-1 text-xs text-[#64748B]">
                  <input
                    type="checkbox"
                    checked={useBackendProxy}
                    onChange={(e) => setUseBackendProxy(e.target.checked)}
                    className="h-4 w-4 rounded border-[#CBD5E1]"
                  />
                  Route Bulk API requests through local Express proxy (/api/proxy-check)
                </label>
              </div>
            </div>

            <div className="flex justify-end border-t border-[#E5E7EB] bg-[#FAF9F6] px-6 py-3.5">
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="rounded-xl border border-[#0F172A] bg-[#0F172A] px-5 py-2 text-xs font-semibold text-white hover:border-[#C5A059]"
              >
                Save &amp; Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ExecutiveKpiCard({ title, value, metricBadge, footer, accentClass, badgeClass }) {
  return (
    <div className="relative overflow-hidden rounded-2xl border border-[#E5E7EB] bg-white p-6 shadow-[0_8px_30px_rgb(0,0,0,0.04)] transition-transform duration-200 hover:-translate-y-0.5">
      <div className={`absolute inset-x-0 top-0 h-[2px] ${accentClass}`} />
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[#64748B]">{title}</span>
        <span
          className={`tabular-mono rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeClass}`}
        >
          {metricBadge}
        </span>
      </div>
      <div className="tabular-mono mt-3 text-3xl font-semibold tracking-tight text-[#0F172A]">
        {value}
      </div>
      <div className="mt-2 text-xs text-[#64748B]">{footer}</div>
    </div>
  );
}

function SegmentedTab({ active, onClick, count, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
        active
          ? 'bg-white text-[#0F172A] shadow-sm ring-1 ring-[#E5E7EB]'
          : 'text-[#64748B] hover:text-[#0F172A]'
      }`}
    >
      <span>{children}</span>
      <span
        className={`tabular-mono rounded-full px-1.5 py-0.5 text-[10px] ${
          active ? 'bg-[#0F172A] text-white' : 'bg-slate-200/70 text-[#64748B]'
        }`}
      >
        {count}
      </span>
    </button>
  );
}

function CopyableCode({ value, id, copiedKey, onCopy }) {
  if (!value) {
    return <span className="text-xs text-[#64748B]">—</span>;
  }
  const copied = copiedKey === id;
  return (
    <div className="inline-flex items-center gap-1.5">
      <span className="tabular-mono text-xs font-medium text-[#0F172A]">{value}</span>
      <button
        type="button"
        onClick={() => onCopy(value, id)}
        title="Copy to clipboard"
        className="rounded-md p-1 text-[#64748B] transition hover:bg-slate-100 hover:text-[#0F172A]"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-[#065F46]" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>
    </div>
  );
}

function DatePairCell({ purchaseDate, activationDate }) {
  const p = purchaseDate && purchaseDate !== '—' ? purchaseDate : '';
  const a = activationDate && activationDate !== '—' ? activationDate : '';

  if (!p && !a) {
    return <span className="tabular-mono text-xs text-[#64748B]">—</span>;
  }

  if (p === 'Not Activated' && a === 'Not Activated') {
    return <span className="tabular-mono text-xs font-medium text-[#065F46]">Not Activated</span>;
  }

  if (p && a && p !== a) {
    return (
      <div className="tabular-mono space-y-0.5 text-xs">
        <div className="text-[#64748B]">
          <span className="font-semibold text-[#0F172A]">P:</span> {p}
        </div>
        <div className="text-[#0F172A]">
          <span className="font-semibold text-[#64748B]">A:</span> {a}
        </div>
      </div>
    );
  }

  return <span className="tabular-mono text-xs text-[#0F172A]">{a || p}</span>;
}

function StatusPill({ classification, label }) {
  if (classification === 'Perfect_Non_Activated') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[#A7F3D0] bg-[#ECFDF5] px-3 py-1 text-xs font-medium text-[#065F46]">
        <CheckCircle2 className="h-3.5 w-3.5" />
        {label || 'Non-Activated'}
      </span>
    );
  }
  if (classification === 'Pre_Activated_Used') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-3 py-1 text-xs font-medium text-[#92400E]">
        <span className="h-1.5 w-1.5 rounded-full bg-[#C5A059]" />
        {label || 'Pre-Activated / Used'}
      </span>
    );
  }
  if (classification === 'Model_Verified') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-[#FAF9F6] px-3 py-1 text-xs font-medium text-[#0F172A]">
        <span className="h-1.5 w-1.5 rounded-full bg-[#0F172A]" />
        {label || 'Model Verified'}
      </span>
    );
  }
  if (classification === 'Invalid_Local' || classification === 'Needs_Review') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FECDD3] bg-[#FFF1F2] px-3 py-1 text-xs font-medium text-[#9F1239]">
        <AlertCircle className="h-3.5 w-3.5" />
        {label || 'Invalid / Review'}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E5E7EB] bg-[#FAF9F6] px-3 py-1 text-xs font-medium text-[#64748B]">
      <span className="h-1.5 w-1.5 rounded-full bg-[#64748B]" />
      {label || 'Pending'}
    </span>
  );
}
