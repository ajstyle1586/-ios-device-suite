import * as XLSX from 'xlsx';

/**
 * Validates a 15-digit IMEI using the Luhn checksum algorithm.
 */
export function validateImeiLuhn(raw) {
  const cleaned = String(raw ?? '').replace(/\D/g, '');
  if (cleaned.length !== 15) {
    return { valid: false, cleaned, reason: 'Not 15 digits' };
  }

  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let digit = Number(cleaned[i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }

  if (sum % 10 !== 0) {
    return { valid: false, cleaned, reason: 'Failed Luhn checksum' };
  }

  return { valid: true, cleaned };
}

/**
 * Validates an Apple Serial Number (10-12 alphanumeric characters, auto-uppercased).
 * Requires both letters and digits so header words or numeric IDs are not misread.
 */
export function validateAppleSerial(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[\s-]+/g, '')
    .toUpperCase();

  if (!/^[A-Z0-9]{10,12}$/.test(cleaned)) {
    return { valid: false, cleaned, reason: 'Not 10-12 alphanumeric characters' };
  }

  if (!/[A-Z]/.test(cleaned) || !/\d/.test(cleaned)) {
    return { valid: false, cleaned, reason: 'Must include both letters and digits' };
  }

  return { valid: true, cleaned };
}

/**
 * Parses a single manual/scanner entry into a normalized device object.
 */
export function parseSingleEntry(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { valid: false, reason: 'Empty input' };

  const imeiCheck = validateImeiLuhn(text);
  if (imeiCheck.valid) {
    return {
      valid: true,
      device: {
        id: `dev-${imeiCheck.cleaned}`,
        imei: imeiCheck.cleaned,
        serialNumber: '',
        checkValue: imeiCheck.cleaned,
        checkType: 'IMEI',
      },
    };
  }

  const serialCheck = validateAppleSerial(text);
  if (serialCheck.valid) {
    return {
      valid: true,
      device: {
        id: `dev-${serialCheck.cleaned}`,
        imei: '',
        serialNumber: serialCheck.cleaned,
        checkValue: serialCheck.cleaned,
        checkType: 'SERIAL',
      },
    };
  }

  return {
    valid: false,
    reason: 'Must be a valid 15-digit Luhn IMEI or 10-12 char Apple Serial Number',
  };
}

const HEADER_KEYWORDS_RE =
  /^(?:sr\.?\s*no\.?|s\.?\s*no\.?|no\.?|id|#|imei(?:\s*(?:\d+|no|number))?|serial(?:\s*(?:no|number|#))?|sn|device(?:\s*model)?|model|brand|color|storage|capacity|note|notes|remark|remarks|status|activation(?:\s*status)?|warranty(?:\s*expiry)?|date)$/i;

function isHeaderOrMetadataRow(cells, rowIndex) {
  if (cells.length === 0) return true;

  // Never skip if any cell is already a valid 15-digit Luhn IMEI or 10-12 char Apple Serial
  const hasValidIdentifier = cells.some(
    (c) =>
      (!/[a-zA-Z]/.test(c) && validateImeiLuhn(c).valid) ||
      validateAppleSerial(c).valid
  );
  if (hasValidIdentifier) return false;

  const headerMatchCount = cells.filter((c) => HEADER_KEYWORDS_RE.test(c.trim())).length;
  if (rowIndex === 0 && headerMatchCount >= 1) return true;
  if (headerMatchCount >= 2) return true;

  // Pure descriptive text / notes / totals without any identifier-like token
  const looksPurelyText = cells.every((c) => !/\d/.test(c) || /^(?:total|count|summary|page|sheet)/i.test(c));
  return looksPurelyText;
}

/**
 * Parses 2D spreadsheet rows, skipping Row 1 / header / metadata rows cleanly.
 */
export function parseSpreadsheetRows(rows, state = {}) {
  const seenCheckValues = state.seenCheckValues || new Set();
  const validDevices = state.validDevices || [];
  const invalidItems = state.invalidItems || [];
  let totalRowsScanned = state.totalRowsScanned || 0;
  let duplicatesRemoved = state.duplicatesRemoved || 0;

  let imeiColIdx = -1;
  let serialColIdx = -1;

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    if (!Array.isArray(row)) continue;

    const rawCells = row.map((c) => (c === null || c === undefined ? '' : String(c).trim()));
    const nonEmptyCells = rawCells.filter(Boolean);
    if (nonEmptyCells.length === 0) continue;

    if (isHeaderOrMetadataRow(nonEmptyCells, rowIndex)) {
      // Learn column positions from header row
      rawCells.forEach((cell, idx) => {
        if (/^imei/i.test(cell) && imeiColIdx === -1) imeiColIdx = idx;
        if (/^(?:serial|sn\b)/i.test(cell) && serialColIdx === -1) serialColIdx = idx;
      });
      continue;
    }

    totalRowsScanned += 1;

    let rowImei = '';
    let rowSerial = '';
    const rowInvalidReasons = [];

    // Prefer detected IMEI/Serial column indices first if available
    const orderedCells = [...nonEmptyCells];
    if (imeiColIdx >= 0 && rawCells[imeiColIdx]) {
      orderedCells.unshift(rawCells[imeiColIdx]);
    }
    if (serialColIdx >= 0 && rawCells[serialColIdx]) {
      orderedCells.unshift(rawCells[serialColIdx]);
    }

    for (const cellText of orderedCells) {
      const digitsOnly = cellText.replace(/\D/g, '');
      if (
        !rowImei &&
        digitsOnly.length >= 12 &&
        digitsOnly.length <= 17 &&
        !/[a-zA-Z]/.test(cellText)
      ) {
        const imeiRes = validateImeiLuhn(digitsOnly);
        if (imeiRes.valid) {
          rowImei = imeiRes.cleaned;
          continue;
        } else {
          rowInvalidReasons.push({ raw: cellText, reason: imeiRes.reason });
          continue;
        }
      }

      const upperClean = cellText.replace(/[\s-]+/g, '').toUpperCase();
      if (
        !rowSerial &&
        /^[A-Z0-9]{10,12}$/.test(upperClean) &&
        /[A-Z]/.test(upperClean) &&
        /\d/.test(upperClean)
      ) {
        rowSerial = upperClean;
      }
    }

    const checkValue = rowImei || rowSerial;
    if (checkValue) {
      if (seenCheckValues.has(checkValue)) {
        duplicatesRemoved += 1;
      } else {
        seenCheckValues.add(checkValue);
        validDevices.push({
          id: `dev-${checkValue}`,
          imei: rowImei,
          serialNumber: rowSerial,
          checkValue,
          checkType: rowImei ? 'IMEI' : 'SERIAL',
        });
      }
    } else if (rowInvalidReasons.length > 0) {
      invalidItems.push(...rowInvalidReasons);
    }
  }

  return {
    seenCheckValues,
    validDevices,
    invalidItems,
    totalRowsScanned,
    duplicatesRemoved,
  };
}

/**
 * Smartly scans .xlsx / .xls / .csv rows for 15-digit IMEIs and 10-12 char Apple Serial Numbers.
 */
export async function parseAndValidateExcelFile(file) {
  const arrayBuffer = await file.arrayBuffer();
  const workbook = XLSX.read(arrayBuffer, { type: 'array' });

  const state = {
    seenCheckValues: new Set(),
    validDevices: [],
    invalidItems: [],
    totalRowsScanned: 0,
    duplicatesRemoved: 0,
  };

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false });
    parseSpreadsheetRows(rows, state);
  }

  return {
    fileName: file.name,
    fileSize: file.size,
    validDevices: state.validDevices,
    invalidItems: state.invalidItems,
    totalRowsScanned: state.totalRowsScanned,
    duplicatesRemoved: state.duplicatesRemoved,
  };
}
