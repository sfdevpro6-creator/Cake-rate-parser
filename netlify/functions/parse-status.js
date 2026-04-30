// netlify/functions/parse-status.js
// Poll endpoint - returns current status of a parse job by Sheet_External_Key__c

exports.handler = async (event) => {
  const key = event.queryStringParameters?.key;
  if (!key) return resp(400, { error: 'Missing ?key parameter' });

  try {
    const sf = await authSalesforce();
    const q = `SELECT Id, Sheet_Date__c, Sheet_Time__c, Status__c, Parse_Error__c, Source_File_Name__c, Total_Programs__c, Total_Rate_Lines__c FROM Rate_Sheet__c WHERE Sheet_External_Key__c = '${key.replace(/'/g, "\\'")}' LIMIT 1`;
    const url = `${sf.instanceUrl}/services/data/v62.0/query?q=${encodeURIComponent(q)}`;
    const r = await fetch(url, {
      headers: { 'Authorization': `Bearer ${sf.accessToken}` }
    });
    if (!r.ok) {
      const txt = await r.text();
      throw new Error(`Query failed: ${r.status} ${txt}`);
    }
    const data = await r.json();
    if (!data.records || data.records.length === 0) {
      return resp(200, { status: 'NotFound' });
    }
    const rec = data.records[0];
    return resp(200, {
      sheetId: rec.Id,
      sheetDate: rec.Sheet_Date__c,
      sheetTime: rec.Sheet_Time__c,
      status: rec.Status__c,
      detail: rec.Parse_Error__c,
      fileName: rec.Source_File_Name__c,
      totalPrograms: rec.Total_Programs__c,
      totalLines: rec.Total_Rate_Lines__c
    });
  } catch (err) {
    console.error('parse-status error:', err);
    return resp(500, { error: err.message });
  }
};

async function authSalesforce() {
  const r = await fetch(`${process.env.SF_LOGIN_URL || 'https://cakemortgage.my.salesforce.com'}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.SF_CLIENT_ID,
      client_secret: process.env.SF_CLIENT_SECRET
    })
  });
  if (!r.ok) throw new Error(`SF auth failed: ${r.status}`);
  const data = await r.json();
  return { accessToken: data.access_token, instanceUrl: data.instance_url };
}

function resp(status, body) {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
