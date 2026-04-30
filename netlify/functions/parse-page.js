// netlify/functions/parse-page.js
// Sync function. Receives a single-page PDF, parses via Claude, returns structured JSON.
// Frontend calls this 22 times in parallel (one per page).

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODEL = 'claude-sonnet-4-6';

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

  const { pageBase64, pageNumber } = payload;
  if (!pageBase64 || !pageNumber) {
    return resp(400, { error: 'Missing pageBase64 or pageNumber' });
  }

  try {
    const result = await parsePageWithRetry({ pageBase64, pageNumber });
    return resp(200, result);
  } catch (err) {
    console.error(`Page ${pageNumber} failed:`, err.message);
    return resp(500, { pageNumber, error: err.message });
  }
};

async function parsePageWithRetry({ pageBase64, pageNumber }, maxAttempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await parsePage({ pageBase64, pageNumber });
    } catch (err) {
      lastErr = err;
      if (!/^Claude API (429|529)/.test(err.message)) throw err;
      const baseMs = 2000 * Math.pow(2, attempt - 1);
      const jitter = Math.random() * 1000;
      const waitMs = baseMs + jitter;
      console.warn(`Page ${pageNumber} rate limit (attempt ${attempt}), waiting ${Math.round(waitMs)}ms`);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function parsePage({ pageBase64, pageNumber }) {
  const prompt = buildPagePrompt(pageNumber);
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
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pageBase64 } },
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
  return { pageNumber, ...json };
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

function resp(status, body) {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
