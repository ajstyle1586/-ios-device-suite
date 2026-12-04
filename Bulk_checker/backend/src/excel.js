import XLSX from 'xlsx';

/**
 * Builds an .xlsx Buffer containing 2 required sheets:
 * 1. Perfect_Non_Activated
 * 2. Pre_Activated_Used
 * Includes IMEI, Serial_Number, Model, Activation_Status, Purchase_Activation_Date, Warranty_Expiry, Unlock_Status.
 */
export function buildSortedWorkbookBuffer(results = []) {
  const perfectRows = results
    .filter((r) => r.classification === 'Perfect_Non_Activated')
    .map(formatRow);

  const preActivatedRows = results
    .filter((r) => r.classification === 'Pre_Activated_Used')
    .map(formatRow);

  const workbook = XLSX.utils.book_new();

  const perfectSheet = createSheetWithHeaders(perfectRows);
  const preActivatedSheet = createSheetWithHeaders(preActivatedRows);

  XLSX.utils.book_append_sheet(workbook, perfectSheet, 'Perfect_Non_Activated');
  XLSX.utils.book_append_sheet(workbook, preActivatedSheet, 'Pre_Activated_Used');

  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

function formatPurchaseActivationDate(item) {
  if (item.purchaseActivationDate) return item.purchaseActivationDate;
  const p = item.purchaseDate && item.purchaseDate !== '—' ? item.purchaseDate : '';
  const a = item.activationDate && item.activationDate !== '—' ? item.activationDate : '';
  if (p === 'Not Activated' || a === 'Not Activated') return 'Not Activated';
  if (p && a && p !== a) return `${p} / ${a}`;
  return a || p || '—';
}

function formatRow(item) {
  return {
    IMEI: item.imei || '',
    Serial_Number: item.serialNumber || '',
    Model: item.model || 'Unknown Model',
    Activation_Status: item.activationStatus || '',
    Purchase_Activation_Date: formatPurchaseActivationDate(item),
    Warranty_Expiry: item.warrantyExpiry || '—',
    Unlock_Status: item.unlockStatus || '—',
    Warranty_Coverage: item.warrantyStatus || '—',
    Error_Reason: item.errorReason || '',
    Raw_Response: item.rawSummary || '',
    Checked_At: item.checkedAt || '',
  };
}

function createSheetWithHeaders(rows) {
  const headers = [
    'IMEI',
    'Serial_Number',
    'Model',
    'Activation_Status',
    'Purchase_Activation_Date',
    'Warranty_Expiry',
    'Unlock_Status',
    'Warranty_Coverage',
    'Error_Reason',
    'Raw_Response',
    'Checked_At',
  ];

  if (rows.length === 0) {
    return XLSX.utils.aoa_to_sheet([headers]);
  }

  const sheet = XLSX.utils.json_to_sheet(rows, { header: headers });
  sheet['!cols'] = [
    { wch: 18 },
    { wch: 16 },
    { wch: 24 },
    { wch: 24 },
    { wch: 26 },
    { wch: 16 },
    { wch: 20 },
    { wch: 26 },
    { wch: 28 },
    { wch: 50 },
    { wch: 18 },
  ];
  return sheet;
}
