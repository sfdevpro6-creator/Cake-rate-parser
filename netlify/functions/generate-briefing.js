// netlify/functions/generate-briefing.js
// Sync function. Receives diff payload from Salesforce, calls Claude with neutral
// analyst prompt, returns formatted briefing text.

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

  if (!payload.summary) {
    return resp(400, { error: 'Missing summary in payload' });
  }

  try {
    const briefing = await generateBriefing(payload);
    return resp(200, { briefing });
  } catch (err) {
    console.error('Briefing generation failed:', err);
    return resp(500, { error: err.message });
  }
};

async function generateBriefing(payload) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');

  const prompt = buildPrompt(payload);

  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 4000,
      messages: [{ role: 'user', content: prompt }]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Claude API ${response.status}: ${errText.slice(0, 500)}`);
  }

  const data = await response.json();
  return data.content?.[0]?.text || '';
}

function buildPrompt(payload) {
  const { newerSheet, olderSheet, summary, programsChangedNames, lineDeltas, adjustmentDeltas, metadataDeltas } = payload;

  return `You are a neutral mortgage rate analyst writing a daily briefing comparing two Cake Mortgage rate sheets.

## Sheet Comparison
- Newer: ${newerSheet.date} ${newerSheet.time || ''}
- Older: ${olderSheet.date} ${olderSheet.time || ''}

## Summary
- Programs changed: ${summary.programsChanged}
- Rate line changes: ${summary.rateLineChanges}
- LLPA / adjustment changes: ${summary.llpaChanges}
- Metadata changes: ${summary.metadataChanges}

## Programs with changes (${programsChangedNames.length} total)
${programsChangedNames.slice(0, 30).join(', ')}${programsChangedNames.length > 30 ? `, +${programsChangedNames.length - 30} more` : ''}

## Rate Line Deltas (sample of up to 100)
${JSON.stringify(lineDeltas, null, 2)}

## Adjustment Deltas (sample of up to 100)
${JSON.stringify(adjustmentDeltas, null, 2)}

## Metadata Changes
${JSON.stringify(metadataDeltas, null, 2)}

---

Write a factual briefing titled "Today's Notable Rate Movements" with the following structure:

### Overall Summary
2-3 sentences describing the magnitude and overall direction of changes (better/worse pricing, more/fewer LLPAs, any structural changes).

### Notable Rate Line Movements
Bullet points highlighting the most material price changes. Group by program where helpful. Mention specific note rates and price deltas. If most movements are small (under 0.125), say so. Highlight any outliers (>= 0.250 delta).

### LLPA / Adjustment Changes
Bullet points on adjustment changes. Note which FICO/LTV bands or which categories were affected. Flag any new restrictions (NA values that weren't NA before) or loosened restrictions (NA -> numeric).

### Metadata / Policy Changes
Bullet points on lender fees, lock policies, holiday adjustments, loan limits, etc. These are often more important to brokers than small rate movements.

### Programs to Watch
Brief list of 3-5 programs with the most significant changes.

Tone rules:
- Neutral and factual; no sales language
- No marketing language ("great pricing!", "amazing!")
- No advice or speculation about market direction
- Use exact numbers from the data
- Concise - prose, not data dumps
- Use markdown formatting (### for headers, - for bullets, **bold** for emphasis)
- If a section has nothing material to report, write "No notable changes" - do not invent

Output the briefing only. No preamble, no "Here is the briefing:". Start directly with the title.`;
}

function resp(status, body) {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
