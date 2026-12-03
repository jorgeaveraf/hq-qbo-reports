/***********************
 * Configuration Publication Deployment
 *
 * A new centralized configuration is received synchronously, persisted, and queued.
 * The operational work runs in three separate time-triggered stages:
 * 1. BigQuery snapshot
 * 2. Connected Sheets data-source views
 * 3. Connected Sheets extracts
 ***********************/

function queuePaymentConfigurationDeployment_(pushPayload, configuration) {
  const validatedConfiguration = validatePaymentEntityConfiguration_(configuration);
  const current = readPaymentDeploymentState_();
  const sameConfiguration = current &&
    current.configuration_version === validatedConfiguration.configuration_version &&
    current.configuration_hash === validatedConfiguration.configuration_hash;

  if (sameConfiguration && ['pending', 'running', 'completed'].includes(current.status)) {
    if (current.status !== 'completed') schedulePaymentDeploymentWorker_(PAYMENT_OPERATIONAL_DEPLOYMENT.nextStageDelayMs);
    return summarizePaymentDeploymentState_(current, false);
  }

  if (sameConfiguration && current.status === 'failed') {
    return summarizePaymentDeploymentState_(current, false);
  }

  const now = new Date().toISOString();
  const state = {
    schema_version: '1.0',
    operation_id: Utilities.getUuid(),
    request_id: String(pushPayload && pushPayload.request_id || Utilities.getUuid()),
    report_key: PAYMENT_ENTITY_CONTROL.reportKey,
    configuration_version: validatedConfiguration.configuration_version,
    configuration_hash: validatedConfiguration.configuration_hash,
    configuration: validatedConfiguration,
    status: 'pending',
    current_stage: 'bigquery',
    created_at: now,
    updated_at: now,
    completed_at: null,
    last_error: null,
    stages: {
      configuration: { status: 'completed', attempts: 1, completed_at: now },
      bigquery: { status: 'pending', attempts: 0, started_at: null, completed_at: null, error: null, result: null },
      data_source_sheets: { status: 'pending', attempts: 0, started_at: null, completed_at: null, error: null, result: null },
      extracts: { status: 'pending', attempts: 0, started_at: null, completed_at: null, error: null, result: null }
    }
  };

  persistPaymentDeploymentState_(state);
  schedulePaymentDeploymentWorker_(PAYMENT_OPERATIONAL_DEPLOYMENT.initialDelayMs);
  return summarizePaymentDeploymentState_(state, true);
}

function processPaymentConfigurationDeployment() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    schedulePaymentDeploymentWorker_(PAYMENT_OPERATIONAL_DEPLOYMENT.busyRetryDelayMs);
    const deferred = { status: 'deferred_lock_busy', retryScheduled: true };
    Logger.log(JSON.stringify({ event: 'payment_configuration_deployment_deferred', ...deferred }));
    return deferred;
  }

  let claimedState = null;
  let claimedStage = null;

  try {
    let state = readPaymentDeploymentState_();
    if (!state) return { status: 'no_pending_deployment' };
    if (state.status === 'completed' || state.status === 'failed') {
      deletePaymentDeploymentWorkerTriggers_();
      return summarizePaymentDeploymentState_(state, false);
    }

    if (state.status === 'running') {
      const stageState = state.stages && state.stages[state.current_stage];
      const startedAt = stageState && Date.parse(stageState.started_at || '');
      const ageSeconds = Number.isFinite(startedAt) ? (Date.now() - startedAt) / 1000 : Infinity;
      if (ageSeconds < PAYMENT_OPERATIONAL_DEPLOYMENT.staleRunningSeconds) {
        schedulePaymentDeploymentWorker_(PAYMENT_OPERATIONAL_DEPLOYMENT.busyRetryDelayMs);
        return { status: 'deferred_stage_running', operationId: state.operation_id, currentStage: state.current_stage };
      }
      if (stageState) {
        stageState.status = 'pending';
        stageState.error = 'Recovered after a stale running state.';
      }
      state.status = 'pending';
      state.updated_at = new Date().toISOString();
      persistPaymentDeploymentState_(state);
    }

    claimedStage = getNextPaymentDeploymentStage_(state, false);
    if (!claimedStage) {
      state.status = 'completed';
      state.current_stage = 'completed';
      state.completed_at = state.completed_at || new Date().toISOString();
      state.updated_at = new Date().toISOString();
      persistPaymentDeploymentState_(state);
      updatePaymentDeploymentReceipt_(state);
      deletePaymentDeploymentWorkerTriggers_();
      return summarizePaymentDeploymentState_(state, false);
    }

    const now = new Date().toISOString();
    const stageState = state.stages[claimedStage];
    stageState.status = 'running';
    stageState.attempts = Number(stageState.attempts || 0) + 1;
    stageState.started_at = now;
    stageState.error = null;
    state.status = 'running';
    state.current_stage = claimedStage;
    state.updated_at = now;
    persistPaymentDeploymentState_(state);
    claimedState = JSON.parse(JSON.stringify(state));

    Logger.log(JSON.stringify({
      event: 'payment_configuration_deployment_stage_started',
      operationId: state.operation_id,
      stage: claimedStage,
      attempt: stageState.attempts,
      configurationVersion: state.configuration_version,
      configurationHash: state.configuration_hash
    }));

    const stageResult = executePaymentDeploymentStage_(claimedStage, claimedState);
    const current = readPaymentDeploymentState_();

    if (!current || current.operation_id !== claimedState.operation_id) {
      schedulePaymentDeploymentWorker_(PAYMENT_OPERATIONAL_DEPLOYMENT.nextStageDelayMs);
      const superseded = {
        status: 'superseded',
        operationId: claimedState.operation_id,
        stage: claimedStage,
        currentOperationId: current && current.operation_id || null
      };
      Logger.log(JSON.stringify({ event: 'payment_configuration_deployment_stage_superseded', ...superseded }));
      return superseded;
    }

    const completedAt = new Date().toISOString();
    current.stages[claimedStage].status = 'completed';
    current.stages[claimedStage].completed_at = completedAt;
    current.stages[claimedStage].error = null;
    current.stages[claimedStage].result = compactPaymentDeploymentStageResult_(claimedStage, stageResult);
    current.updated_at = completedAt;
    current.last_error = null;

    const nextStage = getNextPaymentDeploymentStage_(current, false);
    if (nextStage) {
      current.status = 'pending';
      current.current_stage = nextStage;
      persistPaymentDeploymentState_(current);
      updatePaymentDeploymentReceipt_(current);
      schedulePaymentDeploymentWorker_(PAYMENT_OPERATIONAL_DEPLOYMENT.nextStageDelayMs);
    } else {
      current.status = 'completed';
      current.current_stage = 'completed';
      current.completed_at = completedAt;
      persistPaymentDeploymentState_(current);
      updatePaymentDeploymentReceipt_(current);
      deletePaymentDeploymentWorkerTriggers_();
    }

    const result = summarizePaymentDeploymentState_(current, false);
    Logger.log(JSON.stringify({ event: 'payment_configuration_deployment_stage_completed', stage: claimedStage, ...result }));
    return result;
  } catch (error) {
    const current = readPaymentDeploymentState_();
    let retryScheduled = false;
    if (error && error.reportTriggerScheduling && claimedState && current && claimedStage &&
        current.operation_id === claimedState.operation_id && current.stages[claimedStage].status === 'completed') {
      claimedStage = current.current_stage || current.currentStage;
      if (!current.stages[claimedStage]) throw error;
    }


    if (claimedState && current && current.operation_id === claimedState.operation_id && claimedStage) {
      const failedAt = new Date().toISOString();
      const stageState = current.stages[claimedStage];
      stageState.error = String(error && error.message || error);
      stageState.completed_at = failedAt;
      current.updated_at = failedAt;
      current.last_error = stageState.error;

      if (Number(stageState.attempts || 0) < PAYMENT_OPERATIONAL_DEPLOYMENT.maxStageAttempts) {
        stageState.status = 'pending';
        current.status = 'pending';
        current.current_stage = claimedStage;
        retryScheduled = true;
      } else {
        stageState.status = 'failed';
        current.status = 'failed';
        current.current_stage = claimedStage;
      }

      persistPaymentDeploymentState_(current);
      updatePaymentDeploymentReceipt_(current);
      if (retryScheduled) retryScheduled = tryReportDeploymentRetry_(
        () => schedulePaymentDeploymentWorker_(PAYMENT_OPERATIONAL_DEPLOYMENT.failureRetryDelayMs),
        current, claimedStage, persistPaymentDeploymentState_, updatePaymentDeploymentReceipt_);
    }

    Logger.log(JSON.stringify({
      event: 'payment_configuration_deployment_stage_failed',
      operationId: claimedState && claimedState.operation_id || null,
      stage: claimedStage,
      retryScheduled,
      error: String(error && error.message || error)
    }));

    if (retryScheduled) {
      return {
        status: 'retry_scheduled',
        operationId: claimedState.operation_id,
        stage: claimedStage,
        error: String(error && error.message || error)
      };
    }
    throw error;
  } finally {
    lock.releaseLock();
  }
}

function executePaymentDeploymentStage_(stage, state) {
  if (stage === 'bigquery') {
    const configuration = validatePaymentEntityConfiguration_(state.configuration, state.configuration_version);
    if (configuration.configuration_hash !== state.configuration_hash) {
      throw new Error('Deployment configuration hash no longer matches the queued operation.');
    }
    return executePaymentBigQuerySnapshot_({ source: 'configuration_push_operation', configuration });
  }
  if (stage === 'data_source_sheets') return refreshPaymentConnectedSheetsStage_('data_source_sheets');
  if (stage === 'extracts') return refreshPaymentConnectedSheetsStage_('extracts');
  throw new Error('Unsupported Payments deployment stage: ' + stage);
}

function refreshPaymentConnectedSheetsPipeline_(spreadsheet) {
  const sourceSheets = refreshPaymentConnectedSheetsStage_('data_source_sheets', spreadsheet);
  const extracts = refreshPaymentConnectedSheetsStage_('extracts', spreadsheet);
  return {
    status: 'passed',
    refreshedObjectCount: sourceSheets.refreshedObjectCount + extracts.refreshedObjectCount,
    stages: { dataSourceSheets: sourceSheets, extracts }
  };
}

/**
 * Returns the production Payments consumption-view change without mutating
 * BigQuery. This is intentionally public so the exact DDL can be reviewed
 * before it is applied.
 */
function getPaymentConsumptionViewPlan() {
  return {
    status: 'planned',
    modifiesBigQuery: false,
    views: [
      {
        name: 'vw_payment_reports_accumulated',
        purpose: 'Canonical accumulated weekly Payments snapshots, including the QBO linked-document reference number.',
        preservesRawVoidedRows: true,
        sql: buildPaymentAccumulatedViewSql_()
      },
      {
        name: 'vw_payment_report_latest',
        purpose: 'Latest canonical weekly Payments snapshot, excluding voided payments from operational consumption.',
        preservesRawVoidedRows: true,
        sql: buildPaymentLatestViewSql_()
      }
    ]
  };
}

/**
 * Applies the reviewed consumption-view definition. Raw rows are not changed.
 * This function is deliberately separate from the weekly snapshot worker so a
 * view deployment is never an implicit side effect of a scheduled run.
 */
function deployPaymentConsumptionViews() {
  const plan = getPaymentConsumptionViewPlan();
  const jobs = plan.views.map(view => {
    const result = runBigQueryQuery_(view.sql);
    return {
      name: view.name,
      jobId: result.jobReference && result.jobReference.jobId || null,
      state: 'DONE'
    };
  });
  const verification = verifyPaymentConsumptionViews_();
  const result = { status: 'completed', jobs, verification };
  Logger.log(JSON.stringify({ event: 'payment_consumption_views_deployed', ...result }));
  return result;
}

function buildPaymentAccumulatedViewSql_() {
  return [
    'CREATE OR REPLACE VIEW `qbo-gateway-reporting.views.vw_payment_reports_accumulated` AS',
    'SELECT',
    '  SnapshotWeek,',
    '  SnapshotDate,',
    '  RecordType,',
    '  RecordOrder,',
    '  Entity,',
    '  ClientName,',
    '  PaymentId,',
    '  TxnDate,',
    '  CustomerName,',
    '  PaymentRefNum,',
    '  PrivateNote,',
    '  TotalAmount,',
    '  UnappliedAmount,',
    '  ProcessPayment,',
    '  IsVoided,',
    '  PaymentLinkedTxnIds,',
    '  PaymentLinkedTxnTypes,',
    '  LineAmountSigned,',
    '  LinkedTxnType,',
    '  LinkedTxnReferenceNumber,',
    '  LinkedTxnOpenBalance,',
    '  idempotency_key,',
    '  ClientId,',
    '  LoadedAt',
    'FROM `qbo-gateway-reporting.mart.mart_payment`',
    'ORDER BY',
    '  SnapshotWeek DESC,',
    '  Entity ASC,',
    '  ClientName ASC,',
    '  ClientId ASC,',
    '  TxnDate DESC,',
    '  SAFE_CAST(PaymentId AS INT64) DESC,',
    '  PaymentId DESC,',
    '  RecordOrder ASC'
  ].join('\n');
}

function buildPaymentLatestViewSql_() {
  return [
    'CREATE OR REPLACE VIEW `qbo-gateway-reporting.views.vw_payment_report_latest` AS',
    'SELECT',
    '  SnapshotWeek,',
    '  SnapshotDate,',
    '  RecordType,',
    '  RecordOrder,',
    '  Entity,',
    '  ClientName,',
    '  PaymentId,',
    '  TxnDate,',
    '  CustomerName,',
    '  PaymentRefNum,',
    '  PrivateNote,',
    '  TotalAmount,',
    '  UnappliedAmount,',
    '  ProcessPayment,',
    '  IsVoided,',
    '  PaymentLinkedTxnIds,',
    '  PaymentLinkedTxnTypes,',
    '  LineAmountSigned,',
    '  LinkedTxnType,',
    '  LinkedTxnReferenceNumber,',
    '  LinkedTxnOpenBalance,',
    '  idempotency_key,',
    '  ClientId,',
    '  LoadedAt',
    'FROM `qbo-gateway-reporting.mart.mart_payment`',
    'WHERE IsLatest = TRUE',
    'ORDER BY',
    '  Entity ASC,',
    '  ClientName ASC,',
    '  ClientId ASC,',
    '  TxnDate DESC,',
    '  SAFE_CAST(PaymentId AS INT64) DESC,',
    '  PaymentId DESC,',
    '  RecordOrder ASC'
  ].join('\n');
}

/**
 * Blocks a Connected Sheets refresh unless the production view is the
 * projection of the physical reconciled Payments mart.
 */
function verifyPaymentConsumptionViews_() {
  const result = runBigQueryQuery_([
    'WITH metadata AS (',
    '  SELECT table_name, view_definition',
    '  FROM `qbo-gateway-reporting.views.INFORMATION_SCHEMA.VIEWS`',
    "  WHERE table_name IN ('vw_payment_reports_accumulated', 'vw_payment_report_latest')",
    '), columns AS (',
    '  SELECT table_name, column_name, ordinal_position',
    '  FROM `qbo-gateway-reporting.views.INFORMATION_SCHEMA.COLUMNS`',
    "  WHERE table_name IN ('vw_payment_reports_accumulated', 'vw_payment_report_latest')",
    "    AND column_name = 'LinkedTxnReferenceNumber'",
    '), expected AS (',
    '  SELECT MAX(SnapshotWeek) AS snapshot_week',
    '  FROM `qbo-gateway-reporting.mart.mart_payment`',
    ')',
    'SELECT',
    "  (SELECT COUNT(*) FROM metadata) = 2 AS views_exist,",
    "  COALESCE((SELECT STRPOS(LOWER(view_definition), 'mart.mart_payment') > 0 AND STRPOS(LOWER(view_definition), 'islatest') > 0 FROM metadata WHERE table_name = 'vw_payment_report_latest'), FALSE) AS latest_is_mart_projection,",
    "  (SELECT COUNTIF(ordinal_position = 20) FROM columns) = 2 AS document_number_is_column_t,",
    '  (SELECT COUNT(*) FROM `qbo-gateway-reporting.views.vw_payment_reports_accumulated`) AS accumulated_actual_row_count,',
    '  (SELECT COUNT(*) FROM `qbo-gateway-reporting.mart.mart_payment`) AS accumulated_expected_row_count,',
    '  (SELECT COUNT(*) FROM `qbo-gateway-reporting.views.vw_payment_report_latest`) AS actual_row_count,',
    '  (SELECT COUNT(*)',
    '   FROM `qbo-gateway-reporting.mart.mart_payment` WHERE IsLatest = TRUE) AS expected_row_count,',
    '  (SELECT COUNTIF(COALESCE(IsVoided, FALSE)) FROM `qbo-gateway-reporting.views.vw_payment_report_latest`) AS voided_row_count,',
    '  CAST((SELECT MAX(SnapshotWeek) FROM `qbo-gateway-reporting.views.vw_payment_report_latest`) AS STRING) AS actual_snapshot_week,',
    '  CAST((SELECT snapshot_week FROM expected) AS STRING) AS expected_snapshot_week'
  ].join('\n'));

  const values = result.rows && result.rows.length ? result.rows[0].f : [];
  const verification = {
    viewsExist: String(values[0] && values[0].v) === 'true',
    latestIsMartProjection: String(values[1] && values[1].v) === 'true',
    documentNumberIsColumnT: String(values[2] && values[2].v) === 'true',
    accumulatedActualRowCount: Number(values[3] ? values[3].v : 0),
    accumulatedExpectedRowCount: Number(values[4] ? values[4].v : 0),
    actualRowCount: Number(values[5] ? values[5].v : 0),
    expectedRowCount: Number(values[6] ? values[6].v : 0),
    voidedRowCount: Number(values[7] ? values[7].v : 0),
    actualSnapshotWeek: values[8] && values[8].v || null,
    expectedSnapshotWeek: values[9] && values[9].v || null
  };

  if (
    !verification.viewsExist ||
    !verification.latestIsMartProjection ||
    !verification.documentNumberIsColumnT ||
    verification.accumulatedActualRowCount !== verification.accumulatedExpectedRowCount ||
    verification.actualRowCount !== verification.expectedRowCount ||
    verification.voidedRowCount !== 0 ||
    verification.actualSnapshotWeek !== verification.expectedSnapshotWeek
  ) {
    throw new Error('Payments consumption view validation failed: ' + JSON.stringify(verification));
  }

  return { status: 'passed', ...verification };
}

function refreshPaymentConnectedSheetsStage_(stage, spreadsheetOverride) {
  const spreadsheet = spreadsheetOverride || getPaymentReportSpreadsheet_();
  SpreadsheetApp.enableBigQueryExecution();
  const targets = getPaymentConnectedSheetTargets_(spreadsheet, stage);
  let refreshStartedCount = 0;
  targets.forEach(target => {
    const currentState = String(target.getStatus().getExecutionState());
    if (currentState === 'RUNNING') return;
    target.refresh();
    refreshStartedCount++;
  });
  spreadsheet.waitForAllDataExecutionsCompletion(PAYMENT_CONNECTED_SHEETS_CONFIG.timeoutSeconds);

  const deadline = Date.now() + PAYMENT_CONNECTED_SHEETS_CONFIG.timeoutSeconds * 1000;
  let executions;
  while (true) {
    executions = targets.map(target => {
      const status = target.getStatus();
      const lastRefreshedTime = status.getLastRefreshedTime();
      const lastExecutionTime = status.getLastExecutionTime();
      return {
        name: target.name,
        type: target.type,
        state: String(status.getExecutionState()),
        errorCode: String(status.getErrorCode()),
        errorMessage: String(status.getErrorMessage() || '').trim() || null,
        lastExecutionAt: lastExecutionTime ? lastExecutionTime.toISOString() : null,
        lastRefreshedAt: lastRefreshedTime ? lastRefreshedTime.toISOString() : null,
        truncated: status.isTruncated() === true
      };
    });

    const running = executions.filter(execution => execution.state === 'RUNNING');
    const terminalFailures = executions.filter(execution =>
      execution.state !== 'RUNNING' &&
      (execution.state !== 'SUCCESS' || execution.errorCode !== 'NONE' || execution.truncated)
    );
    if (terminalFailures.length) {
      throw new Error('Payments Connected Sheets stage failed: ' + JSON.stringify({ stage, failures: terminalFailures }));
    }
    if (!running.length) break;
    if (Date.now() >= deadline) {
      throw new Error('Payments Connected Sheets stage timed out: ' + JSON.stringify({ stage, executions }));
    }
    Utilities.sleep(5000);
  }

  const result = { status: 'passed', stage, refreshedObjectCount: executions.length, refreshStartedCount, executions };
  Logger.log(JSON.stringify({ event: 'payment_connected_sheets_stage_completed', ...result }));
  return result;
}

function getPaymentConnectedSheetTargets_(spreadsheet, stage) {
  let targets;
  let expectedNames;

  if (stage === 'data_source_sheets') {
    expectedNames = PAYMENT_CONNECTED_SHEETS_CONFIG.sourceSheets;
    targets = spreadsheet.getDataSourceSheets()
      .filter(source => expectedNames.includes(source.asSheet().getName()))
      .map(source => ({
        name: source.asSheet().getName(),
        type: 'data_source_sheet',
        refresh: () => source.refreshData(),
        getStatus: () => source.getStatus()
      }));
  } else if (stage === 'extracts') {
    expectedNames = PAYMENT_CONNECTED_SHEETS_CONFIG.extractSheets;
    targets = spreadsheet.getDataSourceTables()
      .filter(extract => expectedNames.includes(extract.getRange().getSheet().getName()))
      .map(extract => ({
        name: extract.getRange().getSheet().getName(),
        type: 'extract',
        refresh: () => extract.refreshData(),
        getStatus: () => extract.getStatus()
      }));
  } else {
    throw new Error('Unsupported Connected Sheets stage: ' + stage);
  }

  const counts = {};
  targets.forEach(target => counts[target.name] = (counts[target.name] || 0) + 1);
  const missing = expectedNames.filter(name => !counts[name]);
  const duplicates = Object.keys(counts).filter(name => counts[name] !== 1);
  if (missing.length || duplicates.length) {
    throw new Error('Payments data source object validation failed: ' + JSON.stringify({ stage, missing, duplicates, counts }));
  }
  return targets;
}

function getPaymentReportSpreadsheet_() {
  return getTargetSpreadsheet_();
}

function getNextPaymentDeploymentStage_(state, includeFailed) {
  const sequence = ['bigquery', 'data_source_sheets', 'extracts'];
  for (let index = 0; index < sequence.length; index++) {
    const stage = sequence[index];
    const status = state && state.stages && state.stages[stage] && state.stages[stage].status;
    if (status === 'pending' || status === 'running' || (includeFailed && status === 'failed')) return stage;
  }
  return null;
}

function readPaymentDeploymentState_() {
  const serialized = PropertiesService.getScriptProperties().getProperty(PAYMENT_OPERATIONAL_DEPLOYMENT.statePropertyKey);
  if (!serialized) return null;
  try {
    const state = JSON.parse(serialized);
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('State is not an object.');
    if (String(state.report_key || '') !== PAYMENT_ENTITY_CONTROL.reportKey) throw new Error('Unexpected report_key.');
    if (!String(state.operation_id || '').trim()) throw new Error('Missing operation_id.');
    return state;
  } catch (error) {
    throw new Error('Invalid Payments deployment state: ' + error.message);
  }
}

function persistPaymentDeploymentState_(state) {
  const serialized = JSON.stringify(state);
  const byteCount = Utilities.newBlob(serialized).getBytes().length;
  if (byteCount > PAYMENT_OPERATIONAL_DEPLOYMENT.maxStateBytes) {
    throw new Error('Payments deployment state exceeds the Script Property limit. Bytes=' + byteCount);
  }
  PropertiesService.getScriptProperties().setProperty(PAYMENT_OPERATIONAL_DEPLOYMENT.statePropertyKey, serialized);
  return { byteCount };
}

function schedulePaymentDeploymentWorker_(delayMs) {
  return replaceReportDeploymentTrigger_(PAYMENT_OPERATIONAL_DEPLOYMENT.workerHandler, delayMs);
}

function deletePaymentDeploymentWorkerTriggers_() {
  return cleanupReportDeploymentTriggers_(PAYMENT_OPERATIONAL_DEPLOYMENT.workerHandler);
}

function updatePaymentDeploymentReceipt_(state) {
  const properties = PropertiesService.getScriptProperties();
  const serialized = properties.getProperty(PAYMENT_ENTITY_CONTROL.pushReceiptProperty);
  if (!serialized) return null;

  let receipt;
  try { receipt = JSON.parse(serialized); } catch (error) { return null; }
  if (Number(receipt.configuration_version || 0) !== Number(state.configuration_version || 0) ||
      String(receipt.configuration_hash || '') !== String(state.configuration_hash || '')) return null;

  receipt.operation_id = state.operation_id;
  receipt.deployment_status = state.status;
  receipt.current_stage = state.current_stage;
  receipt.deployment_updated_at = state.updated_at;
  receipt.deployment_completed_at = state.completed_at || null;
  receipt.deployment_error = state.last_error || null;
  properties.setProperty(PAYMENT_ENTITY_CONTROL.pushReceiptProperty, JSON.stringify(receipt));
  return receipt;
}

function compactPaymentDeploymentStageResult_(stage, result) {
  if (stage === 'bigquery') {
    return {
      period: result.period,
      clientCount: result.clientCount,
      paymentCount: result.paymentCount,
      rowCount: result.rowCount,
      headerRowCount: result.headerRowCount,
      lineRowCount: result.lineRowCount,
      jobId: result.jobId,
      verificationStatus: result.verification && result.verification.status || null
    };
  }
  return { status: result.status, refreshedObjectCount: result.refreshedObjectCount, executions: result.executions };
}

function summarizePaymentDeploymentState_(state, queued) {
  return {
    queued: queued === true,
    operationId: state.operation_id,
    status: state.status,
    currentStage: state.current_stage,
    configurationVersion: state.configuration_version,
    configurationHash: state.configuration_hash,
    updatedAt: state.updated_at,
    completedAt: state.completed_at || null,
    lastError: state.last_error || null
  };
}


function resumeReportConfigurationDeployment(expectedVersion) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('Another report operation is running.');
  try {
    return resumeReportDeploymentState_(readPaymentDeploymentState_(), expectedVersion,
      PAYMENT_OPERATIONAL_DEPLOYMENT.staleRunningSeconds, persistPaymentDeploymentState_,
      updatePaymentDeploymentReceipt_,
      () => schedulePaymentDeploymentWorker_(PAYMENT_OPERATIONAL_DEPLOYMENT.nextStageDelayMs));
  } finally {
    lock.releaseLock();
  }
}

// Keep these helpers identical across the six standalone Apps Script projects.
// Create the replacement before cleanup: a deletion failure must not strand work.
function replaceReportDeploymentTrigger_(handler, delayMs) {
  const delay = Math.max(1000, Number(delayMs || 0));
  let trigger;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      trigger = ScriptApp.newTrigger(handler).timeBased().after(delay).create();
      break;
    } catch (error) {
      Logger.log(JSON.stringify({ event: 'report_trigger_create_failed', handler, attempt,
        error: String(error && error.message || error) }));
      if (attempt === 3) {
        error.reportTriggerScheduling = true;
        throw error;
      }
      Utilities.sleep(attempt * 1000);
    }
  }
  const triggerId = trigger.getUniqueId();
  const deletedTriggerCount = cleanupReportDeploymentTriggers_(handler, triggerId);
  return { triggerId, delayMs: delay, deletedTriggerCount, replaced: true, created: true };
}

function cleanupReportDeploymentTriggers_(handler, keepId) {
  let deleted = 0;
  try {
    ScriptApp.getProjectTriggers().filter(trigger =>
      trigger.getHandlerFunction() === handler && trigger.getUniqueId() !== keepId
    ).forEach(trigger => {
      try {
        ScriptApp.deleteTrigger(trigger);
        deleted++;
      } catch (error) {
        Logger.log(JSON.stringify({ event: 'report_trigger_cleanup_warning', handler,
          triggerId: trigger.getUniqueId(), error: String(error && error.message || error) }));
      }
    });
  } catch (error) {
    Logger.log(JSON.stringify({ event: 'report_trigger_list_warning', handler,
      error: String(error && error.message || error) }));
  }
  return deleted;
}

// Preserve the original stage error if scheduling recovery also fails.
function tryReportDeploymentRetry_(schedule, state, stageKey, persist, receipt) {
  try {
    schedule();
    return true;
  } catch (error) {
    const stage = state.stages[stageKey];
    state.status = 'failed';
    state.scheduling_error = String(error && error.message || error);
    stage.status = 'failed';
    stage.retry_scheduled = false;
    stage.retryScheduled = false;
    if (stage.lastAttempt) stage.lastAttempt.retryScheduled = false;
    if (state.lastRetry) state.lastRetry.retryScheduled = false;
    persist(state);
    receipt(state);
    Logger.log(JSON.stringify({ event: 'report_deployment_retry_not_scheduled',
      operationId: state.operation_id || state.operationId, stage: stageKey,
      error: stage.error, schedulingError: state.scheduling_error }));
    return false;
  }
}

// Explicit operator recovery only. Never resets completed stages or BigQuery checkpoints.
function resumeReportDeploymentState_(state, expectedVersion, staleSeconds, persist, receipt, schedule) {
  if (!state) return { status: 'no_pending_deployment' };
  const version = state.configuration_version || state.configurationVersion;
  const operationId = state.operation_id || state.operationId;
  if (expectedVersion != null && Number(expectedVersion) !== Number(version)) {
    throw new Error('Configuration changed; inspect the current operation before recovery.');
  }
  if (state.status === 'completed') return { status: 'already_completed', operationId };
  const stageKey = state.current_stage || state.currentStage;
  const stage = state.stages && state.stages[stageKey];
  if (!stage || stage.status === 'completed') throw new Error('No incomplete stage to resume.');
  if (state.status === 'running' || state.status === 'processing') {
    const started = Date.parse(stage.started_at || stage.startedAt || state.updated_at || state.updatedAt || '');
    if (!Number.isFinite(started) || Date.now() - started < staleSeconds * 1000) {
      throw new Error('Deployment may still be running; recovery refused.');
    }
  }
  if (!['failed', 'pending', 'running', 'processing'].includes(state.status)) {
    throw new Error('Unsupported deployment recovery state: ' + state.status);
  }
  state.last_manual_recovery = { at: new Date().toISOString(), stage: stageKey,
    previousStatus: state.status, previousError: stage.error || state.last_error || state.lastError || null,
    previousSchedulingError: state.scheduling_error || null };
  state.status = 'pending';
  state.scheduling_error = null;
  stage.status = 'pending';
  stage.attempt = 0;
  stage.attempts = 0;
  stage.timeout_recovery_count = 0;
  stage.retry_scheduled = false;
  stage.retryScheduled = false;
  if (state.attempts && typeof state.attempts === 'object') state.attempts[stageKey] = 0;
  if ('updated_at' in state) state.updated_at = new Date().toISOString();
  else state.updatedAt = new Date().toISOString();
  persist(state);
  receipt(state);
  const scheduled = tryReportDeploymentRetry_(schedule, state, stageKey, persist, receipt);
  if (scheduled) {
    stage.retry_scheduled = true;
    stage.retryScheduled = true;
    persist(state);
    receipt(state);
  }
  const result = { status: scheduled ? 'recovery_scheduled' : 'recovery_failed',
    operationId, configurationVersion: version, stage: stageKey };
  Logger.log(JSON.stringify({ event: 'report_configuration_recovery', ...result }));
  return result;
}
