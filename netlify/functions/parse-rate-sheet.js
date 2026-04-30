// netlify/functions/parse-rate-sheet.js
// Receives PDF, splits per page, parses each via Claude, upserts to Salesforce.

const { PDFDocument } = require('pdf-lib');

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODEL = 'claude-sonnet-4-6';

// ==================== HANDLER ====================
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return resp(405, { error: 'Method not allowed' });
  }

  let payload;
  try {
    payload = JSON.parse(event.body);
  } catch {
    return resp(400, { error: 'Invalid JSON' });
  }

  const { fileName, pdfBase64 } = payload;
  if (!pdfBase64) return resp(400, { error: 'Missing pdfBase64' });

  try {
    console.log(`[${fileName}] Starting parse`);

    // 1. Split PDF into single-page PDFs
    const pages = await splitPdf(pdfBase64);
    console.log(`[${fileName}] Split into ${pages.length} pages`);

    // 2. Parse all pages in parallel through Claude
    const parsedPages = await parseAllPages(pages);
    console.log(`[${fileName}] Parsed ${parsedPages.length} pages`);

    // 3. Merge into a single sheet structure
    const sheet = mergePages(parsedPages, fileName);
    console.log(`[${fileName}] Merged: ${sheet.programs.length} programs, ${countLines(sheet)} lines`);

    // 4. Auth to Salesforce
    const sf = await authSalesforce();
    console.log(`[${fileName}] Authenticated to Salesforce`);

    // 5. Upsert all records
    const upsertResult = await upsertToSalesforce(sf, sheet, pdfBase64, fileName);
    console.log(`[${fileName}] Upsert complete:`, upsertResult);

    return resp(200, {
      success: true,
      sheetDate: sheet.sheetDate,
      sheetId: upsertResult.sheetId,
      programsCount: sheet.programs.length,
      linesCount: upsertResult.linesCount,
      adjustmentsCount: upsertResult.adjustmentsCount
    });
  } catch (err) {
    console.error(`[${fileName}] FAILED:`, err);
    return resp(500, { error: err.message || 'Parse failed', stack: err.stack });
  }
};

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
    pages.push({
      pageNumber: i + 1,
      base64: Buffer.from(newBytes).toString('base64')
    });
  }
  return pages;
}

// ==================== CLAUDE PARSING ====================
async function parseAllPages(pages) {
  // Sonnet has higher rate limits than Opus and is faster.
  // 6 concurrent at ~25k tokens/page = 150k tokens in flight, well under Sonnet's limits.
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
      // Retry only on 429 (rate limit) or 529 (overloaded)
      if (!/^Claude API (429|529)/.test(err.message)) throw err;
      // Exponential backoff with jitter: 2s, 5s, 11s
      const baseMs = 2000 * Math.pow(2, attempt - 1);
      const jitter = Math.random() * 1000;
      const waitMs = baseMs + jitter;
      console.warn(`Page ${page.pageNumber} hit rate limit (attempt ${attempt}/${maxAttempts}), waiting ${Math.round(waitMs)}ms`);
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
          {
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: page.base64 }
          },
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

Extract ALL data from this page into the JSON structure below. Be exhaustive — every rate, every adjustment, every cell.

Return ONLY valid JSON with no markdown fences, no preamble, no explanation. The structure:

{
  "sheetDate": "YYYY-MM-DD",          // effective date from the sheet (only required on page 1, optional on others)
  "sheetTime": "9:05 AM PT",          // time stamp on the sheet (page 1 only)
  "lockCutOff": "5 PM",               // lock cut off time (page 1 only)
  "metadata": [                       // page 1 only: lender fees, loan limits, county limits, holidays, etc.
    {
      "type": "Lender Fee | Agency Loan Limit | High Balance County Limit | Federal Holiday | ACH Adjustment | Lock Policy | Turn Time | Other",
      "label": "Agency",              // e.g. "Agency", "Los Angeles", "1 Unit Contiguous States"
      "subLabel": "Contiguous States", // e.g. for loan limits: which column
      "numericValue": 1175,           // numeric value if applicable
      "textValue": "+12.5 bps",       // text value if applicable
      "dateValue": "2026-12-25"       // date value if applicable
    }
  ],
  "programs": [
    {
      "programName": "Cheese Cake - NonQM Full/Alt Doc",  // exact program name as printed
      "programCategory": "Agency | Government | NonQM Full Doc | NonQM Alt Doc | DSCR | Foreign National | Closed End Seconds | Other",
      "occupancy": "Owner Occupied | Non-Owner Occupied | N/A",
      "docType": "Full Doc | Alt Doc | Bank Statement | DSCR | Foreign National | etc.",
      "maxPrice": -1.125,             // if shown
      "minPrice": 4.000,              // if shown
      "minFico": 620,                 // if shown
      "maxLtv": 90,                   // if shown
      "maxLoanAmount": 3500000,       // if shown
      "armIndex": "SOFR 30 Day Avg",  // if shown
      "armMargin": 5.000,             // if shown
      "notes": "any program-level notes",
      "rateLines": [
        {
          "noteRate": 7.125,           // the rate value down the rows
          "product": "30 Yr Fixed | 20 Yr Fixed | 15 Yr Fixed | 10 Yr Fixed | 40 Yr Fixed | 5/1 ARM | 7/1 ARM | 5/6 ARM | 7/6 ARM | 10/6 ARM | 5/6 40Yr ARM | 7/6 40Yr ARM | 30/15 Yr Balloon | 40/15 Yr Balloon | FHA 30 Yr Fixed | FHA 30 Yr High Balance | FHA 15 Yr | VA 30 Yr Fixed | Other",
          "lockPeriodDays": 30,        // 15, 30, 45, or 60
          "price": -3.509,             // the price value (rebate negative, cost positive)
          "pppTerm": "3 Yr Prepay"     // optional, only for DSCR programs that split by PPP
        }
      ],
      "adjustments": [
        {
          "category": "FICO x LTV - Purchase | FICO x LTV - Rate Term Refi | FICO x LTV - Cash Out | FICO x LTV - Combined | FICO x LTV - DSCR | Loan Amount | Property Type | Occupancy | Loan Purpose | DTI | State | Doc Type | DSCR Ratio | Citizenship | Credit Event | Housing History | Prepayment Penalty | Lock Extension | Loan Feature | Other",
          "rowLabel": "760-779",       // row header (FICO band, loan amount range, property type, etc.)
          "columnLabel": "75.01 - 80.00", // column header (LTV band) — null for flat adjusters
          "value": 0.875,              // adjustment value, negative for credit
          "isNA": false,               // true if cell shows NA
          "notes": ""
        }
      ]
    }
  ]
}

CRITICAL RULES:
- Return ONLY the JSON object — no \`\`\`json fences, no commentary
- Numbers in parentheses like "(3.509)" are NEGATIVE: -3.509
- Cells showing "NA" or "N/A" should have isNA: true and value: null
- Empty cells should be omitted entirely (don't create records for blank cells)
- The sheet has multiple programs per page sometimes — extract ALL of them
- Some pages have only adjustment grids without rate lines — that's fine, set rateLines: []
- If the page is purely informational (page 1) with no programs, set programs: []
- For FICO x LTV grids: rowLabel is the FICO band, columnLabel is the LTV band, both as printed on the sheet
- For flat adjusters (loan amount, occupancy, etc.): rowLabel is the adjustment name, columnLabel can be null
- The sheet date is on every page in the top right — extract it consistently as YYYY-MM-DD`;
}

function extractJson(text) {
  // Strip markdown fences if Claude added them despite instructions
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  // Find first { and last }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1) {
    throw new Error('No JSON object found in Claude response');
  }
  const jsonStr = cleaned.slice(firstBrace, lastBrace + 1);
  return JSON.parse(jsonStr);
}

// ==================== MERGE ====================
function mergePages(parsedPages, fileName) {
  const sheet = {
    sheetDate: null,
    sheetTime: null,
    lockCutOff: null,
    fileName,
    metadata: [],
    programs: []
  };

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

  if (!sheet.sheetDate) {
    throw new Error('Could not extract sheet date from any page');
  }
  return sheet;
}

function countLines(sheet) {
  return sheet.programs.reduce((sum, p) => sum + (p.rateLines?.length || 0), 0);
}

// ==================== SALESFORCE AUTH ====================
async function authSalesforce() {
  const clientId = process.env.SF_CLIENT_ID;
  const clientSecret = process.env.SF_CLIENT_SECRET;
  const loginUrl = process.env.SF_LOGIN_URL || 'https://cakemortgage.my.salesforce.com';

  if (!clientId || !clientSecret) {
    throw new Error('SF_CLIENT_ID and SF_CLIENT_SECRET must be set');
  }

  const tokenResponse = await fetch(`${loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret
    })
  });

  if (!tokenResponse.ok) {
    const txt = await tokenResponse.text();
    throw new Error(`SF auth failed: ${tokenResponse.status} ${txt}`);
  }

  const data = await tokenResponse.json();
  return {
    accessToken: data.access_token,
    instanceUrl: data.instance_url
  };
}

// ==================== SALESFORCE UPSERT ====================
async function upsertToSalesforce(sf, sheet, pdfBase64, fileName) {
  const sheetExternalKey = buildSheetKey(sheet.sheetDate, sheet.sheetTime);

  // 1. Upsert Rate_Sheet__c parent
  const sheetBody = {
    Sheet_Date__c: sheet.sheetDate,
    Sheet_Time__c: sheet.sheetTime || null,
    Lock_Cut_Off__c: sheet.lockCutOff || null,
    Source_File_Name__c: fileName,
    Status__c: 'Parsed',
    Sheet_External_Key__c: sheetExternalKey
  };
  const sheetResult = await sfUpsert(sf, 'Rate_Sheet__c', 'Sheet_External_Key__c', sheetExternalKey, sheetBody);
  const sheetId = sheetResult.id;

  // 2. Upsert all Rate_Program__c records, capture id map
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

  // 3. Upsert all Rate_Line__c records via Composite API (batches of 200)
  const allLines = [];
  for (const program of sheet.programs) {
    const programSlug = slugify(program.programName);
    const programKey = `${sheetExternalKey}_${programSlug}`;
    const programId = programIdMap[programKey];
    for (const line of (program.rateLines || [])) {
      const lineKey = `${programKey}_${line.product || 'X'}_${line.noteRate}_${line.lockPeriodDays}_${line.pppTerm || 'X'}`;
      const compareKey = `${programSlug}_${line.product || 'X'}_${line.noteRate}_${line.lockPeriodDays}_${line.pppTerm || 'X'}`;
      allLines.push({
        attributes: { type: 'Rate_Line__c' },
        Rate_Program__c: programId,
        Rate_Sheet_Lookup__c: sheetId,
        Sheet_Date__c: sheet.sheetDate,
        Note_Rate__c: line.noteRate,
        Product__c: line.product || 'Other',
        Lock_Period_Days__c: line.lockPeriodDays,
        Price__c: line.price ?? null,
        PPP_Term__c: line.pppTerm || null,
        Line_External_Key__c: lineKey.slice(0, 200),
        Compare_Key__c: compareKey.slice(0, 150)
      });
    }
  }

  // 4. Upsert all Rate_Adjustment__c records
  const allAdjustments = [];
  for (const program of sheet.programs) {
    const programSlug = slugify(program.programName);
    const programKey = `${sheetExternalKey}_${programSlug}`;
    const programId = programIdMap[programKey];
    for (const adj of (program.adjustments || [])) {
      const adjKey = `${programKey}_${slugify(adj.category)}_${slugify(adj.rowLabel)}_${slugify(adj.columnLabel || 'X')}`;
      const compareKey = `${programSlug}_${slugify(adj.category)}_${slugify(adj.rowLabel)}_${slugify(adj.columnLabel || 'X')}`;
      allAdjustments.push({
        attributes: { type: 'Rate_Adjustment__c' },
        Rate_Program__c: programId,
        Rate_Sheet_Lookup__c: sheetId,
        Sheet_Date__c: sheet.sheetDate,
        Adjustment_Category__c: adj.category || 'Other',
        Row_Label__c: (adj.rowLabel || '').slice(0, 100),
        Column_Label__c: (adj.columnLabel || '').slice(0, 100),
        Adjustment_Value__c: adj.value ?? null,
        Is_NA__c: adj.isNA === true,
        Notes__c: (adj.notes || '').slice(0, 255),
        Adjustment_External_Key__c: adjKey.slice(0, 250),
        Compare_Key__c: compareKey.slice(0, 200)
      });
    }
  }

  // 5. Upsert metadata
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

  // Composite collections upsert (200 max per call)
  await sfBulkUpsert(sf, allLines, 'Line_External_Key__c');
  await sfBulkUpsert(sf, allAdjustments, 'Adjustment_External_Key__c');
  await sfBulkUpsert(sf, allMetadata, 'Metadata_External_Key__c');

  // 6. Attach the original PDF to the Rate_Sheet__c record
  await attachPdfToRecord(sf, sheetId, pdfBase64, fileName);

  // 7. Update parent counts
  await sfPatch(sf, `/services/data/v62.0/sobjects/Rate_Sheet__c/${sheetId}`, {
    Total_Programs__c: sheet.programs.length,
    Total_Rate_Lines__c: allLines.length
  });

  // 8. Auto-link Compare_To_Sheet__c to most recent prior sheet
  await linkPriorSheet(sf, sheetId, sheet.sheetDate);

  return {
    sheetId,
    linesCount: allLines.length,
    adjustmentsCount: allAdjustments.length,
    metadataCount: allMetadata.length
  };
}

async function sfUpsert(sf, sobject, externalIdField, externalIdValue, body) {
  const url = `${sf.instanceUrl}/services/data/v62.0/sobjects/${sobject}/${externalIdField}/${encodeURIComponent(externalIdValue)}`;
  const r = await fetch(url, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${sf.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Upsert ${sobject} failed: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

async function sfPatch(sf, path, body) {
  const r = await fetch(`${sf.instanceUrl}${path}`, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${sf.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`Patch failed: ${r.status} ${txt}`);
  }
}

async function sfBulkUpsert(sf, records, externalIdField) {
  if (!records.length) return;
  // Chunk into batches of 200 (Composite Collections upsert limit)
  const BATCH = 200;
  for (let i = 0; i < records.length; i += BATCH) {
    const chunk = records.slice(i, i + BATCH);
    const sobjectType = chunk[0].attributes.type;
    const url = `${sf.instanceUrl}/services/data/v62.0/composite/sobjects/${sobjectType}/${externalIdField}`;
    const r = await fetch(url, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${sf.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ allOrNone: false, records: chunk })
    });
    if (!r.ok) {
      const txt = await r.text();
      throw new Error(`Bulk upsert ${sobjectType} failed: ${r.status} ${txt}`);
    }
    const results = await r.json();
    const errors = results.filter(x => x.success === false);
    if (errors.length > 0) {
      console.warn(`${sobjectType} batch ${i}: ${errors.length} record errors`, errors.slice(0, 3));
    }
  }
}

async function attachPdfToRecord(sf, recordId, pdfBase64, fileName) {
  // Create ContentVersion
  const cv = await fetch(`${sf.instanceUrl}/services/data/v62.0/sobjects/ContentVersion`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${sf.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      Title: fileName.replace(/\.pdf$/i, ''),
      PathOnClient: fileName,
      VersionData: pdfBase64,
      FirstPublishLocationId: recordId
    })
  });
  if (!cv.ok) {
    const txt = await cv.text();
    console.warn(`PDF attach failed: ${cv.status} ${txt}`);
    return;
  }
  // First-publish link auto-creates the ContentDocumentLink
}

async function linkPriorSheet(sf, currentId, currentDate) {
  // Find most recent prior sheet
  const q = `SELECT Id FROM Rate_Sheet__c WHERE Sheet_Date__c < ${currentDate} AND Status__c = 'Parsed' ORDER BY Sheet_Date__c DESC LIMIT 1`;
  const url = `${sf.instanceUrl}/services/data/v62.0/query?q=${encodeURIComponent(q)}`;
  const r = await fetch(url, {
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

function buildSheetKey(sheetDate, sheetTime) {
  // Format: YYYY-MM-DD_HHMM
  const time = (sheetTime || '0000').replace(/[^0-9]/g, '').padStart(4, '0').slice(0, 4);
  return `${sheetDate}_${time}`;
}

function resp(status, body) {
  return {
    statusCode: status,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}
