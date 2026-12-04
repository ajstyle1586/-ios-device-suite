/**
 * Parses and classifies copied/pasted iOS check result text with strict verification rules.
 */
export function classifyPastedResult(rawText, deviceMeta = {}) {
  const rawLines = String(rawText ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const compactSummary = rawLines.join(' | ').slice(0, 600);
  const text = rawLines.join('\n');

  const model = extractModel(rawLines);
  const warrantyStatus = extractWarrantyStatus(rawLines);
  const unlockStatus = extractUnlockStatus(rawLines);
  const errorOrLimit = extractErrorOrLimitMessage(rawLines);

  const nonActivatedMatchers = [
    /activated\s*[:\t-]?\s*no\b/i,
    /\bnon[-\s]?activated\b/i,
    /\bnot\s+activated\b/i,
    /\bunactivated\b/i,
    /please\s+activate\s+your\s+(?:iphone|ipad|device)/i,
    /valid\s+purchase\s+date\s*[:\t-]?\s*no\b/i,
  ];

  const preActivatedMatchers = [
    /activated\s*[:\t-]?\s*yes\b/i,
    /valid\s+purchase\s+date(?!\s*[:\t-]?\s*no\b)/i,
    /apple\s+limited\s+warranty/i,
    /repairs\s+and\s+service\s+coverage/i,
    /out\s+of\s+warranty/i,
    /applecare/i,
    /warranty\s+expired/i,
    /coverage\s*[:\t-]?\s*active/i,
  ];

  const prelimDates = extractDeviceDates(rawLines, 'PRELIM');
  const hasAnyWarrantyOrActivationDate =
    prelimDates.purchaseDate !== '—' ||
    prelimDates.activationDate !== '—' ||
    prelimDates.warrantyExpiry !== '—';

  let classification = 'Needs_Review';
  let activationStatus = 'Needs Verification';
  let errorReason = '';

  if (errorOrLimit && !nonActivatedMatchers.some((re) => re.test(text))) {
    classification = 'Needs_Review';
    activationStatus = 'Needs Verification';
    errorReason = errorOrLimit;
  } else if (nonActivatedMatchers.some((re) => re.test(text))) {
    classification = 'Perfect_Non_Activated';
    activationStatus = 'Perfect (Non-Activated)';
  } else if (
    preActivatedMatchers.some((re) => re.test(text)) ||
    hasAnyWarrantyOrActivationDate
  ) {
    classification = 'Pre_Activated_Used';
    activationStatus = 'Pre-Activated / Used';
  } else if (model || unlockStatus !== '—') {
    classification = 'Model_Verified';
    activationStatus = extractAvailableStatusSummary(rawLines) || 'Model Verified';
    errorReason = '';
  } else {
    classification = 'Needs_Review';
    activationStatus = 'Check Error';
    errorReason = compactSummary
      ? 'No device details returned by website'
      : 'No result text captured';
  }

  const dates = extractDeviceDates(rawLines, classification);
  const purchaseActivationDate = formatCombinedPurchaseActivationDate(
    dates.purchaseDate,
    dates.activationDate
  );

  return {
    imei: deviceMeta.imei || '',
    serialNumber: deviceMeta.serialNumber || '',
    checkValue: deviceMeta.checkValue || deviceMeta.imei || deviceMeta.serialNumber || '',
    checkType: deviceMeta.checkType || (deviceMeta.imei ? 'IMEI' : 'SERIAL'),
    model: model || (classification === 'Needs_Review' ? 'Check Error' : 'Unknown Model'),
    activationStatus,
    warrantyStatus:
      warrantyStatus ||
      (classification === 'Perfect_Non_Activated'
        ? 'Unactivated (No Coverage Yet)'
        : classification === 'Pre_Activated_Used'
          ? 'Activated / Coverage Checked'
          : '—'),
    unlockStatus,
    purchaseDate: dates.purchaseDate,
    activationDate: dates.activationDate,
    purchaseActivationDate,
    warrantyExpiry: dates.warrantyExpiry,
    errorReason,
    classification,
    rawSummary: compactSummary || 'No response text captured.',
    checkedAt: new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }),
  };
}

function formatCombinedPurchaseActivationDate(purchaseDate, activationDate) {
  const p = purchaseDate && purchaseDate !== '—' ? purchaseDate : '';
  const a = activationDate && activationDate !== '—' ? activationDate : '';
  if (p === 'Not Activated' || a === 'Not Activated') return 'Not Activated';
  if (p && a && p !== a) return `${p} / ${a}`;
  return a || p || '—';
}

function extractUnlockStatus(lines) {
  for (const line of lines) {
    const unlockedMatch = line.match(/^Unlocked\s*[:\t-]?\s*(.+)$/i);
    if (unlockedMatch && unlockedMatch[1]) {
      return `Unlocked: ${unlockedMatch[1].trim()}`;
    }

    const simLockMatch = line.match(/^(?:Sim[-\s]?Lock|SIM\s*Lock\s*Status)\s*[:\t-]?\s*(.+)$/i);
    if (simLockMatch && simLockMatch[1]) {
      return `Sim-Lock: ${simLockMatch[1].trim()}`;
    }
  }
  return '—';
}

const MONTH_MAP = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function formatIsoDate(year, month, day) {
  if (year < 2005 || year > 2045 || month < 1 || month > 12 || day < 1 || day > 31) {
    return '';
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseDateToIso(raw) {
  const text = String(raw ?? '');

  let m = text.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (m) return formatIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));

  m = text.match(/\b(\d{1,2})[-/](\d{1,2})[-/](20\d{2})\b/);
  if (m) {
    const p1 = Number(m[1]);
    const p2 = Number(m[2]);
    const year = Number(m[3]);
    if (p2 > 12 && p1 <= 12) return formatIsoDate(year, p1, p2);
    return formatIsoDate(year, p2, p1);
  }

  m = text.match(/\b([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/i);
  if (m) {
    const month = MONTH_MAP[m[1].toLowerCase()];
    if (month) return formatIsoDate(Number(m[3]), month, Number(m[2]));
  }

  m = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9}),?\s+(20\d{2})\b/i);
  if (m) {
    const month = MONTH_MAP[m[2].toLowerCase()];
    if (month) return formatIsoDate(Number(m[3]), month, Number(m[1]));
  }

  return '';
}

function subtractOneYearIso(isoDate) {
  const m = String(isoDate ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  let year = Number(m[1]) - 1;
  const month = Number(m[2]);
  let day = Number(m[3]);
  if (month === 2 && day === 29) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    if (!isLeap) day = 28;
  }
  return formatIsoDate(year, month, day);
}

function extractDeviceDates(lines, classification) {
  if (classification === 'Perfect_Non_Activated') {
    return {
      purchaseDate: 'Not Activated',
      activationDate: 'Not Activated',
      warrantyExpiry: '—',
    };
  }

  let purchaseDate = '';
  let activationDate = '';
  let warrantyExpiry = '';

  const purchaseRe =
    /(?:estimated\s+purchase\s+date|valid\s+purchase\s+date|purchase\s+date|date\s+of\s+purchase)/i;
  const activationRe =
    /(?:activation\s+date|activated\s+date|activated\s+on|first\s+activation)/i;
  const expiryRe =
    /(?:warranty\s+expir(?:ation|y)|coverage\s+end\s+date|repairs\s+and\s+service\s+(?:coverage\s+)?expir(?:ation|y)\s*date|coverage\s+expir(?:ation|y)\s*date|estimated\s+expir(?:ation|y)\s*date|repairs\s+and\s+service\s+coverage)/i;

  for (const line of lines) {
    if (!purchaseDate && purchaseRe.test(line)) {
      const parsed = parseDateToIso(line);
      if (parsed) purchaseDate = parsed;
    }
    if (!activationDate && activationRe.test(line)) {
      const parsed = parseDateToIso(line);
      if (parsed) activationDate = parsed;
    }
    if (!warrantyExpiry && expiryRe.test(line)) {
      const parsed = parseDateToIso(line);
      if (parsed) warrantyExpiry = parsed;
    }
  }

  if (warrantyExpiry) {
    const est = subtractOneYearIso(warrantyExpiry);
    if (est) {
      if (!activationDate) activationDate = `${est} (Est.)`;
      if (!purchaseDate) purchaseDate = `${est} (Est.)`;
    }
  }

  return {
    purchaseDate: purchaseDate || '—',
    activationDate: activationDate || '—',
    warrantyExpiry: warrantyExpiry || '—',
  };
}

function extractModel(lines) {
  let brand = '';
  let model = '';

  for (const line of lines) {
    const brandMatch = line.match(/^Brand\s*[:\t-]?\s*(.+)$/i);
    if (brandMatch && brandMatch[1]) {
      brand = brandMatch[1].trim();
    }

    const labelMatch = line.match(
      /^(?:Model\s*Description|Model\s*Name|Device\s*Model|Model|Device|Product|Description)\s*[:\t-]?\s*(.+)$/i
    );
    if (labelMatch && labelMatch[1]) {
      const candidate = labelMatch[1].trim();
      if (
        candidate.length >= 2 &&
        candidate.length <= 90 &&
        !/free\s+imei\s+check/i.test(candidate)
      ) {
        model = candidate;
        break;
      }
    }
  }

  if (model) {
    if (brand && !model.toLowerCase().includes(brand.toLowerCase())) {
      return `${brand} ${model}`.trim();
    }
    return model;
  }

  for (const line of lines) {
    const appleMatch = line.match(
      /\b((?:iPhone|iPad|MacBook|Apple\s+Watch|AirPods|iPod)\s+(?:Pro|Max|Plus|Mini|Air|SE|Ultra|\d+)[0-9A-Za-z+\s.-]*?(?:\d+\s*GB|\d+\s*TB)?)\b/i
    );
    if (appleMatch && appleMatch[1]) {
      const candidate = appleMatch[1].replace(/\s+/g, ' ').trim();
      if (candidate.length >= 6 && candidate.length <= 85) {
        return candidate;
      }
    }
  }

  return brand || '';
}

function extractWarrantyStatus(lines) {
  for (const line of lines) {
    const m = line.match(
      /^(?:Apple\s+Limited\s+Warranty|Repairs\s+and\s+Service\s+Coverage|Warranty\s+Status|Warranty|Coverage\s+Status|Coverage|AppleCare(?:\+)?(?:\s+Eligible)?|Estimated\s+Purchase\s+Date|Valid\s+Purchase\s+Date)\s*[:\t-]?\s*(.+)$/i
    );
    if (m && m[1]) {
      const val = m[1].trim();
      if (val && val.length <= 70) return val;
    }
  }

  const joined = lines.join('\n');
  if (/warranty\s+expired/i.test(joined)) return 'Warranty Expired';
  if (/out\s+of\s+warranty/i.test(joined)) return 'Out of Warranty';
  if (/apple\s+limited\s+warranty/i.test(joined)) return 'Apple Limited Warranty';
  if (/applecare/i.test(joined)) return 'AppleCare';
  if (/repairs\s+and\s+service\s+coverage/i.test(joined)) return 'Repairs & Service Coverage';
  if (/valid\s+purchase\s+date\s*[:\t-]?\s*no/i.test(joined)) return 'Unactivated';
  if (/valid\s+purchase\s+date/i.test(joined)) return 'Valid Purchase Date';
  return '';
}

function extractAvailableStatusSummary(lines) {
  const tags = [];
  for (const line of lines) {
    const unlockedMatch = line.match(/^Unlocked\s*[:\t-]?\s*(.+)$/i);
    if (unlockedMatch && unlockedMatch[1]) {
      tags.push(`Unlocked: ${unlockedMatch[1].trim()}`);
      if (tags.length >= 2) break;
      continue;
    }

    const m = line.match(
      /^(?:SimLock|SIM\s*Lock|Blacklist\s*Status|Blacklist|Find\s*My\s*iPhone|iCloud\s*Status|iCloud|Carrier)\s*[:\t-]?\s*(.+)$/i
    );
    if (m && m[1]) {
      const val = m[1].trim();
      if (val && val.length <= 32) tags.push(val);
    }
    if (tags.length >= 2) break;
  }
  return tags.join(' · ');
}

function extractErrorOrLimitMessage(lines) {
  const specificPatterns = [
    /(?:daily\s+limit|limit\s+reached|limit\s+exceeded|too\s+many\s+requests|try\s+again\s+(?:later|tomorrow))/i,
    /(?:only\s+serial|invalid\s+(?:imei|serial|input)|not\s+found|no\s+records?\s+found)/i,
    /(?:service\s+unavailable|server\s+busy|maintenance|failed\s+to\s+check|unable\s+to\s+process)/i,
  ];

  for (const line of lines) {
    if (specificPatterns.some((re) => re.test(line))) {
      return line.slice(0, 140);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    if (/^error\s*[:!]/i.test(lines[i])) {
      const combined =
        lines[i].length < 12 && lines[i + 1] ? `${lines[i]} ${lines[i + 1]}` : lines[i];
      return combined.slice(0, 140);
    }
  }
  return '';
}
