// netlify/functions/parse-rate-sheet-background.js
// BACKGROUND function (15 min timeout). Returns 202 immediately to caller.
// Writes progress to Rate_Sheet__c.Status__c throughout so frontend can poll.

const { PDFDocument } = require('pdf-lib');

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODEL = 'claude-sonnet-4-6';

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body);
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  const { fileName, pdfBase64, sheetExternalKey } = payload;
  if (!pdfBase64 || !sheetExternalKey) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing pdfBase64 or sheetExternalKey' }) };
  }

  // Run the full pipeline async (don't await on the response)
  // Background function will keep running after this return
  runPipeline({ fileName, pdfBase64, sheetExternalKey }).catch(err => {
    console.error(`[${sheetExternalKey}] PIPELINE FAILED:`, err);
  });

  // Background functions auto-return 202; we just acknowledge
  return { statusCode: 202, body: JSON.stringify({ accepted: true, sheetExternalKey }) };
};

async function runPipeline({ fileName, pdfBase64, sheetExternalKey }) {
  let sf;
  try {
    console.log(`[${sheetExternalKey}] Pipeline start`);

    // Auth first so we can write status updates
    sf = await authSalesforce();
    await updateStatus(sf, sheetExternalKey, 'Splitting', null, fileName);

    // 1. Split PDF
    const pages = await splitPdf(pdfBase64);
    console.log(`[${sheetExternalKey}] Split into ${pages.length} pages`);
    await updateStatus(sf, sheetExternalKey, 'Parsing', `Split into ${pages.length} pages`);

    // 2. Parse pages in parallel
    const parsedPages = await parseAllPages(pages);
    const failedPages = parsedPages.filter(p => p.error).length;
    console.log(`[${sheetExternalKey}] Parsed ${parsedPages.length} pages (${failedPages} failed)`);
    await updateStatus(sf, sheetExternalKey, 'Merging', `Parsed ${parsedPages.length - failedPages}/${parsedPages.length} pages`);

    // 3. Merge
    const sheet = mergePages(parsedPages, fileName);
    console.log(`[${sheetExternalKey}] Merged: ${sheet.programs.length} programs`);
    await updateStatus(sf, sheetExternalKey, 'Upserting', `${sheet.programs.length} programs found`);

    // 4. Upsert
    const result = await upsertToSalesforce(sf, sheet, pdfBase64, fileName, sheetExternalKey);
    console.log(`[${sheetExternalKey}] Upsert complete:`, result);

    // 5. Final status
    await updateStatus(sf, sheetExternalKey, 'Parsed',
      `${sheet.programs.length} programs, ${result.linesCount} lines, ${result.adjustmentsCount} adjustments`);

    console.log(`[${sheetExternalKey}] DONE`);
  } catch (err) {
    console.error(`[${sheetExternalKey}] ERROR:`, err);
    if (sf) {
      try {
        await updateStatus(sf, sheetExternalKey, 'Failed', err.message?.slice(0, 200) || 'Unknown error');
      } catch (e) {
        console.error('Failed to write error status:', e);
      }
    }
  }
}

// ==================== STATUS UPDATES ====================
async function updateStatus(sf, sheetExternalKey, status, statusDetail, fileName) {
  const body = { Status__c: status };
  if (statusDetail !== undefined) body.Parse_Error__c = statusDetail;
  if (fileName) body.Source_File_Name__c = fileName;
  // Also set Sheet_Date__c if creating fresh - extract from key (YYYY-MM-DD_HHMM)
  const datePart = sheetExternalKey.split('_')[0];
  body.Sheet_Date__c = datePart;
  body.Sheet_External_Key__c = sheetExternalKey;

  const url = `${sf.instanceUrl}/services/data/v62.0/sobjects/Rate_Sheet__c/Sheet_External_Key__c/${encodeURIComponent(sheetExternalKey)}`;
  const r = await fetch(url, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${sf.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!r.ok) {
    const txt = await r.text();
    console.error(`Status update failed (${status}): ${r.status} ${txt}`);
  }
}

// ==================== PDF SPLITTING ====================
async function splitPdf(pdfBase64) {
  const pdfBytes = Buffer.from(pdfBase64, 'base64');
  const sourceDoc = await PDFDocument.load(pdfBytes);
  const pageCount = sourceDoc.getPageCount();
  const pages = [];
  for (let i = 0; i < pageCount; i++) {
    const newDoc = await PDFDocument.create();
    const [copiedPage] = await newDoc.copyPages(sourceDoc, [i]);
    newDoc.addPage(copiedPage);
    const newBytes = await newDoc.save();
    pages.push({ pageNumber: i + 1, base64: Buffer.from(newBytes).toString('base64') });
  }
  return pages;
}

// ==================== CLAUDE PARSING ====================
async function parseAllPages(pages) {
  const CONCURRENCY = 6;
  const results = new Array(pages.length);
  let cursor = 0;
  async function worker() {
    while (cursor < pages.length) {
      const idx = cursor++;
      const page = pages[idx];
      try {
        results[idx] = await parsePageWithRetry(page);
      } catch (err) {
        console.error(`Page ${page.pageNumber} parse failed:`, err.message);
        results[idx] = { pageNumber: page.pageNumber, error: err.message, programs: [] };
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}

async function parsePageWithRetry(page, maxAttempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await parsePage(page);
    } catch (err) {
      lastErr = err;
      if (!/^Claude API (429|529)/.test(err.message)) throw err;
      const baseMs = 2000 * Math.pow(2, attempt - 1);
      const jitter = Math.random() * 1000;
      const waitMs = baseMs + jitter;
      console.warn(`Page ${page.pageNumber} rate limit (attempt ${attempt}), waiting ${Math.round(waitMs)}ms`);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function parsePage(page) {
  const prompt = buildPagePrompt(page.pageNumber);
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');
  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 16000,
      messages: [{
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: page.base64 } },
          { type: 'text', text: prompt }
        ]
      }]
    })
  });
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Claude API ${response.status}: ${errText.slice(0, 500)}`);
  }
  const data = await response.json();
  const text = data.content?.[0]?.text || '';
  const json = extractJson(text);
  return { pageNumber: page.pageNumber, ...json };
}

function buildPagePrompt(pageNumber) {
  return `You are parsing page ${pageNumber} of a Cake Mortgage rate sheet PDF.

Extract ALL data from this page into the JSON structure below. Be exhaustive.

Return ONLY valid JSON with no markdown fences, no preamble. Structure:

{
  "sheetDate": "YYYY-MM-DD",
  "sheetTime": "9:05 AM PT",
  "lockCutOff": "5 PM",
  "metadata": [
    { "type": "Lender Fee | Agency Loan Limit | High Balance County Limit | Federal Holiday | ACH Adjustment | Lock Policy | Turn Time | Other",
      "label": "Agency", "subLabel": "Contiguous States",
      "numericValue": 1175, "textValue": "+12.5 bps", "dateValue": "2026-12-25" }
  ],
  "programs": [
    {
      "programName": "Cheese Cake - NonQM Full/Alt Doc",
      "programCategory": "Agency | Government | NonQM Full Doc | NonQM Alt Doc | DSCR | Foreign National | Closed End Seconds | Other",
      "occupancy": "Owner Occupied | Non-Owner Occupied | N/A",
      "docType": "Full Doc | Alt Doc | Bank Statement | DSCR | etc.",
      "maxPrice": -1.125, "minPrice": 4.000, "minFico": 620, "maxLtv": 90, "maxLoanAmount": 3500000,
      "armIndex": "SOFR 30 Day Avg", "armMargin": 5.000, "notes": "",
      "rateLines": [
        { "noteRate": 7.125,
          "product": "30 Yr Fixed | 5/6 ARM | 7/6 ARM | etc.",
          "lockPeriodDays": 30, "price": -3.509, "pppTerm": "3 Yr Prepay" }
      ],
      "adjustments": [
        { "category": "FICO x LTV - Purchase | FICO x LTV - Cash Out | Loan Amount | Property Type | Occupancy | DTI | State | Doc Type | DSCR Ratio | Citizenship | Credit Event | Housing History | Prepayment Penalty | Lock Extension | Loan Feature | Other",
          "rowLabel": "760-779", "columnLabel": "75.01 - 80.00",
          "value": 0.875, "isNA": false, "notes": "" }
      ]
    }
  ]
}

CRITICAL:
- Return ONLY JSON, no fences, no commentary
- Numbers in parentheses like "(3.509)" are NEGATIVE: -3.509
- Cells showing "NA" -> isNA: true, value: null
- Empty cells -> omit entirely
- Extract ALL programs on the page
- Pages with only adjustment grids -> rateLines: []
- Page 1 (informational) with no programs -> programs: []
- For FICO x LTV grids: rowLabel = FICO band, columnLabel = LTV band
- For flat adjusters: rowLabel = adjustment name, columnLabel = null
- Sheet date in top-right of every page, format YYYY-MM-DD`;
}

function extractJson(text) {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1) throw new Error('No JSON in response');
  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
}

// ==================== MERGE ====================
function mergePages(parsedPages, fileName) {
  const sheet = { sheetDate: null, sheetTime: null, lockCutOff: null, fileName, metadata: [], programs: [] };
  for (const page of parsedPages) {
    if (page.error) continue;
    if (!sheet.sheetDate && page.sheetDate) sheet.sheetDate = page.sheetDate;
    if (!sheet.sheetTime && page.sheetTime) sheet.sheetTime = page.sheetTime;
    if (!sheet.lockCutOff && page.lockCutOff) sheet.lockCutOff = page.lockCutOff;
    if (Array.isArray(page.metadata)) sheet.metadata.push(...page.metadata);
    if (Array.isArray(page.programs)) {
      page.programs.forEach(p => sheet.programs.push({ ...p, pageNumber: page.pageNumber }));
    }
  }
  if (!sheet.sheetDate) throw new Error('Could not extract sheet date');
  return sheet;
}

// ==================== SALESFORCE ====================
async function authSalesforce() {
  const clientId = process.env.SF_CLIENT_ID;
  const clientSecret = process.env.SF_CLIENT_SECRET;
  const loginUrl = process.env.SF_LOGIN_URL || 'https://cakemortgage.my.salesforce.com';
  if (!clientId || !clientSecret) throw new Error('SF credentials not set');
  const r = await fetch(`${loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret })
  });
  if (!r.ok) throw new Error(`SF auth failed: ${r.status} ${await r.text()}`);
  const data = await r.json();
  return { accessToken: data.access_token, instanceUrl: data.instance_url };
}

async function upsertToSalesforce(sf, sheet, pdfBase64, fileName, sheetExternalKey) {
  // Sheet record already exists from initial status update; just patch with full data
  const sheetBody = {
    Sheet_Date__c: sheet.sheetDate,
    Sheet_Time__c: sheet.sheetTime || null,
    Lock_Cut_Off__c: sheet.lockCutOff || null,
    Source_File_Name__c: fileName,
    Sheet_External_Key__c: sheetExternalKey
  };
  const sheetResult = await sfUpsert(sf, 'Rate_Sheet__c', 'Sheet_External_Key__c', sheetExternalKey, sheetBody);
  const sheetId = sheetResult.id;

  // Upsert programs (sequential to capture IDs)
  const programIdMap = {};
  for (const program of sheet.programs) {
    const programSlug = slugify(program.programName);
    const programKey = `${sheetExternalKey}_${programSlug}`;
    const body = {
      Name: program.programName.slice(0, 80),
      Rate_Sheet__c: sheetId,
      Program_Category__c: program.programCategory || 'Other',
      Page_Number__c: program.pageNumber || null,
      Occupancy__c: program.occupancy || null,
      Doc_Type__c: program.docType || null,
      Max_Price__c: program.maxPrice ?? null,
      Min_Price__c: program.minPrice ?? null,
      Min_FICO__c: program.minFico ?? null,
      Max_LTV__c: program.maxLtv ?? null,
      Max_Loan_Amount__c: program.maxLoanAmount ?? null,
      ARM_Index__c: program.armIndex || null,
      ARM_Margin__c: program.armMargin ?? null,
      Notes__c: program.notes || null,
      Program_External_Key__c: programKey
    };
    const result = await sfUpsert(sf, 'Rate_Program__c', 'Program_External_Key__c', programKey, body);
    programIdMap[programKey] = result.id;
  }

  // Build line/adjustment/metadata records
  const allLines = [];
  const allAdjustments = [];
  for (const program of sheet.programs) {
    const programSlug = slugify(program.programName);
    const programKey = `${sheetExternalKey}_${programSlug}`;
    const programId = programIdMap[programKey];
    for (const line of (program.rateLines || [])) {
      const lineKey = `${programKey}_${line.product || 'X'}_${line.noteRate}_${line.lockPeriodDays}_${line.pppTerm || 'X'}`;
      const compareKey = `${programSlug}_${line.product || 'X'}_${line.noteRate}_${line.lockPeriodDays}_${line.pppTerm || 'X'}`;
      allLines.push({
        attributes: { type: 'Rate_Line__c' },
        Rate_Program__c: programId, Rate_Sheet_Lookup__c: sheetId, Sheet_Date__c: sheet.sheetDate,
        Note_Rate__c: line.noteRate, Product__c: line.product || 'Other',
        Lock_Period_Days__c: line.lockPeriodDays, Price__c: line.price ?? null,
        PPP_Term__c: line.pppTerm || null,
        Line_External_Key__c: lineKey.slice(0, 200), Compare_Key__c: compareKey.slice(0, 150)
      });
    }
    for (const adj of (program.adjustments || [])) {
      const adjKey = `${programKey}_${slugify(adj.category)}_${slugify(adj.rowLabel)}_${slugify(adj.columnLabel || 'X')}`;
      const compareKey = `${programSlug}_${slugify(adj.category)}_${slugify(adj.rowLabel)}_${slugify(adj.columnLabel || 'X')}`;
      allAdjustments.push({
        attributes: { type: 'Rate_Adjustment__c' },
        Rate_Program__c: programId, Rate_Sheet_Lookup__c: sheetId, Sheet_Date__c: sheet.sheetDate,
        Adjustment_Category__c: adj.category || 'Other',
        Row_Label__c: (adj.rowLabel || '').slice(0, 100),
        Column_Label__c: (adj.columnLabel || '').slice(0, 100),
        Adjustment_Value__c: adj.value ?? null, Is_NA__c: adj.isNA === true,
        Notes__c: (adj.notes || '').slice(0, 255),
        Adjustment_External_Key__c: adjKey.slice(0, 250), Compare_Key__c: compareKey.slice(0, 200)
      });
    }
  }
  const allMetadata = (sheet.metadata || []).map(m => {
    const metaKey = `${sheetExternalKey}_${slugify(m.type)}_${slugify(m.label)}_${slugify(m.subLabel || 'X')}`;
    const compareKey = `${slugify(m.type)}_${slugify(m.label)}_${slugify(m.subLabel || 'X')}`;
    return {
      attributes: { type: 'Sheet_Metadata__c' },
      Rate_Sheet__c: sheetId,
      Metadata_Type__c: m.type || 'Other',
      Item_Label__c: (m.label || '').slice(0, 100),
      Item_Sub_Label__c: (m.subLabel || '').slice(0, 100),
      Numeric_Value__c: m.numericValue ?? null,
      Text_Value__c: (m.textValue || '').slice(0, 255),
      Date_Value__c: m.dateValue || null,
      Metadata_External_Key__c: metaKey.slice(0, 200),
      Compare_Key__c: compareKey.slice(0, 150)
    };
  });

  await sfBulkUpsert(sf, allLines, 'Line_External_Key__c');
  await sfBulkUpsert(sf, allAdjustments, 'Adjustment_External_Key__c');
  await sfBulkUpsert(sf, allMetadata, 'Metadata_External_Key__c');

  await attachPdfToRecord(sf, sheetId, pdfBase64, fileName);

  await sfPatch(sf, `/services/data/v62.0/sobjects/Rate_Sheet__c/${sheetId}`, {
    Total_Programs__c: sheet.programs.length,
    Total_Rate_Lines__c: allLines.length
  });

  await linkPriorSheet(sf, sheetId, sheet.sheetDate);

  return { sheetId, linesCount: allLines.length, adjustmentsCount: allAdjustments.length, metadataCount: allMetadata.length };
}

async function sfUpsert(sf, sobject, externalIdField, externalIdValue, body) {
  const url = `${sf.instanceUrl}/services/data/v62.0/sobjects/${sobject}/${externalIdField}/${encodeURIComponent(externalIdValue)}`;
  const r = await fetch(url, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${sf.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Upsert ${sobject} failed: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

async function sfPatch(sf, path, body) {
  const r = await fetch(`${sf.instanceUrl}${path}`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${sf.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(`Patch failed: ${r.status} ${await r.text()}`);
}

async function sfBulkUpsert(sf, records, externalIdField) {
  if (!records.length) return;
  const BATCH = 200;
  for (let i = 0; i < records.length; i += BATCH) {
    const chunk = records.slice(i, i + BATCH);
    const sobjectType = chunk[0].attributes.type;
    const url = `${sf.instanceUrl}/services/data/v62.0/composite/sobjects/${sobjectType}/${externalIdField}`;
    const r = await fetch(url, {
      method: 'PATCH',
      headers: { 'Authorization': `Bearer ${sf.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ allOrNone: false, records: chunk })
    });
    if (!r.ok) throw new Error(`Bulk upsert ${sobjectType} failed: ${r.status} ${await r.text()}`);
    const results = await r.json();
    const errors = results.filter(x => x.success === false);
    if (errors.length > 0) {
      console.warn(`${sobjectType} batch ${i}: ${errors.length} errors`, JSON.stringify(errors.slice(0, 3)));
    }
  }
}

async function attachPdfToRecord(sf, recordId, pdfBase64, fileName) {
  const cv = await fetch(`${sf.instanceUrl}/services/data/v62.0/sobjects/ContentVersion`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${sf.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Title: fileName.replace(/\.pdf$/i, ''),
      PathOnClient: fileName,
      VersionData: pdfBase64,
      FirstPublishLocationId: recordId
    })
  });
  if (!cv.ok) console.warn(`PDF attach failed: ${cv.status} ${await cv.text()}`);
}

async function linkPriorSheet(sf, currentId, currentDate) {
  const q = `SELECT Id FROM Rate_Sheet__c WHERE Sheet_Date__c < ${currentDate} AND Status__c = 'Parsed' ORDER BY Sheet_Date__c DESC LIMIT 1`;
  const r = await fetch(`${sf.instanceUrl}/services/data/v62.0/query?q=${encodeURIComponent(q)}`, {
    headers: { 'Authorization': `Bearer ${sf.accessToken}` }
  });
  if (!r.ok) return;
  const data = await r.json();
  if (data.records?.length > 0) {
    await sfPatch(sf, `/services/data/v62.0/sobjects/Rate_Sheet__c/${currentId}`, {
      Compare_To_Sheet__c: data.records[0].Id
    });
  }
}

// ==================== HELPERS ====================
function slugify(s) {
  if (!s) return 'X';
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 50);
}
