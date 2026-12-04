const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const projects = ['ar-ap', 'balance-sheet', 'invoices', 'journal-entries', 'payments', 'profit-and-loss'];
const reportUrl = 'https://gateway.example/qbo/client-1/reports/journal?environment=prod';
const valid = rows => ({ data: { Header: { ReportName: 'JournalReport' }, Columns: { Column: [{ ColTitle: 'Date' }] }, Rows: rows } });
const full = valid({ Row: [{ ColData: [{ value: '2026-12-03' }] }] });
const empty = valid({});
const response = (payload, status = 200) => ({ getResponseCode: () => status, getContentText: () => typeof payload === 'string' ? payload : JSON.stringify(payload) });

function load(project = 'ar-ap', replies = [response(full)], withFunctions = false) {
  const sleeps = [], logs = [], calls = [];
  const c = vm.createContext({
    Logger: { log: value => logs.push(JSON.parse(value)) },
    Utilities: { sleep: ms => sleeps.push(ms) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'test-key' }) },
    UrlFetchApp: { fetch: (url, options) => { calls.push({ url, options }); return replies[Math.min(calls.length - 1, replies.length - 1)]; } }
  });
  for (const file of withFunctions ? ['1.Config.js', '3.Functions.js', '8.ReportFetch.js'] : ['8.ReportFetch.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, project, file), 'utf8'), c, { filename: project + '/' + file });
  }
  return { c, sleeps, logs, calls };
}

test('all six GAS projects ship the identical response cooldown helper', () => {
  const source = fs.readFileSync(path.join(root, projects[0], '8.ReportFetch.js'), 'utf8');
  for (const project of projects.slice(1)) assert.equal(fs.readFileSync(path.join(root, project, '8.ReportFetch.js'), 'utf8'), source);
});

test('a complete report returns immediately without sleeping', () => {
  const r = response(full), { c, sleeps, calls } = load('ar-ap', [r]);
  assert.equal(c.fetchReportResponseWithCooldown_(reportUrl, { method: 'get' }), r);
  assert.deepEqual(sleeps, []);
  assert.equal(calls.length, 1);
});

test('empty, truncated JSON and incomplete report recover using exactly 30/60/90 seconds', () => {
  const good = response(full);
  const { c, sleeps, calls, logs } = load('ar-ap', [response(empty), response('{"data":'), response({ data: { Header: {} } }), good]);
  assert.equal(c.fetchReportResponseWithCooldown_(reportUrl, { method: 'get' }), good);
  assert.deepEqual(sleeps, [30000, 60000, 90000]);
  assert.equal(calls.length, 4);
  assert.equal(logs.at(-1).outcome, 'recovered');
  assert.ok(logs.every(log => !JSON.stringify(log).includes('test-key')));
});

test('a valid empty report is accepted unchanged after the fourth response', () => {
  const last = response(empty), { c, sleeps, calls, logs } = load('ar-ap', [last]);
  assert.equal(c.fetchReportResponseWithCooldown_(reportUrl, {}), last);
  assert.deepEqual(sleeps, [30000, 60000, 90000]);
  assert.equal(calls.length, 4);
  assert.equal(logs.at(-1).outcome, 'accepted_empty');
});

test('explicit NoReportData is retried and then accepted even when Rows is omitted', () => {
  const payload = valid({}); delete payload.data.Rows;
  payload.data.Header.Option = [{ Name: 'NoReportData', Value: 'true' }];
  const r = response(payload), { c, calls } = load('ar-ap', [r]);
  assert.equal(c.fetchReportResponseWithCooldown_(reportUrl, {}), r);
  assert.equal(calls.length, 4);
});

test('HTTP 204 recovers on retry and is accepted as empty only after the last attempt', () => {
  const noContent = response('', 204), good = response(full);
  const recovered = load('ar-ap', [noContent, good]);
  assert.equal(recovered.c.fetchReportResponseWithCooldown_(reportUrl, {}), good);
  assert.deepEqual(recovered.sleeps, [30000]);
  assert.equal(recovered.logs.at(-1).outcome, 'recovered');

  const exhausted = load('ar-ap', [noContent]);
  assert.equal(exhausted.c.fetchReportResponseWithCooldown_(reportUrl, {}), noContent);
  assert.deepEqual(exhausted.sleeps, [30000, 60000, 90000]);
  assert.equal(exhausted.logs.at(-1).outcome, 'accepted_empty');
  const parsed = exhausted.c.parseReportFetchJson_(reportUrl, noContent);
  assert.equal(parsed.data.Header.Option[0].Value, 'true');
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.data.Rows)), {});
});

test('report consumers handle an exhausted 204 without parsing an absent body', () => {
  for (const project of ['ar-ap', 'balance-sheet', 'journal-entries', 'profit-and-loss']) {
    const { c, sleeps } = load(project, [response('', 204)], true);
    const fn = project === 'profit-and-loss' ? 'fetchPnlJsonOrThrow_' :
      project === 'journal-entries' ? 'fetchJsonOrThrow_' : 'fetchJsonResponse_';
    const result = c[fn](reportUrl, 'empty report');
    const payload = ['ar-ap', 'balance-sheet'].includes(project) ? result.json : result;
    assert.equal(payload.data.Header.Option[0].Value, 'true', project);
    assert.deepEqual(sleeps, [30000, 60000, 90000], project);
    if (result.parseError !== undefined) assert.equal(result.parseError, null, project);
  }
});

test('synthetic empty P&L and Journal metadata follows the requested report', () => {
  const noContent = response('', 204), { c } = load();
  const pnl = c.parseReportFetchJson_(
    'https://gateway.example/qbo/client-1/reports/profit-and-loss?start_date=2026-12-01&end_date=2026-12-04&accounting_method=Accrual&summarize_column_by=Class',
    noContent);
  assert.equal(pnl.data.Header.SummarizeColumnsBy, 'Classes');
  assert.equal(pnl.data.Header.StartPeriod, '2026-12-01');
  assert.equal(pnl.data.Columns.Column[0].ColType, 'Account');
  const journal = c.parseReportFetchJson_(reportUrl, noContent);
  assert.equal(journal.data.Header.ReportName, 'JournalReport');
  assert.equal(journal.data.Columns.Column.length, 8);
});

test('AR/AP direct batch accepts an exhausted 204 as an empty report', () => {
  const { c, sleeps } = load('ar-ap', [], true);
  c.UrlFetchApp.fetchAll = () => [response('', 204)];
  const result = c.fetchAgingReportBatch_([{
    url: 'https://gateway.example/qbo/client-1/reports/customer-balance-detailed?report_date=2026-12-04',
    clientId: 'client-1', reportKind: 'customer', sheetName: 'punch'
  }]);
  assert.equal(result[0].success, true);
  assert.equal(result[0].status, 204);
  assert.equal(result[0].payload.data.Header.ReportDate, '2026-12-04');
  assert.deepEqual(sleeps, [30000, 60000, 90000]);
});

for (const [name, payload] of [['empty body', ''], ['truncated JSON', '{"data":'], ['missing report structure', {}], ['malformed nested rows', valid({ Row: [{ Rows: { Row: 'broken' } }] })]]) {
  test(name + ' remains an explicit error after exactly four attempts', () => {
    const { c, sleeps, calls, logs } = load('ar-ap', [response(payload)]);
    assert.throws(() => c.fetchReportResponseWithCooldown_(reportUrl, {}), error => error.reportResponseCooldownExhausted === true);
    assert.equal(calls.length, 4);
    assert.deepEqual(sleeps, [30000, 60000, 90000]);
    assert.equal(logs.at(-1).outcome, 'incomplete_response');
  });
}

for (const kind of ['invoices', 'payments']) {
  test(kind + ' retries an empty first page but accepts a terminal empty pagination page', () => {
    const url = 'https://gateway.example/qbo/client/' + kind;
    const { c, calls, sleeps } = load('ar-ap', [response({ items: [], next_startposition: null })]);
    c.fetchReportResponseWithCooldown_(url + '?startposition=1', {});
    assert.equal(calls.length, 4);
    assert.deepEqual(sleeps, [30000, 60000, 90000]);
    c.fetchReportResponseWithCooldown_(url + '?startposition=1001', {});
    assert.equal(calls.length, 5);
    assert.equal(sleeps.length, 3);
  });
  test(kind + ' retries an incomplete pagination response without skipping its page', () => {
    const url = 'https://gateway.example/qbo/client/' + kind + '?startposition=1001';
    const { c, calls, sleeps } = load('ar-ap', [response({}), response({ items: [{ Id: '1' }] })]);
    c.fetchReportResponseWithCooldown_(url, {});
    assert.deepEqual(calls.map(call => call.url), [url, url]);
    assert.deepEqual(sleeps, [30000]);
  });
}

test('HTTP errors retain their existing caller policy without empty-report cooldowns', () => {
  for (const status of [401, 403, 404, 429, 500]) {
    const r = response('', status), { c, sleeps, calls } = load('ar-ap', [r]);
    assert.equal(c.fetchReportResponseWithCooldown_(reportUrl, {}), r);
    assert.equal(calls.length, 1); assert.deepEqual(sleeps, []);
  }
});

test('non-report requests do not acquire new retries', () => {
  const { c, sleeps, calls } = load('ar-ap', [response({})]);
  c.fetchReportResponseWithCooldown_('https://gateway.example/clients', {});
  assert.equal(calls.length, 1); assert.deepEqual(sleeps, []);
});

test('batch cooldown retries only affected requests and preserves successful siblings', () => {
  const { c, sleeps } = load();
  const a = reportUrl.replace('client-1', 'a'), b = reportUrl.replace('client-1', 'b'), good = response(full);
  const batches = [];
  c.UrlFetchApp.fetchAll = requests => {
    batches.push(Array.from(requests, request => request.url));
    if (batches.length === 1) return [response(empty), response('{'), good];
    return requests.map(request => request.url === a ? good : response('{'));
  };
  const result = c.fetchReportBatchWithCooldown_([{ url: a }, { url: b }, { url: reportUrl }]);
  assert.equal(result[0], good); assert.equal(result[2], good);
  assert.equal(result[1].reportResponseCooldownError, 'invalid_json');
  assert.deepEqual(batches, [[a, b, reportUrl], [a, b], [b], [b]]);
  assert.deepEqual(sleeps, [30000, 60000, 90000]);
});

test('AR/AP direct-export batch does not multiply exhausted cooldown attempts', () => {
  const { c, sleeps } = load('ar-ap', [], true);
  let batches = 0;
  c.UrlFetchApp.fetchAll = () => { batches++; return [response('{')]; };
  const result = c.fetchAgingReportBatch_([{ url: reportUrl, clientId: 'client-1', reportKind: 'customer' }]);
  assert.equal(batches, 4);
  assert.deepEqual(sleeps, [30000, 60000, 90000]);
  assert.equal(result[0].success, false);
  assert.equal(result[0].cooldownExhausted, true);
});

for (const project of projects) {
  test(project + ' production HTTP entry point actually applies the cooldown', () => {
    const isItems = ['invoices', 'payments'].includes(project);
    const url = isItems ? 'https://gateway.example/qbo/client/' + project : reportUrl;
    const good = response(isItems ? { items: [{ Id: '1' }] } : full);
    const { c, sleeps, calls } = load(project, [response(''), good], true);
    const fn = project === 'profit-and-loss' ? 'fetchPnlJsonOrThrow_' :
      ['ar-ap', 'balance-sheet', 'invoices'].includes(project) ? 'fetchJsonResponse_' : 'fetchJsonOrThrow_';
    const result = c[fn](url, 'test report');
    assert.deepEqual(sleeps, [30000]);
    assert.equal(calls.length, 2);
    assert.ok(result && !result.error);
  });
}
