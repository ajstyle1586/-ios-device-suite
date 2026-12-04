import * as XLSX from 'xlsx';

/**
 * Exports sorted devices into an .xlsx file with 2 sheets:
 * 1. Perfect_Non_Activated
 * 2. Pre_Activated_Used
 * Includes IMEI, Serial_Number, Model, Activation_Status, Purchase_Activation_Date, Warranty_Expiry, Unlock_Status.
 */
export function downloadSortedExcel(results = []) {
  const perfectRows = results
    .filter((r) => r.classification === 'Perfect_Non_Activated')
    .map(formatRow);

  const preActivatedRows = results
    .filter((r) => r.classification === 'Pre_Activated_Used')
    .map(formatRow);

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    createSheet(perfectRows),
    'Perfect_Non_Activated'
  );
  XLSX.utils.book_append_sheet(
    workbook,
    createSheet(preActivatedRows),
    'Pre_Activated_Used'
  );

  const stamp = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(workbook, `Sorted_iOS_Devices_${stamp}.xlsx`);
}

/**
 * Generates a sample .xlsx showing all 3 supported input modes + header skipping.
 */
export function downloadSampleExcel() {
  const sampleRows = [
    ['IMEI', 'Serial Number', 'Note'],
    ['353915102509322', 'F2L98765ABCD', 'Paired IMEI + Serial (checks IMEI, falls back to Serial if needed)'],
    ['356938035643809', '', 'IMEI only'],
    ['', 'C02Z9123MD6R', 'Serial Number only (auto-uppercased)'],
    ['353915102509321', 'G6T55551234X', 'Invalid IMEI -> falls back to Serial Number'],
    ['12345678901234', '', 'Invalid IMEI (filtered out locally)'],
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(sampleRows);
  ws['!cols'] = [{ wch: 20 }, { wch: 18 }, { wch: 52 }];
  XLSX.utils.book_append_sheet(wb, ws, 'Devices');
  XLSX.writeFile(wb, 'sample_ios_devices.xlsx');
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

function createSheet(rows) {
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
