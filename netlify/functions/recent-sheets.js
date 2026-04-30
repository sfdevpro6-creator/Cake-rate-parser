// netlify/functions/recent-sheets.js
// Returns the 10 most recent Rate_Sheet__c records for the dashboard

exports.handler = async () => {
  try {
    const sf = await authSalesforce();
    const q = `SELECT Id, Name, Sheet_Date__c, Sheet_Time__c, Source_File_Name__c, Total_Programs__c, Total_Rate_Lines__c, Status__c FROM Rate_Sheet__c ORDER BY Sheet_Date__c DESC, CreatedDate DESC LIMIT 10`;
    const url = `${sf.instanceUrl}/services/data/v62.0/query?q=${encodeURIComponent(q)}`;
    const r = await fetch(url, {
      headers: { 'Authorization': `Bearer ${sf.accessToken}` }
    });
    if (!r.ok) {
      const txt = await r.text();
      throw new Error(`Query failed: ${r.status} ${txt}`);
    }
    const data = await r.json();
    return resp(200, {
      sheets: data.records.map(r => ({
        id: r.Id,
        name: r.Name,
        sheetDate: r.Sheet_Date__c,
        sheetTime: r.Sheet_Time__c,
        fileName: r.Source_File_Name__c,
        totalPrograms: r.Total_Programs__c,
        totalLines: r.Total_Rate_Lines__c,
        status: r.Status__c
      }))
    });
  } catch (err) {
    console.error('recent-sheets error:', err);
    return resp(500, { error: err.message });
  }
};

async function authSalesforce() {
  const clientId = process.env.SF_CLIENT_ID;
  const clientSecret = process.env.SF_CLIENT_SECRET;
  const loginUrl = process.env.SF_LOGIN_URL || 'https://cakemortgage.my.salesforce.com';
  const r = await fetch(`${loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret
    })
  });
  if (!r.ok) throw new Error(`SF auth failed: ${r.status}`);
  const data = await r.json();
  return { accessToken: data.access_token, instanceUrl: data.instance_url };
}

function resp(status, body) {
  return {
    statusCode: status,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}
