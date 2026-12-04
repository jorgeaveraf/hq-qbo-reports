const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadAgingContext() {
  const context = vm.createContext({});
  const projectDir = path.resolve(__dirname, '..');

  ['1.Config.js', '2.Menu.js', '3.Functions.js', '5.Deployment.js', '8.ReportFetch.js'].forEach(fileName => {
    const source = fs.readFileSync(path.join(projectDir, fileName), 'utf8');
    vm.runInContext(source, context, { filename: fileName });
  });

  context.Logger = { log: () => {} };
  context.Utilities = {
    formatDate: date => date.toISOString().slice(0, 10)
  };
  return context;
}

function installFunction(context, name, implementation) {
  context.__testImplementation = implementation;
  vm.runInContext(`${name} = __testImplementation`, context);
  delete context.__testImplementation;
}

function createSheet(name, hidden = false) {
  return {
    name,
    hidden,
    headers: null,
    isSheetHidden() {
      return this.hidden;
    },
    showSheet() {
      this.hidden = false;
    },
    getRange() {
      return {
        setValues: values => {
          this.headers = values;
        }
      };
    }
  };
}

test('the deployment pipeline provisions and exports sheets around BigQuery', () => {
  const context = loadAgingContext();
  const state = {
    stages: {
      output_sheets: { status: 'pending' },
      bigquery: { status: 'pending' },
      output_sheet_export: { status: 'pending' },
      data_source_sheets: { status: 'pending' },
      extracts: { status: 'pending' }
    }
  };

  assert.equal(context.getNextAgingDeploymentStage_(state), 'output_sheets');
  state.stages.output_sheets.status = 'completed';
  assert.equal(context.getNextAgingDeploymentStage_(state), 'bigquery');
  state.stages.bigquery.status = 'completed';
  assert.equal(context.getNextAgingDeploymentStage_(state), 'output_sheet_export');
});

test('mart replaces only the loaded client and marks latest rows in the same table', () => {
  const context = loadAgingContext();
  const sync = context.buildAgingMartClientSyncQuery_('2026-11-08', 'client-1');
  assert.match(sync, /BEGIN TRANSACTION;/);
  assert.match(sync, /DELETE FROM `qbo-gateway-reporting\.mart\.mart_aging`/);
  assert.match(sync, /INSERT INTO `qbo-gateway-reporting\.mart\.mart_aging`/);
  assert.match(sync, /FROM `qbo-gateway-reporting\.raw\.aging_snapshots`/);
  assert.match(sync, /snapshot_date = DATE '2026-11-08' AND client_id = 'client-1'/);
  assert.match(sync, /COMMIT TRANSACTION;/);

  const latest = context.buildAgingMartLatestRefreshQuery_();
  assert.match(latest, /UPDATE `qbo-gateway-reporting\.mart\.mart_aging` AS target/);
  assert.match(latest, /MAX\(snapshot_date\)/);
  assert.match(latest, /SET IsLatest =/);
  assert.doesNotMatch(latest, /CREATE OR REPLACE TABLE/);
});

test('sheet provisioning creates missing sheets, adds headers, and shows hidden sheets', () => {
  const context = loadAgingContext();
  const hidden = createSheet('hidden_alias', true);
  const sheets = { hidden_alias: hidden };
  const spreadsheet = {
    getSheetByName: name => sheets[name] || null,
    insertSheet: name => {
      sheets[name] = createSheet(name);
      return sheets[name];
    }
  };
  const selection = {
    source: 'test',
    configuration: {
      report_key: 'aging',
      configuration_version: 1,
      configuration_hash: 'hash',
      published_at: '2026-09-01T00:00:00.000Z',
      entities: [{}, {}]
    },
    clientsById: {
      one: { outputSheetName: 'new_alias' },
      two: { outputSheetName: 'hidden_alias' },
      three: { outputSheetName: 'new_alias' }
    }
  };

  installFunction(context, 'resolveAgingDeploymentSelection_', () => selection);
  installFunction(context, 'getTargetSpreadsheet_', () => spreadsheet);

  const result = context.executeAgingOutputSheetsProvisionStage_({});

  assert.equal(result.status, 'passed');
  assert.equal(result.sheetCount, 2);
  assert.equal(result.createdSheetCount, 1);
  assert.equal(result.shownSheetCount, 1);
  assert.equal(hidden.hidden, false);
  assert.equal(sheets.new_alias.headers[0].length, 13);
});

test('sheet export groups the verified BigQuery snapshot by output alias', () => {
  const context = loadAgingContext();
  const selection = {
    source: 'test',
    configuration: {
      report_key: 'aging',
      configuration_version: 1,
      configuration_hash: 'hash',
      published_at: '2026-09-01T00:00:00.000Z',
      entities: [{}]
    },
    clientsById: {
      client_a: { outputSheetName: 'constellation' },
      client_b: { outputSheetName: 'constellation' },
      client_c: { outputSheetName: 'empty_alias' }
    }
  };
  const writes = {};

  installFunction(context, 'resolveAgingDeploymentSelection_', () => selection);
  installFunction(context, 'queryAgingSnapshotExportRows_', () => ({
    rows: [
      {
        clientId: 'client_a',
        exportRow: ['AR', 'constellation_a', '2026-09-01', 'Current', 'A', '', 'Invoice', '', '', 0, 10, 'USD', 'QBO']
      },
      {
        clientId: 'client_b',
        exportRow: ['AP', 'constellation_b', '2026-09-01', '1–30', 'B', '', 'Bill', '', '', 1, 20, 'USD', 'QBO']
      }
    ]
  }));
  installFunction(context, 'writeOutputSheet_', (rows, sheetName) => {
    writes[sheetName] = rows.map(row => [...row]);
  });
  installFunction(context, 'getTargetSpreadsheet_', () => ({}));

  const result = context.executeAgingOutputSheetExportStage_({
    range: { snapshotDate: '2026-09-01' },
    stages: { bigquery: { status: 'completed', result: { rowCount: 2 } } }
  });

  assert.equal(result.status, 'passed');
  assert.equal(result.rowCount, 2);
  assert.equal(result.reportRowCounts.AR, 1);
  assert.equal(result.reportRowCounts.AP, 1);
  assert.equal(writes.constellation.length, 2);
  assert.equal(writes.empty_alias.length, 0);
});

test('sheet export fails closed when the BigQuery row count changes', () => {
  const context = loadAgingContext();
  const selection = {
    clientsById: { client_a: { outputSheetName: 'constellation' } },
    configuration: { entities: [] }
  };

  installFunction(context, 'resolveAgingDeploymentSelection_', () => selection);
  installFunction(context, 'queryAgingSnapshotExportRows_', () => ({ rows: [] }));

  assert.throws(
    () => context.executeAgingOutputSheetExportStage_({
      range: { snapshotDate: '2026-09-01' },
      stages: { bigquery: { status: 'completed', result: { rowCount: 1 } } }
    }),
    /row count does not match/
  );
});

test('BigQuery sheet export reads every result page and maps nullable fields', () => {
  const context = loadAgingContext();
  const apiCalls = [];
  const row = values => ({ f: values.map(value => ({ v: value })) });
  const firstRow = row([
    'AR', 'constellation', '2026-09-01', 'Current', 'Customer A', null,
    'Invoice', null, '2026-09-10', null, '10.50', 'USD', 'QBO', 'client_a'
  ]);
  const secondRow = row([
    'AP', 'constellation', '2026-09-01', '1–30', 'Vendor B', 'B-1',
    'Bill', '2026-08-01', '2026-08-15', '17', '20', 'USD', 'QBO', 'client_a'
  ]);

  context.BigQuery = {
    Jobs: {
      query: request => {
        apiCalls.push({ type: 'query', request });
        return {
          jobReference: { jobId: 'job-1' },
          jobComplete: true,
          rows: [firstRow],
          pageToken: 'next-page'
        };
      },
      getQueryResults: (projectId, jobId, options) => {
        apiCalls.push({ type: 'page', projectId, jobId, options });
        return { jobComplete: true, rows: [secondRow] };
      }
    }
  };
  context.Utilities = { sleep: () => {} };

  const result = context.queryAgingSnapshotExportRows_('2026-09-01');

  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].clientId, 'client_a');
  assert.equal(result.rows[0].exportRow[5], '');
  assert.equal(result.rows[0].exportRow[7], '');
  assert.equal(result.rows[0].exportRow[9], '');
  assert.equal(result.rows[0].exportRow[10], 10.5);
  assert.equal(result.rows[1].exportRow[9], 17);
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].options.pageToken, 'next-page');
});

test('direct export fetches reports in bounded concurrent batches', () => {
  const context = loadAgingContext();
  const batchSizes = [];
  const selection = {
    clientsById: {
      a: { id: 'a', outputSheetName: 'alpha' },
      b: { id: 'b', outputSheetName: 'beta' },
      c: { id: 'c', outputSheetName: 'gamma' },
      d: { id: 'd', outputSheetName: 'delta' }
    }
  };

  installFunction(context, 'getAgingQboApiKey_', () => 'test-key');
  installFunction(context, 'extractAsOfDate_', () => '2026-09-01');
  installFunction(context, 'flattenReport_', payload => [payload]);
  installFunction(context, 'mapToExportRows_', (rows, client, reportKind) => [[
    reportKind === 'customer' ? 'AR' : 'AP',
    client.outputSheetName,
    '2026-09-01',
    'Current',
    client.id,
    '',
    reportKind,
    '',
    '',
    0,
    1,
    'USD',
    'QBO'
  ]]);

  context.Utilities = { sleep: () => {} };
  context.UrlFetchApp = {
    fetchAll: requests => {
      batchSizes.push(requests.length);
      return requests.map(request => ({
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({ url: request.url, data: {
          Header: { ReportName: 'BalanceDetail' },
          Columns: { Column: [{ ColTitle: 'Amount' }] },
          Rows: { Row: [{ ColData: [{ value: '1' }] }] }
        } })
      }));
    }
  };

  const result = context.fetchAgingDirectExport_(selection);

  assert.deepEqual(batchSizes, [6, 2]);
  assert.equal(result.requestCount, 8);
  assert.equal(result.batchCount, 2);
  assert.equal(result.failedReportCount, 0);
  assert.equal(result.sheets.length, 4);
  result.sheets.forEach(sheet => {
    assert.equal(sheet.status, 'fresh_qbo');
    assert.equal(sheet.expectedReportCount, 2);
    assert.equal(sheet.successfulReportCount, 2);
    assert.equal(sheet.rows.length, 2);
  });
});

test('a failed report affects only its output entity', () => {
  const context = loadAgingContext();
  const selection = {
    clientsById: {
      a: { id: 'a', outputSheetName: 'alpha' },
      b: { id: 'b', outputSheetName: 'beta' }
    }
  };

  installFunction(context, 'fetchAgingReportBatch_', requests => requests.map(request => ({
    ...request,
    success: !(request.clientId === 'a' && request.reportKind === 'vendor'),
    status: request.clientId === 'a' && request.reportKind === 'vendor' ? 503 : 200,
    attempts: 2,
    payload: {},
    error: request.clientId === 'a' && request.reportKind === 'vendor'
      ? 'Gateway returned HTTP 503'
      : null
  })));
  installFunction(context, 'extractAsOfDate_', () => '2026-09-01');
  installFunction(context, 'flattenReport_', () => [{}]);
  installFunction(context, 'mapToExportRows_', (rows, client, reportKind) => [[
    reportKind === 'customer' ? 'AR' : 'AP', client.outputSheetName
  ]]);

  const result = context.fetchAgingDirectExport_(selection);
  const alpha = result.sheets.find(sheet => sheet.sheetName === 'alpha');
  const beta = result.sheets.find(sheet => sheet.sheetName === 'beta');

  assert.equal(alpha.status, 'incomplete_qbo');
  assert.equal(alpha.failures.length, 1);
  assert.equal(beta.status, 'fresh_qbo');
  assert.equal(beta.rows.length, 2);
  assert.equal(result.failedReportCount, 1);
});

test('transient gateway failures retry only the affected reports', () => {
  const context = loadAgingContext();
  const callUrls = [];
  let callNumber = 0;
  const requests = [
    { clientId: 'a', client: {}, sheetName: 'alpha', reportKind: 'customer', url: 'customer-url' },
    { clientId: 'a', client: {}, sheetName: 'alpha', reportKind: 'vendor', url: 'vendor-url' }
  ];

  installFunction(context, 'getAgingQboApiKey_', () => 'test-key');
  context.Utilities = { sleep: () => {} };
  context.UrlFetchApp = {
    fetchAll: batch => {
      callUrls.push(batch.map(request => request.url));
      callNumber++;
      return batch.map(request => ({
        getResponseCode: () => callNumber === 1 && request.url === 'vendor-url' ? 503 : 200,
        getContentText: () => callNumber === 1 && request.url === 'vendor-url'
          ? JSON.stringify({ error: 'temporary' })
          : JSON.stringify({ ok: true })
      }));
    }
  };

  const results = context.fetchAgingReportBatch_(requests);

  assert.deepEqual(JSON.parse(JSON.stringify(callUrls)), [
    ['customer-url', 'vendor-url'],
    ['vendor-url']
  ]);
  assert.equal(results.length, 2);
  assert.equal(results.every(result => result.success), true);
  assert.equal(results.find(result => result.reportKind === 'customer').attempts, 1);
  assert.equal(results.find(result => result.reportKind === 'vendor').attempts, 2);
});

test('snapshot fails closed before replacement when either AR or AP cannot be fetched', () => {
  const context = loadAgingContext();
  let fetchCount = 0;
  let deleteStarted = false;
  installFunction(context, 'fetchReport_', () => {
    fetchCount++;
    if (fetchCount === 2) throw new Error('AR/AP gateway returned HTTP 503');
    return { data: { Header: { ReportDate: '2026-09-20' }, Rows: { Row: [] } } };
  });
  installFunction(context, 'ensureAgingBigQueryQueryJob_', () => {
    deleteStarted = true;
    return { done: true };
  });

  assert.throws(
    () => context.processAgingBigQueryCheckpointClient_({
      clients: [{ id: 'client-a', name: 'Client A', entity: 'client_a' }],
      next_client_index: 0, current_client: null,
      range: { snapshotDate: '2026-09-20', snapshotWeek: '2026-09-14' },
      loaded_at: '2026-09-21T00:00:00.000Z'
    }, Date.now()),
    /HTTP 503/
  );
  assert.equal(deleteStarted, false);
});

test('a successful 200 report with no rows is a valid zero balance', () => {
  const context = loadAgingContext();
  installFunction(context, 'fetchReport_', () => ({
    data: { Header: { ReportDate: '2026-09-20' }, Rows: { Row: [] } }
  }));

  const snapshot = context.buildAgingClientSnapshot_(
    { id: 'client-a', name: 'Client A', entity: 'client_a' },
    { snapshotDate: '2026-09-20', snapshotWeek: '2026-09-14' },
    '2026-09-21T00:00:00.000Z'
  );

  assert.equal(snapshot.rowCount, 0);
  assert.equal(snapshot.reportReconciliation.AR.sourceOpenAmountCents, 0);
  assert.equal(snapshot.reportReconciliation.AP.sourceOpenAmountCents, 0);
});

test('Punch customer empty after cooldown fails while another entity may be empty', () => {
  const context = loadAgingContext();
  installFunction(context, 'fetchJsonResponse_', () => ({
    status: 204, body: '', json: { data: { Rows: {} } },
    parseError: null, emptyAfterCooldown: true
  }));
  assert.throws(
    () => context.fetchReport_('rotated-id', 'customer', '2026-12-06', { entityAlias: 'punch' }),
    /Punch customer-balance-detailed remained empty/
  );
  assert.ok(context.fetchReport_('other-id', 'customer', '2026-12-06',
    { entityAlias: 'nova_farms' }));
  assert.ok(context.fetchReport_('rotated-id', 'vendor', '2026-12-06',
    { entityAlias: 'punch' }));
});

test('direct export classifies only Punch customer persistent empty as failure', () => {
  const context = loadAgingContext();
  const response = {
    getResponseCode: () => 204,
    getContentText: () => ''
  };
  const request = {
    clientId: 'rotated-id', client: { entityAlias: 'punch' },
    sheetName: 'punch', reportKind: 'customer',
    url: 'https://gateway/qbo/rotated-id/reports/customer-balance-detailed?report_date=2026-12-06'
  };
  const failed = context.parseAgingReportHttpResponse_(request, response, 1);
  assert.equal(failed.success, false);
  assert.equal(failed.cooldownExhausted, true);
  assert.equal(context.compactAgingReportFailure_(failed).persistentPunchEmpty, true);
  const vendor = context.parseAgingReportHttpResponse_({ ...request,
    reportKind: 'vendor', url: request.url.replace('customer-', 'vendor-') }, response, 1);
  assert.equal(vendor.success, true);
});

test('Punch weekly snapshot stages rows before one atomic replacement and does not refetch on resume', () => {
  const context = loadAgingContext();
  const checkpoint = {
    operation_id: 'operation-1', range: { snapshotDate: '2026-12-06' },
    loaded_at: '2026-12-07T00:00:00Z', current_client: {}
  };
  const client = { id: 'rotated-id', entityAlias: 'punch', entity: 'punch_edibles_california' };
  const current = { generation: 0, row_count: 1, load_job_id: null,
    mart_sync_job_id: null, delete_job_id: null };
  checkpoint.current_client = current;
  let staged = false;
  let replaced = false;
  let refetched = false;
  installFunction(context, 'persistAgingBigQueryCheckpoint_', () => {});
  installFunction(context, 'buildAgingBigQueryJobId_', (_op, _date, kind) => kind);
  installFunction(context, 'getAgingBigQueryJobIfExists_', () => staged ? { jobReference: {} } : null);
  installFunction(context, 'buildAgingClientSnapshot_', () => { refetched = true; throw new Error('unexpected refetch'); });
  installFunction(context, 'ensureAgingBigQueryLoadJob_', (_job, _date, rows, table) => {
    assert.match(table, /^aging_stage_/);
    if (!staged) assert.equal(rows.length, 1);
    staged = true;
    return { done: false };
  });
  const first = context.processAgingPunchStagedClient_(checkpoint, client, current, { rows: [{}] });
  assert.equal(first.reason, 'punch_stage_load_pending');
  installFunction(context, 'ensureAgingBigQueryLoadJob_', () => ({ done: true, outputRows: 1 }));
  installFunction(context, 'ensureAgingBigQueryQueryJob_', (_job, query) => {
    assert.match(query, /BEGIN TRANSACTION;/);
    assert.match(query, /entity = 'punch_edibles_california'/);
    assert.match(query, /INSERT INTO `qbo-gateway-reporting\.raw\.aging_snapshots`/);
    assert.match(query, /INSERT INTO `qbo-gateway-reporting\.mart\.mart_aging`/);
    assert.match(query, /FROM `qbo-gateway-reporting\.raw\.aging_stage_/);
    assert.match(query, /COMMIT TRANSACTION;/);
    replaced = true;
    return { done: true };
  });
  context.BigQuery = { Tables: { remove: () => {} } };
  assert.equal(context.processAgingPunchStagedClient_(checkpoint, client, current, null).done, true);
  assert.equal(refetched, false);
  assert.equal(replaced, true);
});

test('failed Punch keeps old rotated-ID rows until its staged replacement succeeds', () => {
  const context = loadAgingContext();
  const checkpoint = {
    clients: [{ id: 'new-id', entity: 'punch_edibles_california', entityAlias: 'punch' }],
    client_failures: [{ clientId: 'new-id' }]
  };
  const preserved = context.getAgingFailedPunchEntities_(checkpoint);
  assert.deepEqual(JSON.parse(JSON.stringify(preserved)), ['punch_edibles_california']);
  const cleanup = context.buildAgingStaleClientsDeleteQuery_('2026-12-06', ['new-id'], preserved);
  assert.match(cleanup, /entity NOT IN \('punch_edibles_california'\)/);
  const replace = context.buildAgingPunchStagedReplaceQuery_(
    '2026-12-06', 'new-id', 'punch_edibles_california', 'stage_test');
  assert.match(replace, /DELETE FROM `qbo-gateway-reporting\.raw\.aging_snapshots` WHERE snapshot_date = DATE '2026-12-06' AND entity = 'punch_edibles_california'/);
  assert.match(replace, /SELECT .* FROM `qbo-gateway-reporting\.raw\.stage_test` WHERE snapshot_date = DATE '2026-12-06' AND client_id = 'new-id'/);
});

test('Punch staging load creates its own table and never appends to the live partition', () => {
  const context = loadAgingContext();
  let inserted = null;
  installFunction(context, 'getAgingBigQueryJobIfExists_', () => null);
  installFunction(context, 'waitForAgingBigQueryJobOrYield_', () => ({
    done: true, job: { statistics: { load: { outputRows: '0' } } }
  }));
  installFunction(context, 'validateAgingBigQueryRow_', () => {});
  context.Utilities.newBlob = text => ({ getBytes: () => Array.from(Buffer.from(text)) });
  context.BigQuery = { Jobs: { insert: config => {
    inserted = config;
    return { jobReference: { projectId: 'qbo-gateway-reporting', jobId: 'stage-job' } };
  } } };
  context.ensureAgingBigQueryLoadJob_('stage-job', '2026-12-06', [], 'aging_stage_test');
  assert.equal(inserted.configuration.load.destinationTable.tableId, 'aging_stage_test');
  assert.equal(inserted.configuration.load.createDisposition, 'CREATE_IF_NEEDED');
  assert.equal(inserted.configuration.load.writeDisposition, 'WRITE_TRUNCATE');
  assert.ok(inserted.configuration.load.schema.fields.length > 0);
});

test('Punch second fetch failure releases its checkpoint before any live-table write', () => {
  const context = loadAgingContext();
  const current = { generation: 0, row_count: 1, load_job_id: null,
    mart_sync_job_id: null, delete_job_id: null };
  const checkpoint = {
    operation_id: 'operation-1', range: { snapshotDate: '2026-12-06' },
    loaded_at: '2026-12-07T00:00:00Z', current_client: current
  };
  installFunction(context, 'persistAgingBigQueryCheckpoint_', () => {});
  installFunction(context, 'buildAgingBigQueryJobId_', () => 'stage-job');
  installFunction(context, 'getAgingBigQueryJobIfExists_', () => null);
  installFunction(context, 'buildAgingClientSnapshot_', () => {
    throw new Error('Punch customer-balance-detailed remained empty');
  });
  installFunction(context, 'ensureAgingBigQueryLoadJob_', () => {
    throw new Error('live-table write should not occur');
  });
  assert.throws(() => context.processAgingPunchStagedClient_(checkpoint,
    { id: 'new-id', entityAlias: 'punch' }, current, null), /remained empty/);
  assert.equal(checkpoint.current_client, null);
});

test('QBO source totals must match normalized AR/AP rows', () => {
  const context = loadAgingContext();
  const payload = {
    data: {
      Columns: { Column: [
        { ColTitle: 'Date' }, { ColTitle: 'Transaction Type' }, { ColTitle: 'Num' },
        { ColTitle: 'Due Date' }, { ColTitle: 'Amount' }, { ColTitle: 'Open Balance' }
      ] },
      Rows: { Row: [{
        Summary: { ColData: [
          { value: 'TOTAL' }, { value: '' }, { value: '' },
          { value: '' }, { value: '' }, { value: '100.00' }
        ] }
      }] }
    }
  };
  const rows = [
    ['AR', 'client_a', '2026-09-20', 'Current', 'A', '', 'Invoice', '', '', 0, 125.50, 'USD', 'QBO'],
    ['AR', 'client_a', '2026-09-20', 'Current', 'B', '', 'Credit Memo', '', '', 0, -25.50, 'USD', 'QBO']
  ];

  assert.equal(
    context.reconcileAgingReportTotal_(payload, rows, 'client-a', 'customer', '2026-09-20').status,
    'passed'
  );
  assert.throws(
    () => context.reconcileAgingReportTotal_(payload, rows.slice(0, 1), 'client-a', 'customer', '2026-09-20'),
    /source total mismatch/
  );
});

test('completed BigQuery fallback is grouped by entity and validated by row count', () => {
  const context = loadAgingContext();
  const selection = {
    configuration: { configuration_version: 26, configuration_hash: 'hash-26' },
    clientsById: {
      a: { outputSheetName: 'alpha' },
      b: { outputSheetName: 'beta' }
    }
  };
  const state = {
    status: 'completed',
    pipeline_version: 2,
    configuration_version: 26,
    configuration_hash: 'hash-26',
    range: { snapshotDate: '2026-09-01' },
    stages: {
      bigquery: { status: 'completed', result: { rowCount: 2 } },
      output_sheet_export: { status: 'completed' }
    }
  };

  installFunction(context, 'queryAgingSnapshotExportRows_', () => ({
    rows: [
      { clientId: 'a', exportRow: ['AR', 'alpha'] },
      { clientId: 'b', exportRow: ['AP', 'beta'] }
    ]
  }));

  const fallback = context.loadAgingCompletedSnapshotFallback_(selection, state);

  assert.equal(fallback.available, true);
  assert.equal(fallback.snapshotDate, '2026-09-01');
  assert.equal(fallback.rowsBySheet.alpha.length, 1);
  assert.equal(fallback.rowsBySheet.beta.length, 1);
});

test('fallback preserves a sheet that is already from the same snapshot date', () => {
  const context = loadAgingContext();
  const spreadsheet = {
    getSheetByName: () => ({
      getLastRow: () => 2,
      getRange: () => ({ getDisplayValues: () => [['2026-09-01']] })
    })
  };

  const decision = context.chooseAgingSheetFallback_(spreadsheet, 'alpha', {
    available: true,
    snapshotDate: '2026-09-01',
    rowsBySheet: { alpha: [['AR', 'alpha']] }
  });

  assert.equal(decision.source, 'preserved');
  assert.equal(decision.reason, 'existing_sheet_is_same_or_newer_than_snapshot');
});

test('scheduled export delegates when the configuration deployment is active', () => {
  const context = loadAgingContext();
  let released = false;
  context.LockService = {
    getScriptLock: () => ({
      tryLock: () => true,
      releaseLock: () => { released = true; }
    })
  };
  installFunction(context, 'readAgingDeploymentState_', () => ({
    status: 'processing',
    operation_id: 'operation-1',
    current_stage: 'bigquery'
  }));
  installFunction(context, 'resolveAgingEntitySelection_', () => {
    throw new Error('selection must not run while deployment is active');
  });

  const result = context.updateAgingExport();

  assert.equal(result.status, 'delegated_to_configuration_deployment');
  assert.equal(result.currentStage, 'bigquery');
  assert.equal(released, true);
});

test('direct Aging export scopes requests and writes by alias while preserving all-client defaults', () => {
  const context = loadAgingContext();
  const selection = {
    source: 'test',
    configuration: {
      report_key: 'aging', configuration_version: 1, configuration_hash: 'hash',
      published_at: '2026-09-01T00:00:00.000Z', entities: [{}, {}, {}]
    },
    clientsById: {
      a: { id: 'a', outputSheetName: 'botanical' },
      b: { id: 'b', outputSheetName: 'botanical' },
      c: { id: 'c', outputSheetName: 'nova_farms' },
      d: { id: 'd', outputSheetName: 'constellation' }
    }
  };
  const requests = [];
  const writes = [];
  let released = 0;
  context.LockService = { getScriptLock: () => ({
    tryLock: () => true,
    releaseLock: () => { released++; }
  }) };
  installFunction(context, 'readAgingDeploymentState_', () => null);
  installFunction(context, 'resolveAgingEntitySelection_', () => selection);
  installFunction(context, 'fetchAgingDirectExport_', scoped => {
    const ids = Object.keys(scoped.clientsById).sort();
    requests.push(ids);
    return {
      requestCount: ids.length * 2, batchCount: 1, failedReportCount: 0, durationMs: 1,
      sheets: context.getAgingOutputSheetNames_(scoped).map(sheetName => ({
        sheetName, status: 'fresh_qbo', rows: [[sheetName]], failures: []
      }))
    };
  });
  installFunction(context, 'getTargetSpreadsheet_', () => ({}));
  installFunction(context, 'writeOutputSheet_', (rows, name) => writes.push(name));

  const one = context.updateAgingExport(' BOTANICAL ');
  assert.deepEqual(requests.pop(), ['a', 'b']);
  assert.deepEqual(writes.splice(0), ['botanical']);
  assert.equal(one.clientCount, 2);
  assert.equal(one.gateway.requestCount, 4);
  assert.deepEqual([...one.requestedEntities], ['botanical']);

  const several = context.updateAgingExport(['nova_farms', 'botanical', 'botanical']);
  assert.deepEqual(requests.pop(), ['a', 'b', 'c']);
  assert.deepEqual(writes.splice(0), ['botanical', 'nova_farms']);
  assert.deepEqual([...several.requestedEntities], ['nova_farms', 'botanical']);

  for (const argument of [undefined, 'all', { triggerUid: 'clock-trigger-1' }]) {
    const result = context.updateAgingExport(argument);
    assert.deepEqual(requests.pop(), ['a', 'b', 'c', 'd']);
    assert.deepEqual(writes.splice(0), ['botanical', 'constellation', 'nova_farms']);
    assert.equal(result.requestedEntities, 'all');
  }
  assert.equal(released, 5);
});

test('invalid Aging export scope rejects before report requests or sheet writes', () => {
  const context = loadAgingContext();
  let requests = 0;
  let writes = 0;
  let released = false;
  context.LockService = { getScriptLock: () => ({
    tryLock: () => true,
    releaseLock: () => { released = true; }
  }) };
  installFunction(context, 'readAgingDeploymentState_', () => null);
  installFunction(context, 'resolveAgingEntitySelection_', () => ({
    clientsById: { a: { outputSheetName: 'botanical' } }
  }));
  installFunction(context, 'fetchAgingDirectExport_', () => { requests++; });
  installFunction(context, 'writeOutputSheet_', () => { writes++; });

  for (const invalid of ['', 'unknown', ['all', 'botanical'], [], ['botanical', '']]) {
    assert.throws(() => context.updateAgingExport(invalid));
  }
  assert.equal(requests, 0);
  assert.equal(writes, 0);
  assert.equal(released, true);
});

test('Aging multi-entity menu opens a checkbox dialog and submits selected aliases', () => {
  const context = loadAgingContext();
  const calls = [];
  const html = {
    setWidth: width => { calls.push(['width', width]); return html; },
    setHeight: height => { calls.push(['height', height]); return html; }
  };
  context.HtmlService = { createHtmlOutputFromFile: name => {
    calls.push(['file', name]);
    return html;
  } };
  context.SpreadsheetApp = { getUi: () => ({
    showModalDialog: (output, title) => calls.push(['dialog', output, title])
  }) };
  installFunction(context, 'resolveAgingEntitySelection_', () => ({
    clientsById: {
      a: { outputSheetName: 'botanical' },
      b: { outputSheetName: 'nova_farms' },
      c: { outputSheetName: 'botanical' },
      d: { outputSheetName: 'constellation' },
      e: { outputSheetName: 'demo' }
    }
  }));
  installFunction(context, 'updateAgingExport', aliases => { calls.push(['export', aliases]); return { status: 'passed' }; });

  context.showAgingEntityPicker();
  assert.deepEqual(calls.slice(0, 3), [['file', 'AgingEntityPicker'], ['width', 420], ['height', 510]]);
  assert.deepEqual(calls[3], ['dialog', html, 'Update Aging Export']);
  assert.deepEqual([...context.getAgingEntityPickerOptions()], ['botanical', 'nova_farms']);
  assert.throws(() => context.runSelectedAgingExport('botanical'), /Select one or more entities/);
  context.runSelectedAgingExport(['botanical', 'nova_farms']);
  assert.deepEqual(calls[4], ['export', ['botanical', 'nova_farms']]);
});

test('QBO menu opens a submenu whose entity choices call the matching export scope', () => {
  const context = loadAgingContext();
  const calls = [];
  const menus = [];
  const ui = { createMenu: name => {
    const menu = {
      name, items: [],
      addItem(caption, handler) { this.items.push({ caption, handler }); return this; },
      addSeparator() { return this; },
      addSubMenu(submenu) { this.items.push({ submenu }); return this; },
      addToUi() { menus.push(this); }
    };
    return menu;
  } };
  context.SpreadsheetApp = { getUi: () => ui };
  installFunction(context, 'updateAgingExport', entity => calls.push(entity));

  context.onOpen();
  const submenu = menus[0].items[0].submenu;
  assert.equal(menus[0].name, 'QBO');
  assert.equal(submenu.name, 'Update Aging Export');
  assert.equal(submenu.items[0].caption, 'All entities');
  assert.equal(submenu.items.at(-1).caption, 'Select multiple entities...');
  assert.equal(submenu.items.at(-1).handler, 'showAgingEntityPicker');
  const entityItems = submenu.items.slice(1, -1);
  assert.deepEqual(entityItems.map(item => item.caption), [
    'botanical', 'punch', 'nova_farms', 'headset', 'primetime',
    'mfny', 'wessels', 'fresh', 'eaze'
  ]);
  entityItems.forEach(item => context[item.handler]());
  assert.deepEqual(calls, entityItems.map(item => item.caption));
});

test('scoped Aging export validates fallback against the complete authorized selection', () => {
  const context = loadAgingContext();
  const selection = {
    source: 'test',
    configuration: {
      report_key: 'aging', configuration_version: 1, configuration_hash: 'hash',
      entities: [{}, {}]
    },
    clientsById: {
      a: { id: 'a', outputSheetName: 'botanical' },
      b: { id: 'b', outputSheetName: 'nova_farms' }
    }
  };
  const writes = [];
  context.LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
  installFunction(context, 'readAgingDeploymentState_', () => ({ status: 'completed' }));
  installFunction(context, 'resolveAgingEntitySelection_', () => selection);
  installFunction(context, 'fetchAgingDirectExport_', scoped => ({
    requestCount: 2, batchCount: 1, failedReportCount: 1, durationMs: 1,
    sheets: [{ sheetName: context.getAgingOutputSheetNames_(scoped)[0], status: 'incomplete_qbo', rows: [], failures: [{}] }]
  }));
  installFunction(context, 'loadAgingCompletedSnapshotFallback_', received => {
    assert.deepEqual(Object.keys(received.clientsById).sort(), ['a', 'b']);
    return { available: true, reason: 'completed_snapshot_available', snapshotDate: '2026-09-01',
      rowsBySheet: { botanical: [['AR', 'botanical']], nova_farms: [['AR', 'nova_farms']] } };
  });
  installFunction(context, 'chooseAgingSheetFallback_', (spreadsheet, sheetName, fallback) => ({
    source: 'fallback_bigquery', rows: fallback.rowsBySheet[sheetName]
  }));
  installFunction(context, 'getTargetSpreadsheet_', () => ({}));
  installFunction(context, 'writeOutputSheet_', (rows, name) => writes.push(name));

  const result = context.updateAgingExport('botanical');
  assert.deepEqual(writes, ['botanical']);
  assert.equal(result.fallbackSheetCount, 1);
});

test('sheet writes clear only the export columns and reuse the supplied spreadsheet', () => {
  const context = loadAgingContext();
  const calls = [];
  const sheet = {
    isSheetHidden: () => false,
    getMaxRows: () => 20,
    getLastRow: () => 8,
    getRange: (row, column, rowCount, columnCount) => ({
      clearContent: () => calls.push({ type: 'clear', row, column, rowCount, columnCount }),
      setValues: values => calls.push({ type: 'values', row, column, rowCount, columnCount, values }),
      setNumberFormat: format => calls.push({ type: 'format', row, column, rowCount, columnCount, format })
    })
  };
  const spreadsheet = {
    getSheetByName: name => name === 'alpha' ? sheet : null
  };

  context.writeOutputSheet_([
    ['AR', 'alpha', '2026-09-01', 'Current', 'A', '', 'Invoice', '', '', 0, 10, 'USD', 'QBO'],
    ['AP', 'alpha', '2026-09-01', 'Current', 'B', '', 'Bill', '', '', 0, 20, 'USD', 'QBO']
  ], 'alpha', spreadsheet);

  const clear = calls.find(call => call.type === 'clear');
  assert.deepEqual(clear, {
    type: 'clear', row: 1, column: 1, rowCount: 8, columnCount: 13
  });
  assert.equal(calls.some(call => call.type === 'values' && call.row === 2 && call.rowCount === 2), true);
});
