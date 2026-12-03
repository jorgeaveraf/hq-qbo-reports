/***********************
 * Invoice Configuration Operational Deployment
 *
 * A centralized configuration is received synchronously, persisted, and queued.
 * Operational work runs in three separate one-time-trigger stages:
 * 1. BigQuery snapshot
 * 2. Connected Sheets data-source sheets
 * 3. Connected Sheets extracts
 ***********************/

function queueInvoiceConfigurationDeployment_(pushPayload, configuration, options) {
  const settings = options || {};
  const validatedConfiguration = validateInvoiceEntityConfiguration_(configuration);
  const current = readInvoiceDeploymentState_();
  const sameConfiguration = current &&
    Number(current.configurationVersion) === Number(validatedConfiguration.configuration_version) &&
    String(current.configurationHash || '') === String(validatedConfiguration.configuration_hash || '');

  if (sameConfiguration && !(current.status === 'failed' && settings.forceRequeueFailed === true)) {
    return summarizeInvoiceDeploymentState_(current, false);
  }

  if (settings.forceRequeueFailed === true && (!sameConfiguration || !current || current.status !== 'failed')) {
    throw new Error('Explicit Invoice deployment requeue is allowed only for the current failed operation.');
  }

  const now = new Date().toISOString();
  const operationId = Utilities.getUuid();
  const state = {
    schemaVersion: '1.0',
    operationId: operationId,
    operationKey: [
      INVOICE_ENTITY_CONTROL.reportKey,
      validatedConfiguration.configuration_version,
      validatedConfiguration.configuration_hash
    ].join('|'),
    requestId: String(pushPayload && pushPayload.request_id || Utilities.getUuid()),
    reportKey: INVOICE_ENTITY_CONTROL.reportKey,
    configurationVersion: validatedConfiguration.configuration_version,
    configurationHash: validatedConfiguration.configuration_hash,
    configuration: validatedConfiguration,
    status: 'pending',
    currentStage: 'bigquery',
    attempts: {
      bigquery: 0,
      data_source_sheets: 0,
      extracts: 0
    },
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    lastError: null,
    lastAttempt: null,
    trigger: null,
    stages: {
      configuration: {
        status: 'completed',
        attempts: 1,
        startedAt: now,
        completedAt: now,
        error: null,
        result: null
      },
      bigquery: createInvoiceDeploymentStageState_(),
      data_source_sheets: createInvoiceDeploymentStageState_(),
      extracts: createInvoiceDeploymentStageState_()
    }
  };

  persistInvoiceDeploymentState_(state);
  ensureInvoiceDeploymentRecoveryTrigger_();
  scheduleInvoiceDeploymentWorker_(
    INVOICE_OPERATIONAL_DEPLOYMENT.initialDelayMs,
    state.currentStage,
    state.operationId
  );
  const queuedState = readInvoiceDeploymentState_() || state;
  return summarizeInvoiceDeploymentState_(queuedState, true);
}

function createInvoiceDeploymentStageState_() {
  return {
    status: 'pending',
    attempts: 0,
    startedAt: null,
    completedAt: null,
    error: null,
    lastAttempt: null,
    result: null
  };
}

function queueInvoiceWeeklySheetRefresh_(snapshotResult, consumptionViews) {
  const current = readInvoiceDeploymentState_();
  if (current && ['pending', 'processing'].includes(current.status)) {
    current.weeklyRefreshRequestedAt = new Date().toISOString();
    persistInvoiceDeploymentState_(current);
    return { status: 'queued_after_current', operationId: current.operationId };
  }
  const now = new Date().toISOString();
  const state = {
    schemaVersion: '1.0', operationId: Utilities.getUuid(),
    operationKey: 'invoice_weekly_sheet_refresh|' + now,
    reportKey: INVOICE_ENTITY_CONTROL.reportKey,
    configurationVersion: null, configurationHash: null, configuration: null,
    status: 'pending', currentStage: 'data_source_sheets',
    attempts: { bigquery: 0, data_source_sheets: 0, extracts: 0 },
    createdAt: now, updatedAt: now, completedAt: null,
    lastError: null, lastAttempt: null, trigger: null,
    stages: {
      configuration: { status: 'completed', attempts: 0, startedAt: now, completedAt: now, error: null, result: null },
      bigquery: { status: 'completed', attempts: 1, startedAt: now, completedAt: now, error: null,
        result: { status: snapshotResult.status, consumptionViews: consumptionViews.status } },
      data_source_sheets: createInvoiceDeploymentStageState_(),
      extracts: createInvoiceDeploymentStageState_()
    }
  };
  persistInvoiceDeploymentState_(state);
  ensureInvoiceDeploymentRecoveryTrigger_();
  scheduleInvoiceDeploymentWorker_(INVOICE_OPERATIONAL_DEPLOYMENT.nextStageDelayMs, state.currentStage, state.operationId);
  return { status: 'queued', operationId: state.operationId };
}

function queueDeferredInvoiceWeeklySheetRefresh_(completedState) {
  if (!completedState.weeklyRefreshRequestedAt) return null;
  return queueInvoiceWeeklySheetRefresh_({ status: 'passed' }, { status: 'passed' });
}

function processInvoiceConfigurationDeployment() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    scheduleInvoiceDeploymentWorker_(
      INVOICE_OPERATIONAL_DEPLOYMENT.busyRetryDelayMs,
      null,
      null
    );
    const deferred = { status: 'deferred_lock_busy', retryScheduled: true };
    Logger.log(JSON.stringify({ event: 'invoice_configuration_deployment_deferred', ...deferred }));
    return deferred;
  }

  let claimedState = null;
  let claimedStage = null;

  try {
    deleteInvoiceDeploymentWorkerTriggers_();
    let state = readInvoiceDeploymentState_();
    if (!state) return { status: 'no_pending_deployment' };
    if (state.status === 'completed' || state.status === 'failed') {
      deleteInvoiceDeploymentRecoveryTriggers_();
      queueDeferredInvoiceWeeklySheetRefresh_(state);
      return summarizeInvoiceDeploymentState_(state, false);
    }

    if (state.status === 'processing') {
      const stageState = state.stages && state.stages[state.currentStage];
      const startedAt = stageState && Date.parse(stageState.startedAt || '');
      const ageSeconds = Number.isFinite(startedAt) ? (Date.now() - startedAt) / 1000 : Infinity;

      if (ageSeconds < INVOICE_OPERATIONAL_DEPLOYMENT.staleProcessingSeconds) {
        scheduleInvoiceDeploymentWorker_(
          INVOICE_OPERATIONAL_DEPLOYMENT.busyRetryDelayMs,
          state.currentStage,
          state.operationId
        );
        return {
          status: 'deferred_stage_processing',
          operationId: state.operationId,
          currentStage: state.currentStage
        };
      }

      if (stageState) {
        stageState.status = 'pending';
        stageState.error = 'Recovered after a stale processing state.';
      }
      state.status = 'pending';
      state.updatedAt = new Date().toISOString();
      state.lastError = null;
      persistInvoiceDeploymentState_(state);
    }

    claimedStage = getNextInvoiceDeploymentStage_(state);
    if (!claimedStage) {
      state.status = 'completed';
      state.currentStage = 'completed';
      state.completedAt = state.completedAt || new Date().toISOString();
      state.updatedAt = state.completedAt;
      state.lastError = null;
      state.trigger = null;
      persistInvoiceDeploymentState_(state);
      updateInvoiceDeploymentReceipt_(state);
      queueDeferredInvoiceWeeklySheetRefresh_(state);
      return summarizeInvoiceDeploymentState_(state, false);
    }

    const now = new Date().toISOString();
    const stageState = state.stages[claimedStage];
    stageState.status = 'processing';
    stageState.attempts = Number(stageState.attempts || 0) + 1;
    stageState.startedAt = now;
    stageState.completedAt = null;
    stageState.error = null;
    stageState.lastAttempt = null;
    if (claimedStage === 'data_source_sheets' || claimedStage === 'extracts') {
      stageState.refreshRequestedAt = stageState.refreshRequestedAt || now;
    }
    state.attempts[claimedStage] = stageState.attempts;
    state.status = 'processing';
    state.currentStage = claimedStage;
    state.updatedAt = now;
    state.lastError = null;
    state.trigger = null;
    persistInvoiceDeploymentState_(state);
    claimedState = JSON.parse(JSON.stringify(state));
    ensureInvoiceDeploymentRecoveryTrigger_();

    Logger.log(JSON.stringify({
      event: 'invoice_configuration_deployment_stage_started',
      operationId: state.operationId,
      stage: claimedStage,
      attempt: stageState.attempts,
      configurationVersion: state.configurationVersion,
      configurationHash: state.configurationHash
    }));

    const stageResult = executeInvoiceDeploymentStage_(claimedStage, claimedState);
    const current = readInvoiceDeploymentState_();

    if (!current || current.operationId !== claimedState.operationId) {
      if (current && current.status === 'pending') {
        scheduleInvoiceDeploymentWorker_(
          INVOICE_OPERATIONAL_DEPLOYMENT.nextStageDelayMs,
          current.currentStage,
          current.operationId
        );
      }
      const superseded = {
        status: 'superseded',
        operationId: claimedState.operationId,
        stage: claimedStage,
        currentOperationId: current && current.operationId || null
      };
      Logger.log(JSON.stringify({ event: 'invoice_configuration_deployment_stage_superseded', ...superseded }));
      return superseded;
    }

    const completedAt = new Date().toISOString();
    const completedStage = current.stages[claimedStage];
    if (stageResult.status === 'pending') {
      completedStage.status = 'pending';
      completedStage.attempts = Math.max(0, Number(completedStage.attempts || 0) - 1);
      current.attempts[claimedStage] = completedStage.attempts;
      current.status = 'pending';
      current.updatedAt = completedAt;
      persistInvoiceDeploymentState_(current);
      scheduleInvoiceDeploymentWorker_(INVOICE_OPERATIONAL_DEPLOYMENT.busyRetryDelayMs, claimedStage, current.operationId);
      return summarizeInvoiceDeploymentState_(current, false);
    }
    completedStage.status = 'completed';
    completedStage.completedAt = completedAt;
    completedStage.error = null;
    completedStage.lastAttempt = {
      stage: claimedStage,
      attempt: completedStage.attempts,
      retryScheduled: false,
      error: null,
      completedAt: completedAt
    };
    completedStage.result = compactInvoiceDeploymentStageResult_(claimedStage, stageResult);
    current.lastAttempt = completedStage.lastAttempt;
    current.updatedAt = completedAt;
    current.lastError = null;

    const nextStage = getNextInvoiceDeploymentStage_(current);
    if (nextStage) {
      current.status = 'pending';
      current.currentStage = nextStage;
      persistInvoiceDeploymentState_(current);
      updateInvoiceDeploymentReceipt_(current);
      scheduleInvoiceDeploymentWorker_(
        INVOICE_OPERATIONAL_DEPLOYMENT.nextStageDelayMs,
        nextStage,
        current.operationId
      );
    } else {
      current.status = 'completed';
      current.currentStage = 'completed';
      current.completedAt = completedAt;
      current.trigger = null;
      persistInvoiceDeploymentState_(current);
      updateInvoiceDeploymentReceipt_(current);
      deleteInvoiceDeploymentWorkerTriggers_();
      deleteInvoiceDeploymentRecoveryTriggers_();
      queueDeferredInvoiceWeeklySheetRefresh_(current);
    }

    const result = summarizeInvoiceDeploymentState_(current, false);
    Logger.log(JSON.stringify({
      event: 'invoice_configuration_deployment_stage_completed',
      operationId: current.operationId,
      stage: claimedStage,
      attempt: completedStage.attempts,
      configurationVersion: current.configurationVersion,
      configurationHash: current.configurationHash,
      ...result
    }));
    return result;
  } catch (error) {
    const current = readInvoiceDeploymentState_();
    let retryScheduled = false;
    if (error && error.reportTriggerScheduling && claimedState && current && claimedStage &&
        current.operationId === claimedState.operationId && current.stages[claimedStage].status === 'completed') {
      claimedStage = current.current_stage || current.currentStage;
      if (!current.stages[claimedStage]) throw error;
    }


    if (claimedState && current && current.operationId === claimedState.operationId && claimedStage) {
      const failedAt = new Date().toISOString();
      const stageState = current.stages[claimedStage];
      const errorMessage = String(error && error.message || error);
      retryScheduled = Number(stageState.attempts || 0) < INVOICE_OPERATIONAL_DEPLOYMENT.maxStageAttempts;

      stageState.error = errorMessage;
      stageState.completedAt = failedAt;
      stageState.lastAttempt = {
        stage: claimedStage,
        attempt: Number(stageState.attempts || 0),
        retryScheduled: retryScheduled,
        error: errorMessage,
        completedAt: failedAt
      };
      current.lastAttempt = stageState.lastAttempt;
      current.updatedAt = failedAt;
      current.lastError = errorMessage;
      current.trigger = null;

      if (retryScheduled) {
        stageState.status = 'pending';
        current.status = 'pending';
        current.currentStage = claimedStage;
      } else {
        stageState.status = 'failed';
        current.status = 'failed';
        current.currentStage = claimedStage;
      }

      persistInvoiceDeploymentState_(current);
      updateInvoiceDeploymentReceipt_(current);
      if (retryScheduled) {
        retryScheduled = tryReportDeploymentRetry_(() => {
        scheduleInvoiceDeploymentWorker_(
          INVOICE_OPERATIONAL_DEPLOYMENT.failureRetryDelayMs,
          claimedStage,
          current.operationId
        );
        }, current, claimedStage, persistInvoiceDeploymentState_, updateInvoiceDeploymentReceipt_);
      } else {
        deleteInvoiceDeploymentWorkerTriggers_();
        deleteInvoiceDeploymentRecoveryTriggers_();
        queueDeferredInvoiceWeeklySheetRefresh_(current);
      }
    }

    Logger.log(JSON.stringify({
      event: 'invoice_configuration_deployment_stage_failed',
      operationId: claimedState && claimedState.operationId || null,
      stage: claimedStage,
      attempt: claimedState && claimedStage && claimedState.stages[claimedStage]
        ? claimedState.stages[claimedStage].attempts
        : null,
      retryScheduled: retryScheduled,
      error: String(error && error.message || error)
    }));

    if (retryScheduled) {
      return {
        status: 'retry_scheduled',
        operationId: claimedState.operationId,
        stage: claimedStage,
        attempt: claimedState.stages[claimedStage].attempts,
        retryScheduled: true,
        error: String(error && error.message || error)
      };
    }
    throw error;
  } finally {
    lock.releaseLock();
  }
}

function executeInvoiceDeploymentStage_(stage, state) {
  if (stage === 'bigquery') {
    const configuration = validateInvoiceEntityConfiguration_(
      state.configuration,
      state.configurationVersion
    );
    if (configuration.configuration_hash !== state.configurationHash) {
      throw new Error('Deployment configuration hash no longer matches the queued operation.');
    }

    const result = executeInvoiceRollingBigQuerySnapshot_({
      source: 'configuration_push_operation',
      configuration: configuration
    });
    validateInvoiceBigQueryDeploymentResult_(result);
    return result;
  }

  if (stage === 'data_source_sheets') {
    return refreshInvoiceConnectedSheetsStage_('data_source_sheets', null, state);
  }
  if (stage === 'extracts') {
    return refreshInvoiceConnectedSheetsStage_('extracts', null, state);
  }
  throw new Error('Unsupported Invoice deployment stage: ' + stage);
}

function validateInvoiceBigQueryDeploymentResult_(result) {
  const expectedRowCount = Number(result && result.hierarchyValidation && result.hierarchyValidation.rowCount || 0);
  const actualRowCount = Number(result && result.verification && result.verification.rowCount || 0);
  const missingKeyCount = Number(result && result.verification && (
    result.verification.missingKeyCount !== undefined
      ? result.verification.missingKeyCount
      : result.verification.invalidKeyCount
  ) || 0);
  const distinctKeyCount = Number(result && result.verification && (
    result.verification.distinctIdempotencyKeyCount !== undefined
      ? result.verification.distinctIdempotencyKeyCount
      : result.hierarchyValidation && result.hierarchyValidation.uniqueIdempotencyKeyCount
  ) || 0);

  const failures = [];
  if (!result || !result.schemaValidation || result.schemaValidation.status !== 'passed') {
    failures.push('schemaValidation.status must be passed.');
  }
  if (!result || !result.loadResult || result.loadResult.state !== 'DONE') {
    failures.push('loadResult.state must be DONE.');
  }
  if (!result || !result.verification || result.verification.status !== 'passed') {
    failures.push('verification.status must be passed.');
  }
  if (expectedRowCount !== actualRowCount) {
    failures.push('Expected and actual row counts do not match.');
  }
  if (missingKeyCount !== 0) failures.push('missingKeyCount must be 0.');
  if (distinctKeyCount !== expectedRowCount) {
    failures.push('Distinct idempotency key count must equal expected row count.');
  }

  if (failures.length) {
    throw new Error('Invoice BigQuery deployment validation failed: ' + JSON.stringify({
      failures: failures,
      expectedRowCount: expectedRowCount,
      actualRowCount: actualRowCount,
      missingKeyCount: missingKeyCount,
      distinctKeyCount: distinctKeyCount
    }));
  }

  return {
    status: 'passed',
    expectedRowCount: expectedRowCount,
    actualRowCount: actualRowCount,
    missingKeyCount: missingKeyCount,
    distinctKeyCount: distinctKeyCount
  };
}

/**
 * Returns the reviewed Invoice schema and consumption-view changes without
 * mutating BigQuery. Production deployment remains an explicit, separate step.
 */
function getInvoiceConsumptionDeploymentPlan() {
  return {
    status: 'planned',
    modifiesBigQuery: false,
    schemaChanges: [
      'ALTER TABLE `qbo-gateway-reporting.raw.invoice_snapshots` ADD COLUMN IF NOT EXISTS PrivateNote STRING',
      'ALTER TABLE `qbo-gateway-reporting.raw.invoice_snapshots` ADD COLUMN IF NOT EXISTS IsVoided BOOL',
      'ALTER TABLE `qbo-gateway-reporting.mart.mart_invoice` ADD COLUMN IF NOT EXISTS IsVisible BOOL'
    ],
    views: [
      {
        name: 'vw_invoice_reports',
        purpose: 'Canonical Invoice history excluding complete voided invoice hierarchies.',
        preservesRawVoidedRows: true,
        sql: buildInvoiceHistoryViewSql_()
      },
      {
        name: 'vw_latest_invoice_reports',
        purpose: 'Latest canonical Invoice week excluding complete voided invoice hierarchies.',
        preservesRawVoidedRows: true,
        sql: buildInvoiceLatestViewSql_()
      }
    ]
  };
}

function deployInvoiceConsumptionSchemaAndViews() {
  const plan = getInvoiceConsumptionDeploymentPlan();
  plan.schemaChanges.forEach(sql => runBigQuerySingleRowQuery_(sql));
  // Backfill before the views switch. All existing weeks remain represented in mart.
  runBigQuerySingleRowQuery_(buildInvoiceMartVisibilityBackfillSql_());
  plan.views.forEach(view => runBigQuerySingleRowQuery_(view.sql));
  const verification = verifyInvoiceConsumptionViews_();
  const result = { status: 'completed', verification: verification };
  Logger.log(JSON.stringify({ event: 'invoice_consumption_schema_and_views_deployed', ...result }));
  return result;
}

function buildInvoiceMartVisibilityBackfillSql_() {
  return [
    'UPDATE `qbo-gateway-reporting.mart.mart_invoice` AS invoices',
    'SET IsVisible = NOT EXISTS (',
    '  SELECT 1 FROM `qbo-gateway-reporting.raw.invoice_snapshots` AS voided_headers',
    '  WHERE voided_headers.SnapshotWeek = invoices.SnapshotWeek',
    '    AND voided_headers.ClientId = invoices.ClientId',
    '    AND voided_headers.InvoiceId = invoices.InvoiceId',
    "    AND voided_headers.RecordType = 'HEADER'",
    '    AND COALESCE(voided_headers.IsVoided, FALSE)',
    ') WHERE invoices.IsVisible IS NULL'
  ].join('\n');
}

function buildInvoiceViewColumns_(alias) {
  const prefix = alias ? alias + '.' : '';
  return [
    '  ' + prefix + 'SnapshotWeek,',
    '  ' + prefix + 'SnapshotDate,',
    '  ' + prefix + 'RecordType,',
    '  ' + prefix + 'RecordOrder,',
    '  ' + prefix + 'Entity,',
    '  ' + prefix + 'ClientName,',
    '  ' + prefix + 'InvoiceId,',
    '  ' + prefix + 'DocNumber,',
    '  ' + prefix + 'TxnDate,',
    '  ' + prefix + 'DueDate,',
    '  ' + prefix + 'CustomerName,',
    '  ' + prefix + 'CurrencyCode,',
    '  ' + prefix + 'SalesTermName,',
    '  ' + prefix + 'DepartmentName,',
    '  ' + prefix + 'BillEmail,',
    '  ' + prefix + 'TotalAmount,',
    '  ' + prefix + 'Balance,',
    '  ' + prefix + 'PaymentStatus,',
    '  ' + prefix + 'LineNumber,',
    '  ' + prefix + 'Description,',
    '  ' + prefix + 'ItemName,',
    '  ' + prefix + 'Quantity,',
    '  ' + prefix + 'UnitPrice,',
    '  ' + prefix + 'LineAmountSigned,',
    '  ' + prefix + 'AccountName,',
    '  ' + prefix + 'ClassName,',
    '  ' + prefix + 'DiscountPercent,',
    '  ' + prefix + 'DiscountAccountName,',
    '  ' + prefix + 'LinkedTxnTypes,',
    '  ' + prefix + 'BillAddress,',
    '  ' + prefix + 'ShipAddress,',
    '  ' + prefix + 'ShipFromAddress,',
    '  ' + prefix + 'idempotency_key,',
    '  ' + prefix + 'ClientId,',
    '  ' + prefix + 'LoadedAt'
  ];
}

function buildInvoiceActiveHierarchyPredicate_(rowAlias) {
  return [
    'NOT EXISTS (',
    '  SELECT 1',
    '  FROM `qbo-gateway-reporting.raw.invoice_snapshots` AS voided_headers',
    '  WHERE voided_headers.SnapshotWeek = ' + rowAlias + '.SnapshotWeek',
    '    AND voided_headers.ClientId = ' + rowAlias + '.ClientId',
    '    AND voided_headers.InvoiceId = ' + rowAlias + '.InvoiceId',
    "    AND voided_headers.RecordType = 'HEADER'",
    '    AND COALESCE(voided_headers.IsVoided, FALSE)',
    ')'
  ];
}

function buildInvoiceHistoryViewSql_() {
  return [
    'CREATE OR REPLACE VIEW `qbo-gateway-reporting.views.vw_invoice_reports` AS',
    'SELECT',
    ...buildInvoiceViewColumns_('invoices'),
    'FROM `qbo-gateway-reporting.mart.mart_invoice` AS invoices',
    'WHERE invoices.IsVisible',
    'ORDER BY',
    '  invoices.SnapshotWeek DESC,',
    '  invoices.SnapshotDate DESC,',
    '  invoices.Entity,',
    '  invoices.ClientName,',
    '  invoices.InvoiceId,',
    '  invoices.RecordOrder'
  ].join('\n');
}

function buildInvoiceLatestViewSql_() {
  return [
    'CREATE OR REPLACE VIEW `qbo-gateway-reporting.views.vw_latest_invoice_reports` AS',
    'WITH latest_snapshot AS (',
    '  SELECT MAX(SnapshotWeek) AS SnapshotWeek',
    '  FROM `qbo-gateway-reporting.mart.mart_invoice`',
    ')',
    'SELECT',
    ...buildInvoiceViewColumns_('invoices'),
    'FROM `qbo-gateway-reporting.mart.mart_invoice` AS invoices',
    'INNER JOIN latest_snapshot',
    '  ON invoices.SnapshotWeek = latest_snapshot.SnapshotWeek',
    'WHERE invoices.IsVisible',
    'ORDER BY',
    '  invoices.SnapshotWeek DESC,',
    '  invoices.SnapshotDate DESC,',
    '  invoices.Entity,',
    '  invoices.ClientName,',
    '  invoices.InvoiceId,',
    '  invoices.RecordOrder'
  ].join('\n');
}

function verifyInvoiceConsumptionViews_() {
  const result = runBigQuerySingleRowQuery_([
    'WITH metadata AS (',
    '  SELECT table_name, view_definition',
    '  FROM `qbo-gateway-reporting.views.INFORMATION_SCHEMA.VIEWS`',
    "  WHERE table_name IN ('vw_invoice_reports', 'vw_latest_invoice_reports')",
    '), active_raw AS (',
    '  SELECT invoices.*',
    '  FROM `qbo-gateway-reporting.raw.invoice_snapshots` AS invoices',
    '  WHERE ' + buildInvoiceActiveHierarchyPredicate_('invoices').join('\n'),
    '), latest_snapshot AS (',
    '  SELECT MAX(SnapshotWeek) AS SnapshotWeek',
    '  FROM `qbo-gateway-reporting.mart.mart_invoice`',
    '), voided_invoice_keys AS (',
    '  SELECT DISTINCT SnapshotWeek, ClientId, InvoiceId',
    '  FROM `qbo-gateway-reporting.raw.invoice_snapshots`',
    "  WHERE RecordType = 'HEADER' AND COALESCE(IsVoided, FALSE)",
    ')',
    'SELECT',
    '  (SELECT COUNT(*) FROM metadata) = 2 AS views_exist,',
    "  (SELECT COUNTIF(STRPOS(LOWER(view_definition), 'invoices.isvisible') > 0 AND STRPOS(LOWER(view_definition), 'voided_headers') = 0 AND STRPOS(LOWER(view_definition), '.raw.') = 0) FROM metadata) = 2 AS exclude_voided,",
    '  (SELECT COUNT(*) FROM `qbo-gateway-reporting.views.vw_invoice_reports`) AS history_actual_rows,',
    '  (SELECT COUNT(*) FROM active_raw) AS history_expected_rows,',
    '  (SELECT COUNT(*) FROM `qbo-gateway-reporting.views.vw_latest_invoice_reports`) AS latest_actual_rows,',
    '  (SELECT COUNT(*) FROM active_raw, latest_snapshot WHERE active_raw.SnapshotWeek = latest_snapshot.SnapshotWeek) AS latest_expected_rows,',
    '  (SELECT COUNT(*) FROM `qbo-gateway-reporting.mart.mart_invoice` WHERE IsVisible IS NULL) AS unresolved_mart_rows,',
    '  (SELECT COUNT(*)',
    '   FROM `qbo-gateway-reporting.views.vw_invoice_reports` AS visible',
    '   INNER JOIN voided_invoice_keys USING (SnapshotWeek, ClientId, InvoiceId)) AS visible_voided_rows',
    'FROM metadata LIMIT 1'
  ].join('\n'));
  const verification = {
    viewsExist: String(result.views_exist) === 'true',
    excludeVoided: String(result.exclude_voided) === 'true',
    historyActualRows: Number(result.history_actual_rows || 0),
    historyExpectedRows: Number(result.history_expected_rows || 0),
    latestActualRows: Number(result.latest_actual_rows || 0),
    latestExpectedRows: Number(result.latest_expected_rows || 0),
    visibleVoidedRows: Number(result.visible_voided_rows || 0),
    unresolvedMartRows: Number(result.unresolved_mart_rows || 0)
  };
  if (
    !verification.viewsExist ||
    !verification.excludeVoided ||
    verification.historyActualRows !== verification.historyExpectedRows ||
    verification.latestActualRows !== verification.latestExpectedRows ||
    verification.visibleVoidedRows !== 0 ||
    verification.unresolvedMartRows !== 0
  ) {
    throw new Error('Invoice consumption view validation failed: ' + JSON.stringify(verification));
  }
  return { status: 'passed', ...verification };
}

function refreshInvoiceConnectedSheetsPipeline_(spreadsheet) {
  const sourceSheets = refreshInvoiceConnectedSheetsStage_('data_source_sheets', spreadsheet);
  const extracts = refreshInvoiceConnectedSheetsStage_('extracts', spreadsheet);
  return {
    status: 'passed',
    refreshedObjectCount: sourceSheets.refreshedObjectCount + extracts.refreshedObjectCount,
    stages: { dataSourceSheets: sourceSheets, extracts: extracts }
  };
}

function refreshInvoiceConnectedSheetsStage_(stage, spreadsheetOverride, operationState) {
  const spreadsheet = spreadsheetOverride || getInvoiceReportSpreadsheet_();
  SpreadsheetApp.enableBigQueryExecution();
  const targets = getInvoiceConnectedSheetTargets_(spreadsheet, stage);
  const stageState = operationState && operationState.stages && operationState.stages[stage];
  if (!stageState || !stageState.refreshIssuedAt) {
    targets.forEach(target => target.refresh());
    if (stageState) {
      const current = readInvoiceDeploymentState_();
      if (current && current.operationId === operationState.operationId) {
        current.stages[stage].refreshIssuedAt = new Date().toISOString();
        persistInvoiceDeploymentState_(current);
        stageState.refreshIssuedAt = current.stages[stage].refreshIssuedAt;
      }
    } else {
      spreadsheet.waitForAllDataExecutionsCompletion(INVOICE_CONNECTED_SHEETS_CONFIG.timeoutSeconds);
    }
  }

  const executions = targets.map(target => {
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

  const failures = executions.filter(execution =>
    execution.errorCode !== 'NONE' || execution.truncated === true ||
    ['ERROR', 'FAILED', 'CANCELLED'].includes(execution.state)
  );
  if (failures.length) {
    throw new Error('Invoice Connected Sheets stage failed: ' + JSON.stringify({ stage: stage, failures: failures }));
  }
  if (stageState && executions.some(execution =>
    execution.state !== 'SUCCESS' || !execution.lastRefreshedAt ||
    Date.parse(execution.lastRefreshedAt) < Date.parse(stageState.refreshRequestedAt)
  )) return { status: 'pending', stage: stage, executions: executions };

  const result = {
    status: 'passed',
    stage: stage,
    refreshedObjectCount: executions.length,
    executions: executions
  };
  Logger.log(JSON.stringify({ event: 'invoice_connected_sheets_stage_completed', ...result }));
  return result;
}

function getInvoiceConnectedSheetTargets_(spreadsheet, stage) {
  let targets;
  let configuredNames;

  if (stage === 'data_source_sheets') {
    configuredNames = INVOICE_CONNECTED_SHEETS_CONFIG.sourceSheets || [];
    targets = spreadsheet.getDataSourceSheets().map(source => ({
      name: source.asSheet().getName(),
      type: 'data_source_sheet',
      refresh: () => source.refreshData(),
      getStatus: () => source.getStatus()
    }));
  } else if (stage === 'extracts') {
    configuredNames = INVOICE_CONNECTED_SHEETS_CONFIG.extractSheets || [];
    targets = spreadsheet.getDataSourceTables().map(extract => ({
      name: extract.getRange().getSheet().getName(),
      type: 'extract',
      refresh: () => extract.refreshData(),
      getStatus: () => extract.getStatus()
    }));
  } else {
    throw new Error('Unsupported Connected Sheets stage: ' + stage);
  }

  if (configuredNames.length) {
    targets = targets.filter(target => configuredNames.includes(target.name));
    const counts = {};
    targets.forEach(target => counts[target.name] = (counts[target.name] || 0) + 1);
    const missing = configuredNames.filter(name => !counts[name]);
    const duplicates = Object.keys(counts).filter(name => counts[name] !== 1);
    if (missing.length || duplicates.length) {
      throw new Error('Invoice data source object validation failed: ' + JSON.stringify({
        stage: stage,
        missing: missing,
        duplicates: duplicates,
        counts: counts
      }));
    }
  }

  if (!targets.length) {
    throw new Error('No Invoice Connected Sheets objects were found for stage=' + stage + '.');
  }
  return targets;
}

function getInvoiceReportSpreadsheet_() {
  const properties = PropertiesService.getScriptProperties();
  const configuredId = String(
    properties.getProperty(INVOICE_OPERATIONAL_DEPLOYMENT.reportSpreadsheetIdProperty) || ''
  ).trim();
  if (configuredId) return SpreadsheetApp.openById(configuredId);

  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error('Missing Script Property: ' + INVOICE_OPERATIONAL_DEPLOYMENT.reportSpreadsheetIdProperty);
  }
  properties.setProperty(INVOICE_OPERATIONAL_DEPLOYMENT.reportSpreadsheetIdProperty, active.getId());
  return active;
}

function getNextInvoiceDeploymentStage_(state) {
  const sequence = ['bigquery', 'data_source_sheets', 'extracts'];
  for (let index = 0; index < sequence.length; index++) {
    const stage = sequence[index];
    const status = state && state.stages && state.stages[stage] && state.stages[stage].status;
    if (status === 'pending' || status === 'processing') return stage;
  }
  return null;
}

function readInvoiceDeploymentState_() {
  const serialized = PropertiesService.getScriptProperties().getProperty(
    INVOICE_OPERATIONAL_DEPLOYMENT.statePropertyKey
  );
  if (!serialized) return null;

  try {
    const state = JSON.parse(serialized);
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      throw new Error('State is not an object.');
    }
    if (String(state.reportKey || '') !== INVOICE_ENTITY_CONTROL.reportKey) {
      throw new Error('Unexpected reportKey.');
    }
    if (!String(state.operationId || '').trim()) throw new Error('Missing operationId.');
    return state;
  } catch (error) {
    throw new Error('Invalid Invoice deployment state: ' + error.message);
  }
}

function persistInvoiceDeploymentState_(state) {
  const serialized = JSON.stringify(state);
  const byteCount = Utilities.newBlob(serialized).getBytes().length;
  if (byteCount > INVOICE_OPERATIONAL_DEPLOYMENT.maxStateBytes) {
    throw new Error('Invoice deployment state exceeds the Script Property limit. Bytes=' + byteCount);
  }
  PropertiesService.getScriptProperties().setProperty(
    INVOICE_OPERATIONAL_DEPLOYMENT.statePropertyKey,
    serialized
  );
  return { byteCount: byteCount };
}

function scheduleInvoiceDeploymentWorker_(delayMs, stage, operationId) {
  const scheduled = replaceReportDeploymentTrigger_(INVOICE_OPERATIONAL_DEPLOYMENT.workerHandler, delayMs);
  const normalizedDelayMs = scheduled.delayMs;
  const deletedTriggerCount = scheduled.deletedTriggerCount;

  const current = readInvoiceDeploymentState_();
  if (current && (!operationId || current.operationId === operationId) &&
      current.status !== 'completed' && current.status !== 'failed') {
    current.trigger = {
      triggerId: scheduled.triggerId,
      stage: stage || current.currentStage,
      scheduledAt: new Date().toISOString(),
      delayMs: normalizedDelayMs
    };
    current.updatedAt = new Date().toISOString();
    persistInvoiceDeploymentState_(current);
  }

  return {
    triggerId: scheduled.triggerId,
    delayMs: normalizedDelayMs,
    deletedTriggerCount: deletedTriggerCount
  };
}

function deleteInvoiceDeploymentWorkerTriggers_() {
  return cleanupReportDeploymentTriggers_(INVOICE_OPERATIONAL_DEPLOYMENT.workerHandler);
}

function ensureInvoiceDeploymentRecoveryTrigger_() {
  const existing = ScriptApp.getProjectTriggers().find(trigger =>
    trigger.getHandlerFunction() === INVOICE_OPERATIONAL_DEPLOYMENT.recoveryHandler
  );
  if (existing) return existing;
  return ScriptApp.newTrigger(INVOICE_OPERATIONAL_DEPLOYMENT.recoveryHandler)
    .timeBased().everyHours(1).create();
}

function deleteInvoiceDeploymentRecoveryTriggers_() {
  return cleanupReportDeploymentTriggers_(INVOICE_OPERATIONAL_DEPLOYMENT.recoveryHandler);
}

function recoverInvoiceConfigurationDeployment() {
  const state = readInvoiceDeploymentState_();
  if (!state || !['pending', 'processing'].includes(state.status)) {
    deleteInvoiceDeploymentRecoveryTriggers_();
    if (state) queueDeferredInvoiceWeeklySheetRefresh_(state);
    return { status: 'idle' };
  }
  const hasWorker = ScriptApp.getProjectTriggers().some(trigger =>
    trigger.getHandlerFunction() === INVOICE_OPERATIONAL_DEPLOYMENT.workerHandler
  );
  const updatedAt = Date.parse(state.updatedAt || '');
  const stale = !Number.isFinite(updatedAt) ||
    Date.now() - updatedAt >= INVOICE_OPERATIONAL_DEPLOYMENT.recoveryDelayMs;
  if (hasWorker && !stale) return { status: 'scheduled' };
  scheduleInvoiceDeploymentWorker_(INVOICE_OPERATIONAL_DEPLOYMENT.busyRetryDelayMs, state.currentStage, state.operationId);
  return { status: 'recovered', stage: state.currentStage };
}

function updateInvoiceDeploymentReceipt_(state) {
  const properties = PropertiesService.getScriptProperties();
  const serialized = properties.getProperty(INVOICE_ENTITY_CONTROL.pushReceiptProperty);
  if (!serialized) return null;

  let receipt;
  try {
    receipt = JSON.parse(serialized);
  } catch (error) {
    return null;
  }

  if (Number(receipt.configuration_version || 0) !== Number(state.configurationVersion || 0) ||
      String(receipt.configuration_hash || '') !== String(state.configurationHash || '')) {
    return null;
  }

  receipt.operation_id = state.operationId;
  receipt.deployment_status = state.status;
  receipt.current_stage = state.currentStage;
  receipt.deployment_updated_at = state.updatedAt;
  receipt.deployment_completed_at = state.completedAt || null;
  receipt.deployment_error = state.lastError || null;
  properties.setProperty(INVOICE_ENTITY_CONTROL.pushReceiptProperty, JSON.stringify(receipt));
  return receipt;
}

function compactInvoiceDeploymentStageResult_(stage, result) {
  if (stage === 'bigquery') {
    return {
      period: result.period,
      clientCount: result.clientCount,
      invoiceCount: result.hierarchyValidation && result.hierarchyValidation.invoiceCount || 0,
      expectedRowCount: result.hierarchyValidation && result.hierarchyValidation.rowCount || 0,
      actualRowCount: result.verification && result.verification.rowCount || 0,
      missingKeyCount: result.verification && (
        result.verification.missingKeyCount !== undefined
          ? result.verification.missingKeyCount
          : result.verification.invalidKeyCount
      ) || 0,
      distinctIdempotencyKeyCount: result.verification && result.verification.distinctIdempotencyKeyCount || 0,
      jobId: result.loadResult && result.loadResult.jobId || null,
      schemaValidationStatus: result.schemaValidation && result.schemaValidation.status || null,
      loadState: result.loadResult && result.loadResult.state || null,
      verificationStatus: result.verification && result.verification.status || null
    };
  }
  return {
    status: result.status,
    refreshedObjectCount: result.refreshedObjectCount,
    executions: result.executions
  };
}

function summarizeInvoiceDeploymentState_(state, queued) {
  return {
    queued: queued === true,
    operationId: state.operationId,
    status: state.status,
    currentStage: state.currentStage,
    configurationVersion: state.configurationVersion,
    configurationHash: state.configurationHash,
    attempts: state.attempts,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    completedAt: state.completedAt || null,
    lastError: state.lastError || null
  };
}


function resumeReportConfigurationDeployment(expectedVersion) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('Another report operation is running.');
  try {
    return resumeReportDeploymentState_(readInvoiceDeploymentState_(), expectedVersion,
      INVOICE_OPERATIONAL_DEPLOYMENT.staleProcessingSeconds, persistInvoiceDeploymentState_,
      updateInvoiceDeploymentReceipt_,
      () => scheduleInvoiceDeploymentWorker_(INVOICE_OPERATIONAL_DEPLOYMENT.nextStageDelayMs));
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
