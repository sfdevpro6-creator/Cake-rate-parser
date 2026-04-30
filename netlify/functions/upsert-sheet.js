// netlify/functions/upsert-sheet.js
// Sync function. Receives merged sheet JSON + the original PDF (base64), upserts to Salesforce.
// Frontend calls this once after all pages are parsed.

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

  const { sheet, pdfBase64, fileName } = payload;
  if (!sheet || !sheet.sheetDate) {
    return resp(400, { error: 'Missing sheet data or sheetDate' });
  }

  try {
    console.log(`[${fileName}] Upserting: ${sheet.programs?.length || 0} programs`);
    const sf = await authSalesforce();
    const result = await upsertToSalesforce(sf, sheet, pdfBase64, fileName);
    console.log(`[${fileName}] Done:`, result);
    return resp(200, { success: true, ...result, sheetDate: sheet.sheetDate });
  } catch (err) {
    console.error(`[${fileName}] Upsert failed:`, err);
    return resp(500, { error: err.message });
  }
};

// ==================== SALESFORCE AUTH ====================
async function authSalesforce() {
  const clientId = process.env.SF_CLIENT_ID;
  const clientSecret = process.env.SF_CLIENT_SECRET;
  const loginUrl = process.env.SF_LOGIN_URL || 'https://cakemortgage.my.salesforce.com';
  if (!clientId || !clientSecret) throw new Error('SF credentials not set');

  const r = await fetch(`${loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret
    })
  });
  if (!r.ok) throw new Error(`SF auth failed: ${r.status} ${await r.text()}`);
  const data = await r.json();
  return { accessToken: data.access_token, instanceUrl: data.instance_url };
}

// ==================== UPSERT ====================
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

  // 2. Upsert programs sequentially (need IDs for child relationships)
  const programIdMap = {};
  for (const program of (sheet.programs || [])) {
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

  // 3. Build line/adjustment/metadata records
  const allLines = [];
  const allAdjustments = [];
  for (const program of (sheet.programs || [])) {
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

  // 4. Attach PDF if provided
  if (pdfBase64 && fileName) {
    await attachPdfToRecord(sf, sheetId, pdfBase64, fileName);
  }

  // 5. Update parent counts
  await sfPatch(sf, `/services/data/v62.0/sobjects/Rate_Sheet__c/${sheetId}`, {
    Total_Programs__c: (sheet.programs || []).length,
    Total_Rate_Lines__c: allLines.length
  });

  // 6. Auto-link to most recent prior sheet
  await linkPriorSheet(sf, sheetId, sheet.sheetDate);

  return {
    sheetId,
    linesCount: allLines.length,
    adjustmentsCount: allAdjustments.length,
    metadataCount: allMetadata.length,
    programsCount: (sheet.programs || []).length
  };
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

function buildSheetKey(sheetDate, sheetTime) {
  const time = (sheetTime || '0000').replace(/[^0-9]/g, '').padStart(4, '0').slice(0, 4);
  return `${sheetDate}_${time}`;
}

function resp(status, body) {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
