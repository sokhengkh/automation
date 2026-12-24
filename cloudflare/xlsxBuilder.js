import { formatMonthLabelKhmer, getNowDateTimeString } from '../src/utils/dateUtils.js';
import { SHEET_HEADERS, summarizeTransactions } from '../src/utils/financeUtils.js';

/**
 * Lightweight, zero-dependency OpenXML (.xlsx) 2-sheet report generator
 * engineered specifically for Cloudflare Workers Free Tier (< 2ms active JS CPU time).
 * Uses precomputed CRC32 + native C++ Web Streams CompressionStream('deflate-raw').
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream === 'undefined') {
    return { data: bytes, method: 0 };
  }
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const ab = await new Response(cs.readable).arrayBuffer();
  return { data: new Uint8Array(ab), method: 8 };
}

async function buildZipArchive(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const rawBytes = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const checksum = crc32(rawBytes);
    const { data: compBytes, method } = await deflateRaw(rawBytes);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true); // Compression method
    lv.setUint16(10, 0, true); // Mod time
    lv.setUint16(12, 0x5998, true); // Mod date
    lv.setUint32(14, checksum, true); // CRC-32
    lv.setUint32(18, compBytes.length, true); // Compressed size
    lv.setUint32(22, rawBytes.length, true); // Uncompressed size
    lv.setUint16(26, nameBytes.length, true); // File name length
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, compBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5998, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, compBytes.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + compBytes.length;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // End of central directory signature
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

function xmlEscape(val) {
  return String(val ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colRef(colIdx1Based, rowIdx1Based) {
  let n = colIdx1Based;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return `${letters}${rowIdx1Based}`;
}

function strCell(c, r, text, style = 0) {
  return `<c r="${colRef(c, r)}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(text)}</t></is></c>`;
}

function numCell(c, r, num, style = 0) {
  const safe = Number.isFinite(Number(num)) ? Number(num) : 0;
  return `<c r="${colRef(c, r)}" s="${style}"><v>${safe}</v></c>`;
}

/**
 * Style indices in xl/styles.xml:
 * 0 = Default Kantumruy Pro 10.5
 * 1 = Title Banner (#0F4C5C fill, white bold 13pt, center)
 * 2 = Section Header (#1E293B fill, white bold 11pt, left)
 * 3 = Table Header (#0F4C5C fill, white bold 11pt, center, border)
 * 4 = Subheader (#E2E8F0 fill, dark bold 10.5pt, center, border)
 * 5 = Bold Label (bold 10.5pt, left, border)
 * 6 = Text Left + Border
 * 7 = Text Center + Border
 * 8 = Number Integer + Border (#,##0)
 * 9 = USD Currency + Border ($#,##0.00)
 * 10 = KHR Currency + Border (#,##0" ៛")
 * 11 = Green Income Text Center Bold + Border
 * 12 = Red Expense Text Center Bold + Border
 * 13 = Green USD Bold + Border
 * 14 = Red USD Bold + Border
 * 15 = Green KHR Bold + Border
 * 16 = Red KHR Bold + Border
 * 17 = Bold Metadata Plain (no border)
 */
const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="3">
    <numFmt numFmtId="164" formatCode="$#,##0.00"/>
    <numFmt numFmtId="165" formatCode="#,##0&quot; ៛&quot;"/>
    <numFmt numFmtId="166" formatCode="#,##0.00"/>
  </numFmts>
  <fonts count="7">
    <font><sz val="10.5"/><color rgb="FF0F172A"/><name val="Kantumruy Pro"/></font>
    <font><b/><sz val="13"/><color rgb="FFFFFFFF"/><name val="Kantumruy Pro"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Kantumruy Pro"/></font>
    <font><b/><sz val="10.5"/><color rgb="FF0F172A"/><name val="Kantumruy Pro"/></font>
    <font><b/><sz val="10.5"/><color rgb="FF15803D"/><name val="Kantumruy Pro"/></font>
    <font><b/><sz val="10.5"/><color rgb="FFB91C1C"/><name val="Kantumruy Pro"/></font>
    <font><b/><sz val="10.5"/><color rgb="FF0F4C5C"/><name val="Kantumruy Pro"/></font>
  </fonts>
  <fills count="5">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F4C5C"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="18">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="3" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="5" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="5" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
</styleSheet>`;

function buildSummarySheetXml(summary, monthLabel, generatedAt) {
  const xmlRows = [];
  const merges = ['<mergeCell ref="A1:F1"/>', '<mergeCell ref="A5:C5"/>'];

  xmlRows.push(
    `<row r="1" ht="30" customHeight="1">${strCell(1, 1, 'របាយការណ៍ចំណូល-ចំណាយ (Income & Expense Monthly Report)', 1)}</row>`
  );
  xmlRows.push(
    `<row r="2" ht="20" customHeight="1">${strCell(1, 2, 'ខែរបាយការណ៍ (Period):', 17)}${strCell(2, 2, monthLabel, 17)}${strCell(4, 2, 'កាលបរិច្ឆេទបង្កើត:', 17)}${strCell(5, 2, generatedAt, 17)}</row>`
  );
  xmlRows.push(
    `<row r="3" ht="20" customHeight="1">${strCell(1, 3, 'ប្រតិបត្តិការសរុប (Total Entries):', 17)}${numCell(2, 3, summary.count, 17)}</row>`
  );

  let r = 5;
  xmlRows.push(
    `<row r="${r}" ht="25" customHeight="1">${strCell(1, r, 'សង្ខេបសមតុល្យសរុប (Overall Balance Summary)', 2)}${strCell(2, r, '', 2)}${strCell(3, r, '', 2)}</row>`
  );
  r += 1;
  xmlRows.push(
    `<row r="${r}" ht="23" customHeight="1">${strCell(1, r, 'បរិយាយ (Metric)', 4)}${strCell(2, r, 'ប្រាក់ដុល្លារ USD ($)', 4)}${strCell(3, r, 'ប្រាក់រៀល KHR (៛)', 4)}</row>`
  );
  r += 1;

  xmlRows.push(
    `<row r="${r}" ht="23" customHeight="1">${strCell(1, r, 'ចំណូលសរុប (Total Income)', 5)}${numCell(2, r, summary.totals.USD.income, 13)}${numCell(3, r, summary.totals.KHR.income, 15)}</row>`
  );
  r += 1;
  xmlRows.push(
    `<row r="${r}" ht="23" customHeight="1">${strCell(1, r, 'ចំណាយសរុប (Total Expense)', 5)}${numCell(2, r, summary.totals.USD.expense, 14)}${numCell(3, r, summary.totals.KHR.expense, 16)}</row>`
  );
  r += 1;
  xmlRows.push(
    `<row r="${r}" ht="23" customHeight="1">${strCell(1, r, 'សមតុល្យសុទ្ធ (Net Balance)', 5)}${numCell(2, r, summary.totals.USD.net, summary.totals.USD.net >= 0 ? 13 : 14)}${numCell(3, r, summary.totals.KHR.net, summary.totals.KHR.net >= 0 ? 15 : 16)}</row>`
  );
  r += 2;

  const appendBreakdown = (title, items, col1Header, keyField) => {
    merges.push(`<mergeCell ref="A${r}:F${r}"/>`);
    xmlRows.push(
      `<row r="${r}" ht="25" customHeight="1">${strCell(1, r, title, 2)}${strCell(2, r, '', 2)}${strCell(3, r, '', 2)}${strCell(4, r, '', 2)}${strCell(5, r, '', 2)}${strCell(6, r, '', 2)}</row>`
    );
    r += 1;
    xmlRows.push(
      `<row r="${r}" ht="23" customHeight="1">${strCell(1, r, col1Header, 4)}${strCell(2, r, 'ចំនួនប្រតិបត្តិការ (Count)', 4)}${strCell(3, r, 'ចំណូល ($)', 4)}${strCell(4, r, 'ចំណាយ ($)', 4)}${strCell(5, r, 'ចំណូល (៛)', 4)}${strCell(6, r, 'ចំណាយ (៛)', 4)}</row>`
    );
    r += 1;

    if (!items.length) {
      merges.push(`<mergeCell ref="A${r}:F${r}"/>`);
      xmlRows.push(`<row r="${r}" ht="22" customHeight="1">${strCell(1, r, 'មិនមានទិន្នន័យ (No data)', 7)}</row>`);
      r += 2;
      return;
    }

    for (const item of items) {
      xmlRows.push(
        `<row r="${r}" ht="22" customHeight="1">${strCell(1, r, item[keyField], 6)}${numCell(2, r, item.count, 7)}${numCell(3, r, Number(item.usdIncome.toFixed(2)), 9)}${numCell(4, r, Number(item.usdExpense.toFixed(2)), 9)}${numCell(5, r, Math.round(item.khrIncome), 10)}${numCell(6, r, Math.round(item.khrExpense), 10)}</row>`
      );
      r += 1;
    }
    r += 1;
  };

  appendBreakdown(
    'សង្ខេបតាមប្រភេទ (Breakdown by Category)',
    summary.byCategory,
    'ប្រភេទ (Categories)',
    'category'
  );
  appendBreakdown(
    'សង្ខេបតាមវិធីទូទាត់ (Breakdown by Payment Method)',
    summary.byPaymentMethod,
    'វិធីទូទាត់ (Payment Method)',
    'paymentMethod'
  );
  appendBreakdown(
    'សង្ខេបប្រចាំថ្ងៃ (Daily Breakdown)',
    summary.byDate,
    'កាលបរិច្ឆេទ (Date)',
    'date'
  );

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0" showGridLines="1"/></sheetViews>
  <cols>
    <col min="1" max="1" width="34" customWidth="1"/>
    <col min="2" max="2" width="22" customWidth="1"/>
    <col min="3" max="4" width="18" customWidth="1"/>
    <col min="5" max="6" width="20" customWidth="1"/>
  </cols>
  <sheetData>${xmlRows.join('')}</sheetData>
  <mergeCells count="${merges.length}">${merges.join('')}</mergeCells>
</worksheet>`;
}

function buildDetailSheetXml(sorted, summary) {
  const xmlRows = [];
  const headerCells = SHEET_HEADERS.map((h, idx) => strCell(idx + 1, 1, h, 3)).join('');
  xmlRows.push(`<row r="1" ht="26" customHeight="1">${headerCells}</row>`);

  for (let i = 0; i < sorted.length; i += 1) {
    const tx = sorted[i];
    const r = i + 2;
    const isIncome = tx.type === 'ចំណូល';
    const isKhr = tx.currency === '៛';
    const cells = [
      strCell(1, r, tx.date || '', 6),
      strCell(2, r, tx.type || 'ចំណាយ', isIncome ? 11 : 12),
      strCell(3, r, tx.categories || '', 6),
      numCell(4, r, Number(tx.amount || 0), isKhr ? 8 : 9),
      strCell(5, r, isKhr ? '៛' : '$', 7),
      strCell(6, r, tx.description || '', 6),
      strCell(7, r, tx.paymentMethod || '', 6),
      strCell(8, r, tx.location || '', 6),
    ].join('');
    xmlRows.push(`<row r="${r}" ht="22" customHeight="1">${cells}</row>`);
  }

  const f1 = sorted.length + 3;
  xmlRows.push(
    `<row r="${f1}" ht="23" customHeight="1">${strCell(2, f1, 'សរុប USD ($)', 17)}${strCell(3, f1, `ចំណូល: $${summary.totals.USD.income.toLocaleString('en-US', { minimumFractionDigits: 2 })}`, 17)}${numCell(4, f1, summary.totals.USD.net, 9)}${strCell(5, f1, '$', 17)}${strCell(6, f1, `ចំណាយ: $${summary.totals.USD.expense.toLocaleString('en-US', { minimumFractionDigits: 2 })}`, 17)}</row>`
  );
  const f2 = f1 + 1;
  xmlRows.push(
    `<row r="${f2}" ht="23" customHeight="1">${strCell(2, f2, 'សរុប KHR (៛)', 17)}${strCell(3, f2, `ចំណូល: ${summary.totals.KHR.income.toLocaleString('en-US')} ៛`, 17)}${numCell(4, f2, summary.totals.KHR.net, 10)}${strCell(5, f2, '៛', 17)}${strCell(6, f2, `ចំណាយ: ${summary.totals.KHR.expense.toLocaleString('en-US')} ៛`, 17)}</row>`
  );

  const filterEndRow = Math.max(1, sorted.length + 1);

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews>
    <sheetView workbookViewId="0">
      <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <cols>
    <col min="1" max="1" width="19" customWidth="1"/>
    <col min="2" max="2" width="14" customWidth="1"/>
    <col min="3" max="3" width="28" customWidth="1"/>
    <col min="4" max="4" width="15" customWidth="1"/>
    <col min="5" max="5" width="11" customWidth="1"/>
    <col min="6" max="6" width="34" customWidth="1"/>
    <col min="7" max="7" width="18" customWidth="1"/>
    <col min="8" max="8" width="28" customWidth="1"/>
  </cols>
  <sheetData>${xmlRows.join('')}</sheetData>
  <autoFilter ref="A1:H${filterEndRow}"/>
</worksheet>`;
}

export async function buildFastMonthlyExcel(
  transactions,
  { monthKey = '', periodLabel = '', timezone = 'Asia/Phnom_Penh' } = {}
) {
  const sorted = [...transactions].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
  const summary = summarizeTransactions(sorted);
  const monthLabel =
    periodLabel || (monthKey ? formatMonthLabelKhmer(monthKey) : 'All Time (ទិន្នន័យទាំងអស់)');
  const generatedAt = getNowDateTimeString(timezone);

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Summary (សរុប)" sheetId="1" r:id="rId1"/>
    <sheet name="Transactions (លម្អិត)" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const bytes = await buildZipArchive([
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rootRels },
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: workbookRels },
    { name: 'xl/styles.xml', content: STYLES_XML },
    { name: 'xl/worksheets/sheet1.xml', content: buildSummarySheetXml(summary, monthLabel, generatedAt) },
    { name: 'xl/worksheets/sheet2.xml', content: buildDetailSheetXml(sorted, summary) },
  ]);

  return {
    bytes,
    summary,
    filename: `Finance_Report_${monthKey || 'All'}.xlsx`,
  };
}
