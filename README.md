# Cake Rate Sheet Parser

Standalone Netlify app that ingests daily Cake Mortgage rate sheet PDFs, parses them via Claude API in parallel (one call per page), and upserts the structured data into Salesforce.

## Architecture

```
PDF Upload (browser)
   │
   ▼
parse-rate-sheet.js (Netlify function)
   │
   ├─► Split PDF into N single-page PDFs (pdf-lib)
   ├─► Parallel Claude API calls (8 concurrent, one per page)
   ├─► Merge into unified sheet structure
   ├─► OAuth Client Credentials → Salesforce
   ├─► Upsert Rate_Sheet__c parent
   ├─► Upsert all child records via Composite Collections API
   ├─► Attach original PDF as ContentVersion
   └─► Auto-link Compare_To_Sheet__c to most recent prior sheet
```

## Environment Variables

Set these in Netlify Site Settings → Environment Variables:

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API key for Claude |
| `SF_CLIENT_ID` | Salesforce Connected App consumer key |
| `SF_CLIENT_SECRET` | Salesforce Connected App consumer secret |
| `SF_LOGIN_URL` | `https://cakemortgage.my.salesforce.com` (default) |

## Salesforce Setup

The Connected App must use **OAuth Client Credentials Flow** (same as Cake Secure Docs).

Required scopes:
- `Manage user data via APIs (api)`
- `Perform requests at any time (refresh_token, offline_access)`

The "Run As" user on the Connected App needs the `Rate_Compare_Full_Access` permission set assigned, plus access to ContentVersion creation.

## PIN Gate

Frontend PIN is `0429` (set in `public/index.html`). Change as needed.

## Local Development

```bash
npm install -g netlify-cli
npm install
netlify dev
```

Open http://localhost:8888.

## Deployment

```bash
netlify deploy --prod
```

Or connect the GitHub repo to Netlify for auto-deploy on push.

## Timeout Considerations

The standard Netlify sync function timeout is 26 seconds (Pro plan). With 22 pages parsing in parallel at ~8 concurrent, expect 15-25 seconds end to end on Claude Opus 4.7.

If you start hitting timeout limits with longer sheets:
1. Rename `parse-rate-sheet.js` to `parse-rate-sheet-background.js` (gets 15 min)
2. Update frontend to poll for completion via a status endpoint
3. Or split into two functions: one for parse-only, one for upsert

## Idempotency

All upserts use external IDs:
- `Rate_Sheet__c.Sheet_External_Key__c` = `YYYY-MM-DD_HHMM`
- `Rate_Program__c.Program_External_Key__c` = `{sheet}_{program-slug}`
- `Rate_Line__c.Line_External_Key__c` = `{program}_{product}_{rate}_{lock}_{ppp}`
- `Rate_Adjustment__c.Adjustment_External_Key__c` = `{program}_{category}_{row}_{col}`

Re-uploading the same sheet won't create duplicates.

## Comparison Queries

The `Compare_Key__c` field on Rate_Line and Rate_Adjustment is date-independent, so you can join across sheets:

```sql
-- Today vs prior day price changes
SELECT 
    today.Rate_Program__r.Name,
    today.Note_Rate__c,
    today.Product__c,
    today.Lock_Period_Days__c,
    today.Price__c AS today_price,
    prior.Price__c AS prior_price,
    (today.Price__c - prior.Price__c) AS price_delta
FROM Rate_Line__c today
JOIN Rate_Line__c prior 
    ON today.Compare_Key__c = prior.Compare_Key__c
WHERE today.Sheet_Date__c = TODAY
    AND prior.Sheet_Date__c = YESTERDAY
    AND today.Lock_Period_Days__c = 30
    AND ABS(today.Price__c - prior.Price__c) > 0.01
ORDER BY price_delta DESC
```

(Note: SOQL doesn't support self-joins, so the dashboard LWC will pull both days' records and join in Apex/JS.)
