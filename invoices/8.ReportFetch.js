/********************************
 * Report response cooldown
 * Keep this helper identical in the six report projects.
 * Initial request + retries after 30s, 60s and 90s.
 * Empty, structurally valid reports are accepted after the last retry.
 * Malformed/incomplete responses remain errors; never synthesize zero balances.
 ********************************/
function getReportFetchKind_(url) {
  const path = String(url || '').split('?')[0];
  if (/\/qbo\/[^/]+\/reports\/(customer-balance-detailed|vendor-balance-detailed|balance-sheet|journal|profit-and-loss)$/.test(path)) return 'report';
  if (/\/qbo\/[^/]+\/(invoices|payments)$/.test(path)) return 'items';
  return null;
}

function inspectReportFetchResponse_(url, response) {
  const kind = getReportFetchKind_(url);
  if (!kind) return { retry: false };
  if (!response) return { retry: true, reason: 'missing_response', empty: false };
  const status = Number(response.getResponseCode());
  // Existing callers retain their HTTP and network retry policy.
  if (status < 200 || status >= 300) return { retry: false };
  // Gateway's explicit no-data contract has no JSON body.
  if (status === 204 && kind === 'report') return { retry: true, reason: 'empty_report', empty: true };
  const body = response.getContentText();
  let payload;
  try { payload = JSON.parse(body); }
  catch (error) {
    return { retry: true, reason: String(body || '').trim() ? 'invalid_json' : 'empty_body', empty: false };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { retry: true, reason: 'incomplete_payload', empty: false };
  }
  if (kind === 'items') {
    if (!Array.isArray(payload.items) || payload.items.some(item =>
      !item || typeof item !== 'object' || Array.isArray(item) || !Object.keys(item).length)) {
      return { retry: true, reason: 'incomplete_items', empty: false };
    }
    if (payload.items.length) return { retry: false };
    const position = /[?&]startposition=(\d+)/i.exec(String(url));
    const hasNext = payload.next_startposition !== null && payload.next_startposition !== undefined &&
      String(payload.next_startposition).trim() !== '';
    // A terminal pagination page is not an empty report.
    if (position && Number(position[1]) > 1 && !hasNext) return { retry: false };
    return { retry: true, reason: hasNext ? 'empty_nonterminal_page' : 'empty_report', empty: !hasNext };
  }
  const report = payload.data;
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      !report.Header || typeof report.Header !== 'object' || Array.isArray(report.Header) ||
      !report.Columns || !Array.isArray(report.Columns.Column) || !report.Columns.Column.length) {
    return { retry: true, reason: 'incomplete_report', empty: false };
  }
  const noData = Array.isArray(report.Header.Option) && report.Header.Option.some(option =>
    option && option.Name === 'NoReportData' && String(option.Value).toLowerCase() === 'true');
  if (noData && !report.Rows) return { retry: true, reason: 'empty_report', empty: true };
  if (!report.Rows || typeof report.Rows !== 'object' || Array.isArray(report.Rows) ||
      (report.Rows.Row !== undefined && !Array.isArray(report.Rows.Row))) {
    return { retry: true, reason: 'incomplete_rows', empty: false };
  }
  const rows = report.Rows.Row || [];
  function hasIncompleteRows(list) {
    return list.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
      (row.ColData !== undefined && !Array.isArray(row.ColData)) ||
      (row.Rows !== undefined && (!row.Rows || typeof row.Rows !== 'object' || Array.isArray(row.Rows) ||
        (row.Rows.Row !== undefined && (!Array.isArray(row.Rows.Row) || hasIncompleteRows(row.Rows.Row))))));
  }
  if (hasIncompleteRows(rows)) return { retry: true, reason: 'incomplete_rows', empty: false };
  if (noData || !rows.length) return { retry: true, reason: 'empty_report', empty: true };
  return { retry: false };
}

function parseReportFetchJson_(url, response) {
  if (Number(response.getResponseCode()) !== 204 || getReportFetchKind_(url) !== 'report') {
    return JSON.parse(response.getContentText());
  }
  const path = String(url).split('?')[0];
  const params = String(url).split('?')[1] || '';
  const query = name => {
    const match = new RegExp('(?:^|&)' + name + '=([^&]*)', 'i').exec(params);
    return match ? decodeURIComponent(match[1].replace(/\+/g, ' ')) : '';
  };
  const reportName = /\/journal$/.test(path) ? 'JournalReport' :
    /\/balance-sheet$/.test(path) ? 'BalanceSheet' :
    /\/profit-and-loss$/.test(path) ? 'ProfitAndLoss' :
    /\/customer-balance-detailed$/.test(path) ? 'CustomerBalanceDetail' : 'VendorBalanceDetail';
  const header = {
    ReportName: reportName,
    StartPeriod: query('start_date'),
    EndPeriod: query('end_date'),
    ReportDate: query('report_date') || query('as_of_date'),
    Option: [{ Name: 'NoReportData', Value: 'true' }]
  };
  let columns = [{ ColTitle: 'Date', ColType: 'Date', MetaData: [{ Name: 'ColKey', Value: 'tx_date' }] }];
  if (reportName === 'ProfitAndLoss') {
    header.ReportBasis = query('accounting_method') || 'Accrual';
    header.SummarizeColumnsBy = query('summarize_column_by').toLowerCase() === 'class' ? 'Classes' : 'Total';
    columns = [{ ColTitle: 'Account', ColType: 'Account', MetaData: [{ Name: 'ColKey', Value: 'account' }] }];
  } else if (reportName === 'JournalReport') {
    columns = ['tx_date', 'txn_type', 'doc_num', 'name', 'memo', 'account_name', 'debt_amt', 'credit_amt']
      .map(key => ({ ColTitle: key, ColType: 'String', MetaData: [{ Name: 'ColKey', Value: key }] }));
  }
  return {
    client_id: (/\/qbo\/([^/]+)\/reports\//.exec(path) || [])[1] || '',
    environment: query('environment'),
    data: { Header: header, Columns: { Column: columns }, Rows: {} }
  };
}

function logReportFetchCooldown_(request, fields) {
  Logger.log(JSON.stringify({
    event: 'report_fetch_cooldown',
    endpoint: String(request.url || '').split('?')[0].replace(/^https?:\/\/[^/]+/, ''),
    ...fields
  }));
}

function applyReportFetchCooldown_(requests, initialResponses, fetchAgain, preserveBatchResults) {
  const delays = [30000, 60000, 90000];
  const responses = initialResponses.slice();
  let pending = requests.map((request, index) => ({
    index,
    inspection: inspectReportFetchResponse_(request.url, responses[index])
  })).filter(entry => entry.inspection.retry);
  for (let retry = 0; retry < delays.length && pending.length; retry++) {
    pending.forEach(entry => logReportFetchCooldown_(requests[entry.index], {
      outcome: 'retry_scheduled', reason: entry.inspection.reason,
      attempt: retry + 1, nextAttempt: retry + 2, delayMs: delays[retry]
    }));
    Utilities.sleep(delays[retry]);
    const retried = fetchAgain(pending.map(entry => requests[entry.index]));
    const next = [];
    pending.forEach((entry, offset) => {
      responses[entry.index] = retried[offset];
      const inspection = inspectReportFetchResponse_(requests[entry.index].url, retried[offset]);
      if (inspection.retry) next.push({ index: entry.index, inspection });
      else logReportFetchCooldown_(requests[entry.index], {
        outcome: Number(retried[offset].getResponseCode()) >= 200 &&
          Number(retried[offset].getResponseCode()) < 300 ? 'recovered' : 'http_error',
        attempt: retry + 2
      });
    });
    pending = next;
  }
  pending.forEach(entry => logReportFetchCooldown_(requests[entry.index], {
    outcome: entry.inspection.empty ? 'accepted_empty' : 'incomplete_response',
    reason: entry.inspection.reason, attempt: 4
  }));
  // Do not turn a broken 2xx payload into a successful empty financial report.
  const incomplete = pending.filter(entry => !entry.inspection.empty);
  if (incomplete.length && !preserveBatchResults) {
    const error = new Error('Report response remains incomplete after 4 attempts: ' +
      incomplete.map(entry => entry.inspection.reason).join(', '));
    error.reportResponseCooldownExhausted = true;
    throw error;
  }
  incomplete.forEach(entry => {
    const response = responses[entry.index];
    responses[entry.index] = {
      getResponseCode: () => response ? response.getResponseCode() : 0,
      getContentText: () => response ? response.getContentText() : '',
      reportResponseCooldownError: entry.inspection.reason
    };
  });
  return responses;
}

function fetchReportResponseWithCooldown_(url, options) {
  const request = Object.assign({}, options || {}, { url: url });
  const response = UrlFetchApp.fetch(url, options);
  return applyReportFetchCooldown_([request], [response], pending => [
    UrlFetchApp.fetch(pending[0].url, options)
  ])[0];
}

function fetchReportBatchWithCooldown_(requests) {
  return applyReportFetchCooldown_(requests, UrlFetchApp.fetchAll(requests),
    pending => UrlFetchApp.fetchAll(pending), true);
}

