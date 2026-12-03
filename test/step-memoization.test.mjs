import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { executeEnrichmentStepOnRecords } from '../dist/orchestrator/enrichment/runner.js';
import { runGenerateStep } from '../dist/orchestrator/generate/runner.js';
import { runComposeStep } from '../dist/orchestrator/compose/runner.js';
import { runScoreStage } from '../dist/orchestrator/scoring/stage-runner.js';
import { runPipelineDataflow } from '../dist/orchestrator/pipeline/dataflow.js';
import { ensureRecordColumns, openListDb, upsertRecord } from '../dist/orchestrator/runtime/db.js';
import { normalizeConfig } from '../dist/schemas/config.js';

const listDir = () => mkdtempSync(join(tmpdir(), 'agent-outbound-step-memoization-'));

const memoizedStep = (overrides = {}) => ({
  kind: 'enrich',
  id: 'expensive_lookup',
  inputs: {
    lookup_subject: { from: 'website' },
    lookup_mode: { value: 'primary' },
  },
  outputs: {
    lookup_result: { type: 'string', description: 'Settled lookup result.' },
  },
  ...overrides,
});

const currentRecord = (db) => db.prepare('SELECT * FROM records WHERE _row_id = ?').get('memoization-record');

const withDb = async (callback) => {
  const root = listDir();
  const db = openListDb({ listDir: root, readonly: false });
  ensureRecordColumns({ db, columns: ['website', 'lookup_result'] });
  upsertRecord({ db, row: { _row_id: 'memoization-record', business_name: 'Memo Inc.', website: 'https://one.example' } });
  try {
    return await callback({ db, root });
  } finally {
    db.close();
  }
};

const execute = ({ db, root, step, executeAction, force = false }) => executeEnrichmentStepOnRecords({
  db,
  listDir: root,
  config: { ai: {} },
  mcp: null,
  toolCatalog: null,
  step,
  rows: [currentRecord(db)],
  executeAction,
  force,
});

const memoizationPipelineYaml = ({ includeDomain = false } = {}) => `
ai:
  default_model: openrouter/anthropic/claude-haiku-4.5
sequences:
  default: { steps: [] }
pipeline:
  - kind: wait
    id: deferred_branch
    after: 99d
  - kind: review
    id: exa_only_review
    when: { match: all, conditions: [{ field: apollo_person_id, operator: matches, value: '^exa:' }] }
    depends_on: [deferred_branch]
    fields: [business_name]
  - kind: enrich
    id: verify_contact_email
    action: linkedin_company_resolution
    inputs: [linkedin_name, linkedin_headline, linkedin_urn, business_name, city, address, source_query, sourced_at]
    output_map:
      company_resolution: company_resolution
      ${includeDomain ? 'linkedin_company_url: linkedin_company_url' : ''}
    outputs:
      company_resolution: { type: string, description: Company resolution. }
      ${includeDomain ? 'linkedin_company_url: { type: string, description: LinkedIn company URL. }' : ''}
  - kind: filter
    id: corporate_email
    type: field_check
    on_fail: drop
    depends_on: [verify_contact_email]
    inputs: [${includeDomain ? 'linkedin_company_url' : 'company_resolution'}]
    conditions:
      - field: ${includeDomain ? 'linkedin_company_url' : 'company_resolution'}
        operator: is_not_empty
  - kind: review
    id: review_contact
    depends_on: [corporate_email]
    label: Contact review
    inputs: [company_resolution${includeDomain ? ', linkedin_company_url' : ''}]
    fields: [company_resolution${includeDomain ? ', linkedin_company_url' : ''}]
`;

const parkedReviewPipelineYaml = ({ includeInsertedStep = false } = {}) => `
ai:
  default_model: openrouter/anthropic/claude-haiku-4.5
sequences:
  default: { steps: [] }
pipeline:
  - kind: enrich
    id: settled_lookup
    action: linkedin_company_resolution
    output_map: { linkedin_company_url: linkedin_company_url }
    outputs: { linkedin_company_url: { type: string, description: Settled lookup result. } }
    inputs: [linkedin_name, linkedin_headline, linkedin_urn, business_name, city, address, source_query, sourced_at]
  ${includeInsertedStep ? `- kind: enrich
    id: inserted_lookup
    action: linkedin_company_resolution
    output_map: { company_resolution: company_resolution }
    outputs: { company_resolution: { type: string, description: Newly requested review value. } }
    inputs: [linkedin_name, linkedin_headline, linkedin_urn, business_name, city, address, source_query, sourced_at]` : ''}
  - kind: review
    id: approve_handoff
    depends_on: [${includeInsertedStep ? 'settled_lookup, inserted_lookup' : 'settled_lookup'}]
    fields: [linkedin_company_url${includeInsertedStep ? ', company_resolution' : ''}]
score:
  criteria: []
`;

test('enrich steps memoize by default and replay identical outputs for unchanged resolved inputs', async () => {
  let providerCalls = 0;
  const executeAction = async ({ record }) => {
    providerCalls += 1;
    return { outputs: { lookup_result: `result:${record.website}` }, usage: {} };
  };

  await withDb(async ({ db, root }) => {
    const step = memoizedStep();
    const first = await execute({ db, root, step, executeAction });
    const firstOutput = currentRecord(db).lookup_result;
    const second = await execute({ db, root, step, executeAction });

    assert.equal(first.processed, 1);
    assert.equal(second.memoization_hits, 1);
    assert.equal(second.non_execution_reasons['memoization-record'], 'memoization_hit');
    assert.equal(providerCalls, 1);
    assert.equal(currentRecord(db).lookup_result, firstOutput);
    assert.equal(db.prepare('SELECT cache_ttl_seconds FROM staleness WHERE record_id = ? AND step_id = ?')
      .get('memoization-record', step.id).cache_ttl_seconds, 90 * 86400);

    const forced = await execute({ db, root, step, executeAction, force: true });
    assert.equal(forced.processed, 1);
    assert.equal(providerCalls, 2, '--force bypasses a memoized result');
  });
});

test('adding a declared enrich output invalidates a memoized result while an unchanged declaration stays memoized', async () => {
  const provider = { calls: 0 };
  const executeAction = async ({ stepConfig }) => {
    provider.calls += 1;
    const outputs = { lookup_result: `result:${provider.calls}` };
    if (Object.hasOwn(stepConfig.outputs, 'lookup_domain')) outputs.lookup_domain = 'one.example';
    return { outputs, usage: {} };
  };

  await withDb(async ({ db, root }) => {
    const initial = memoizedStep();
    const withNewOutput = {
      ...initial,
      outputs: {
        ...initial.outputs,
        lookup_domain: { type: 'string', description: 'Domain from the settled lookup result.' },
      },
    };

    await execute({ db, root, step: initial, executeAction });
    const changed = await execute({ db, root, step: withNewOutput, executeAction });
    const unchanged = await execute({ db, root, step: withNewOutput, executeAction });

    assert.equal(changed.processed, 1);
    assert.equal(changed.memoization_hits, 0);
    assert.equal(currentRecord(db).lookup_domain, 'one.example');
    assert.equal(unchanged.memoization_hits, 1);
    assert.equal(provider.calls, 2);
  });
});

test('pipeline re-executes a passed enrich step after its declared output set changes', async () => {
  const root = listDir();
  const fixtureBefore = process.env.AO_PIPELINE_FIXTURE;
  writeFileSync(join(root, 'outbound.yaml'), memoizationPipelineYaml());
  const db = openListDb({ listDir: root, readonly: false });
  ensureRecordColumns({ db, columns: ['website', 'company_resolution', 'linkedin_company_url'] });
  upsertRecord({
    db,
    row: {
      _row_id: 'pipeline-memoization-record',
      business_name: 'Pipeline Memo Inc.',
      sequence_status: 'active',
      website: 'https://one.example',
    },
  });
  db.close();
  process.env.AO_PIPELINE_FIXTURE = '1';

  try {
    await runPipelineDataflow({ listDir: root });
    writeFileSync(join(root, 'outbound.yaml'), memoizationPipelineYaml({ includeDomain: true }));
    await runPipelineDataflow({ listDir: root });
    await runPipelineDataflow({ listDir: root });

    const check = openListDb({ listDir: root, readonly: true });
    const record = check.prepare('SELECT linkedin_company_url FROM records WHERE _row_id = ?')
      .get('pipeline-memoization-record');
    const enrichEvents = check.prepare(`
      SELECT reason FROM pipeline_events
      WHERE record_id = ? AND step_id = ? AND passed = 1
      ORDER BY rowid ASC
    `).all('pipeline-memoization-record', 'verify_contact_email');
    const toolExecutions = check.prepare(`
      SELECT COUNT(*) AS count FROM cost_events
      WHERE record_id = ? AND step_id = ?
    `).get('pipeline-memoization-record', 'pipeline_enrich:verify_contact_email');
    check.close();

    assert.equal(record.linkedin_company_url, 'https://www.linkedin.com/company/fixture');
    assert.deepEqual(enrichEvents.map((event) => event.reason), ['', '', 'memoization_hit']);
    assert.equal(toolExecutions.count, 2);
  } finally {
    if (fixtureBefore === undefined) delete process.env.AO_PIPELINE_FIXTURE;
    else process.env.AO_PIPELINE_FIXTURE = fixtureBefore;
  }
});

test('a pending review admits a newly inserted upstream enrich exactly once and dry-run predicts it', async () => {
  const root = listDir();
  const fixtureBefore = process.env.AO_PIPELINE_FIXTURE;
  writeFileSync(join(root, 'outbound.yaml'), parkedReviewPipelineYaml());
  const db = openListDb({ listDir: root, readonly: false });
  upsertRecord({
    db,
    row: { _row_id: 'parked-review-record', business_name: 'Parked Review Inc.', sequence_status: 'idle' },
  });
  db.close();
  process.env.AO_PIPELINE_FIXTURE = '1';

  try {
    await runPipelineDataflow({ listDir: root });
    writeFileSync(join(root, 'outbound.yaml'), parkedReviewPipelineYaml({ includeInsertedStep: true }));

    const preview = await runPipelineDataflow({ listDir: root, dryRun: true });
    const previewed = preview.steps.find((step) => step.id === 'inserted_lookup');
    assert.equal(previewed?.would_enrich, 1);

    const result = await runPipelineDataflow({ listDir: root });
    assert.equal(result.by_step.inserted_lookup, previewed.would_enrich);

    const check = openListDb({ listDir: root, readonly: true });
    const record = check.prepare('SELECT company_resolution FROM records WHERE _row_id = ?').get('parked-review-record');
    const executions = check.prepare(`
      SELECT COUNT(*) AS count FROM pipeline_events
      WHERE record_id = ? AND step_id = ? AND passed = 1
    `).get('parked-review-record', 'inserted_lookup');
    const awaiting = check.prepare(`
      SELECT COUNT(*) AS count FROM pipeline_events
      WHERE record_id = ? AND step_id = ? AND reason = 'awaiting_review'
    `).get('parked-review-record', 'approve_handoff');
    check.close();

    assert.equal(record.company_resolution, 'resolved');
    assert.equal(executions.count, 1);
    assert.equal(awaiting.count, 1, 'the record remains at the same pending review');
  } finally {
    if (fixtureBefore === undefined) delete process.env.AO_PIPELINE_FIXTURE;
    else process.env.AO_PIPELINE_FIXTURE = fixtureBefore;
  }
});

test('an approved review preserves its decision while an inserted enrich does not replay settled paid work', async () => {
  const root = listDir();
  const fixtureBefore = process.env.AO_PIPELINE_FIXTURE;
  writeFileSync(join(root, 'outbound.yaml'), parkedReviewPipelineYaml());
  const db = openListDb({ listDir: root, readonly: false });
  upsertRecord({
    db,
    row: { _row_id: 'approved-review-record', business_name: 'Approved Review Inc.', sequence_status: 'idle' },
  });
  db.close();
  process.env.AO_PIPELINE_FIXTURE = '1';

  try {
    await runPipelineDataflow({ listDir: root });
    const approvalDb = openListDb({ listDir: root, readonly: false });
    approvalDb.prepare(`
      INSERT INTO overrides (id, record_id, kind, step_id, reason, created_by, created_at)
      VALUES (?, ?, 'keep', 'approve_handoff', 'approved before pipeline update', 'review:approve_handoff', ?)
    `).run('approved-review-override', 'approved-review-record', new Date().toISOString());
    approvalDb.close();

    writeFileSync(join(root, 'outbound.yaml'), parkedReviewPipelineYaml({ includeInsertedStep: true }));
    await runPipelineDataflow({ listDir: root });

    const check = openListDb({ listDir: root, readonly: true });
    const settledExecutions = check.prepare(`
      SELECT COUNT(*) AS count FROM pipeline_events
      WHERE record_id = ? AND step_id = ? AND passed = 1
    `).get('approved-review-record', 'settled_lookup');
    const insertedExecutions = check.prepare(`
      SELECT COUNT(*) AS count FROM pipeline_events
      WHERE record_id = ? AND step_id = ? AND passed = 1
    `).get('approved-review-record', 'inserted_lookup');
    const decision = check.prepare(`
      SELECT kind FROM overrides WHERE record_id = ? AND step_id = ? AND (cleared_at IS NULL OR cleared_at = '')
    `).get('approved-review-record', 'approve_handoff');
    check.close();

    assert.equal(settledExecutions.count, 2, 'the second event is a memoization hit, not a tool replay');
    assert.equal(insertedExecutions.count, 1);
    assert.equal(decision.kind, 'keep');
  } finally {
    if (fixtureBefore === undefined) delete process.env.AO_PIPELINE_FIXTURE;
    else process.env.AO_PIPELINE_FIXTURE = fixtureBefore;
  }
});

test('memoize: false opts out and re-executes each time', async () => {
  let providerCalls = 0;
  const executeAction = async () => {
    providerCalls += 1;
    return { outputs: { lookup_result: `result:${providerCalls}` }, usage: {} };
  };

  await withDb(async ({ db, root }) => {
    const step = memoizedStep({ memoize: false });
    await execute({ db, root, step, executeAction });
    const second = await execute({ db, root, step, executeAction });

    assert.equal(second.processed, 1);
    assert.equal(second.memoization_hits, 0);
    assert.equal(providerCalls, 2);
    assert.equal(currentRecord(db).lookup_result, 'result:2');
  });
});

test('memoized enrich steps invalidate when a declared input changes', async () => {
  let providerCalls = 0;
  const executeAction = async ({ record }) => {
    providerCalls += 1;
    return { outputs: { lookup_result: `result:${record.website}` }, usage: {} };
  };

  await withDb(async ({ db, root }) => {
    const step = memoizedStep();
    await execute({ db, root, step, executeAction });
    upsertRecord({ db, row: { ...currentRecord(db), website: 'https://two.example' } });
    const second = await execute({ db, root, step, executeAction });

    assert.equal(second.processed, 1);
    assert.equal(providerCalls, 2);
    assert.equal(currentRecord(db).lookup_result, 'result:https://two.example');
  });
});

test('changing only tool arguments invalidates an enrich memoization result with byte-identical declared inputs', async () => {
  let providerCalls = 0;
  const executeAction = async () => {
    providerCalls += 1;
    return { outputs: { lookup_result: `result:${providerCalls}` }, usage: {} };
  };

  await withDb(async ({ db, root }) => {
    const onePage = memoizedStep({
      tool: { server: 'web', name: 'crawl_site' },
      args: { max_pages: 1 },
    });
    const eightPages = { ...onePage, args: { max_pages: 8 } };

    await execute({ db, root, step: onePage, executeAction });
    const second = await execute({ db, root, step: eightPages, executeAction });

    assert.equal(second.processed, 1);
    assert.equal(providerCalls, 2);
  });
});

test('changing only a model or description invalidates an enrich memoization result', async () => {
  let providerCalls = 0;
  const executeAction = async () => {
    providerCalls += 1;
    return { outputs: { lookup_result: `result:${providerCalls}` }, usage: {} };
  };

  await withDb(async ({ db, root }) => {
    const initial = memoizedStep({ model: 'openai/gpt-4.1-mini', description: 'Classify the supplied website.' });
    const changedModel = { ...initial, model: 'anthropic/claude-haiku-4.5' };
    const changedDescription = { ...changedModel, description: 'Classify the supplied website with full coverage.' };

    await execute({ db, root, step: initial, executeAction });
    await execute({ db, root, step: changedModel, executeAction });
    await execute({ db, root, step: changedDescription, executeAction });

    assert.equal(providerCalls, 3);
  });
});

// A tool_call enrich step shaped like a live lane's fetch step. executeAction is
// injected, so no tool runs; the fingerprint sees the step as configured.
const toolCallStep = (overrides = {}) => ({
  kind: 'enrich',
  id: 'fetch_site',
  action: 'tool_call',
  tool: { server: 'web', tools: ['FETCH_SITE'], effect: { class: 'data_lookup' } },
  inputs: ['website'],
  args_map: { url: 'website' },
  output_map: { lookup_result: 'value' },
  outputs: { lookup_result: { type: 'string', description: 'Fetched site value.' } },
  ...overrides,
});

const countingAction = () => {
  const provider = { calls: 0 };
  provider.executeAction = async () => {
    provider.calls += 1;
    return { outputs: { lookup_result: `result:${provider.calls}` }, usage: {} };
  };
  return provider;
};

const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

/** Runs `before` then `after` on one record and returns how many times the action ran. */
const callsAcrossEdit = (before, after) => withDb(async ({ db, root }) => {
  const provider = countingAction();
  await execute({ db, root, step: before, executeAction: provider.executeAction });
  await execute({ db, root, step: after, executeAction: provider.executeAction });
  return provider.calls;
});

// Scheduling-only keys decide how many calls run at once and in what order, not
// what a call receives or what a model step's prompt says (they are left out of
// its step_json). Editing one keeps a memoized result on both kinds of step: a
// re-run re-bills every record already through the step.
const schedulingEdits = [
  ['adding concurrency', (step) => step, (step) => ({ ...step, concurrency: 3 })],
  ['changing concurrency', (step) => ({ ...step, concurrency: 3 }), (step) => ({ ...step, concurrency: 5 })],
  ['removing concurrency', (step) => ({ ...step, concurrency: 3 }), (step) => without(step, 'concurrency')],
  ['adding depends_on', (step) => step, (step) => ({ ...step, depends_on: ['find_website'] })],
  ['adding runs_after', (step) => step, (step) => ({ ...step, runs_after: ['find_website'] })],
];

for (const [edit, before, after] of schedulingEdits) {
  test(`${edit} keeps a memoized tool_call result and a memoized model enrich result`, async () => {
    assert.equal(await callsAcrossEdit(before(toolCallStep()), after(toolCallStep())), 1, 'tool_call must be a memoization hit');
    assert.equal(await callsAcrossEdit(before(memoizedStep()), after(memoizedStep())), 1, 'model enrich step must be a memoization hit');
  });
}

// The model step's prompt renders the stepConfig its action receives
// (step_json), so that config must leave out exactly what the fingerprint
// leaves out. Actions with their own handler get their config untouched.
const SCHEDULING = { concurrency: 3, depends_on: ['find_website'], runs_after: ['load_context'] };
const handedConfigCases = [
  ['a model enrich step', undefined, 'stripped'],
  ...['tool_call', 'decision_makers', 'email_verification', 'linkedin_company_resolution', 'policy_apply']
    .map((action) => [`action: ${action}`, action, 'unchanged']),
];

for (const [label, action, expected] of handedConfigCases) {
  test(`${label} hands its action a step config with scheduling keys ${expected === 'stripped' ? 'removed and nothing else changed' : 'intact'}`, async () => {
    const plain = memoizedStep({ ...(action ? { action } : {}), description: 'Classify the supplied website.', model: 'openrouter/anthropic/claude-haiku-4.5' });
    const step = { ...plain, ...SCHEDULING };
    let handed;
    await withDb(({ db, root }) => execute({
      db,
      root,
      step,
      executeAction: async ({ stepConfig }) => {
        handed = stepConfig;
        return { outputs: { lookup_result: 'ok' }, usage: {} };
      },
    }));
    assert.deepEqual(handed, expected === 'stripped' ? plain : step);
  });
}

test('a tool_call result memoized under the full-definition hash (before the exclusion) stays memoized', async () => {
  // The dep_hash that 322b71f, the last build before scheduling keys were
  // excluded, wrote for toolCallStep({ concurrency: 3 }) on this record. Live
  // memo rows carry hashes of this form. If this test goes red, every such row
  // on a tool_call step with a scheduling key goes stale and re-bills.
  const FULL_DEFINITION_HASH = '6d1bf2652eb483a6c7a5ee34d59c09ef9b9a5aad3c961dcd163b61c9c0ad5dc3';
  await withDb(async ({ db, root }) => {
    const provider = countingAction();
    const step = toolCallStep({ concurrency: 3 });
    await execute({ db, root, step, executeAction: provider.executeAction });
    const written = db.prepare('SELECT dep_hash FROM staleness WHERE record_id = ? AND step_id = ?')
      .get('memoization-record', step.id);
    assert.notEqual(written.dep_hash, FULL_DEFINITION_HASH, 'new executions write the stripped hash');
    db.prepare('UPDATE staleness SET dep_hash = ?, input_hash = ? WHERE record_id = ? AND step_id = ?')
      .run(FULL_DEFINITION_HASH, FULL_DEFINITION_HASH, 'memoization-record', step.id);

    const second = await execute({ db, root, step, executeAction: provider.executeAction });

    assert.equal(second.memoization_hits, 1);
    assert.equal(provider.calls, 1);
  });
});

// The live-lane pattern: `concurrency:` was added to steps that already had
// `depends_on`, so their rows hash the current definition minus `concurrency`
// alone. Each literal is the dep_hash the build that wrote those rows actually
// wrote for the `written` step on this record (model steps: 5e74bc0, the last
// build before they were stripped; tool_call: 322b71f, the last build before
// they were). If one goes red, every such live row goes stale and re-bills.
//
// Every other key is part of what the call is (or, for a model step, what its
// prompt says), so editing it re-runs the step: from a row written today and
// from a pre-concurrency row alike. The steps carry `concurrency` and
// `depends_on`, so the exclusion is active during each material edit.
const PROMPT_BODY = 'Decide whether the business fits.\n';
const preConcurrencyRows = [
  {
    kind: 'model enrich',
    written: memoizedStep({ prompt_file: 'qualify.md', depends_on: ['find_website'] }),
    hash: '262695ad251af8c52d0f0b86a95ebaae37c0094801d113373dfadc6512d883e4',
    materialEdits: [
      ['description (inline prompt)', (step) => ({ ...step, description: 'Classify the supplied website.' })],
      ['model', (step) => ({ ...step, model: 'openrouter/anthropic/claude-sonnet-4.5' })],
      ['outputs', (step) => ({ ...step, outputs: { lookup_result: { type: 'string', description: 'Qualification verdict.' } } })],
      ['prompt_file body', (step, root) => { writeFileSync(join(root, 'qualify.md'), `${PROMPT_BODY}Only answer yes or no.\n`); return step; }],
    ],
  },
  {
    kind: 'tool_call',
    written: toolCallStep({ depends_on: ['find_website'] }),
    hash: 'b1ced8912ce933e9fe89a72abb1f0b90e5fb06ae46e8b6b259874be85345868a',
    materialEdits: [
      ['args_map', (step) => ({ ...step, args_map: { site_url: 'website' } })],
      ['outputs', (step) => ({ ...step, outputs: { lookup_result: { type: 'string', description: 'Fetched homepage text.' } } })],
      ['output_map', (step) => ({ ...step, output_map: { lookup_result: 'data.value' } })],
      ['description', (step) => ({ ...step, description: 'Fetch the homepage.' })],
    ],
  },
];

/**
 * Runs `written` plus `concurrency: 3` on the record. With `preConcurrency`,
 * its staleness row is then replaced by the one the pre-exclusion build wrote
 * for `written`. Runs the step again after `edit` and returns that run's
 * summary and how many times the action ran in it.
 */
const runAgain = ({ written, hash }, { preConcurrency, edit = (step) => step }) => withDb(async ({ db, root }) => {
  writeFileSync(join(root, 'qualify.md'), PROMPT_BODY);
  const provider = countingAction();
  const current = { ...written, concurrency: 3 };
  await execute({ db, root, step: current, executeAction: provider.executeAction });
  if (preConcurrency) {
    const row = db.prepare('SELECT dep_hash FROM staleness WHERE record_id = ? AND step_id = ?').get('memoization-record', written.id);
    assert.notEqual(row.dep_hash, hash, 'new executions write the stripped hash');
    db.prepare('UPDATE staleness SET dep_hash = ?, input_hash = ? WHERE record_id = ? AND step_id = ?')
      .run(hash, hash, 'memoization-record', written.id);
  }
  const summary = await execute({ db, root, step: edit(current, root), executeAction: provider.executeAction });
  return { summary, calls: provider.calls - 1 };
});

for (const row of preConcurrencyRows) {
  test(`a ${row.kind} result memoized before concurrency was added to a step with depends_on stays memoized`, async () => {
    const { summary, calls } = await runAgain(row, { preConcurrency: true });
    assert.equal(summary.memoization_hits, 1);
    assert.equal(calls, 0);
  });

  for (const [key, edit] of row.materialEdits) {
    for (const preConcurrency of [false, true]) {
      test(`editing ${key} re-runs a memoized ${row.kind} result written ${preConcurrency ? 'before concurrency was added' : 'by this build'}`, async () => {
        const { summary, calls } = await runAgain(row, { preConcurrency, edit });
        assert.equal(summary.memoization_hits, 0);
        assert.equal(calls, 1);
      });
    }
  }
}

test('v1 memoization entries never serve results under the v2 fingerprint scheme', async () => {
  let providerCalls = 0;
  const executeAction = async () => {
    providerCalls += 1;
    return { outputs: { lookup_result: `result:${providerCalls}` }, usage: {} };
  };

  await withDb(async ({ db, root }) => {
    const step = memoizedStep();
    await execute({ db, root, step, executeAction });
    db.prepare('UPDATE staleness SET policy_hash = ? WHERE record_id = ? AND step_id = ?')
      .run('step-memoization-v1', 'memoization-record', step.id);

    const second = await execute({ db, root, step, executeAction });

    assert.equal(second.processed, 1);
    assert.equal(providerCalls, 2);
  });
});

test('memoized enrich steps never cache provider errors', async () => {
  let providerCalls = 0;
  const executeAction = async () => {
    providerCalls += 1;
    throw new Error('temporary provider outage');
  };

  await withDb(async ({ db, root }) => {
    const step = memoizedStep();
    const first = await execute({ db, root, step, executeAction });
    const callsAfterFirstRun = providerCalls;
    const second = await execute({ db, root, step, executeAction });

    assert.equal(first.failed, 1);
    assert.equal(second.failed, 1);
    // An unknown (not timed-out, not non-retryable) error keeps its in-process
    // second attempt, and the next run calls the provider again.
    assert.equal(callsAfterFirstRun, 2, 'an unknown error gets one in-process second attempt');
    assert.equal(providerCalls, 4, 'the next run must call the provider again');
    assert.equal(db.prepare('SELECT 1 FROM staleness WHERE record_id = ? AND step_id = ?')
      .get('memoization-record', step.id), undefined);
  });
});

test('memoization config rejects unknown keys', () => {
  const valid = normalizeConfig({ pipeline: [memoizedStep({ memoize: { ttl_days: 30 } })] });
  const validKinds = normalizeConfig({ pipeline: [
    {
      kind: 'generate', id: 'memoized_generate_config', inputs: ['website'], memoize: {},
      outputs: { generated_result: { type: 'string', description: 'Generated result.' } },
    },
    {
      kind: 'score', id: 'memoized_score_config', key: 'fit', model: 'openrouter/anthropic/claude-haiku-4.5', memoize: {},
      inputs: ['website'], criteria: [],
      outputs: { fit_score: { type: 'number' }, fit_breakdown: { type: 'json' }, fit_reasoning: { type: 'string' } },
    },
    {
      kind: 'compose', id: 'memoized_compose_config', model: 'openrouter/anthropic/claude-haiku-4.5', memoize: {},
      inputs: { subject: { from: 'website' } }, structure: { headline: 'Headline.' }, length: { max_words: 10 },
      outputs: { headline: { type: 'string', description: 'Headline.' } },
    },
  ] });
  const invalid = normalizeConfig({ pipeline: [memoizedStep({ memoize: { ttl_dyas: 30 } })] });
  const optOut = normalizeConfig({ pipeline: [memoizedStep({ memoize: false })] });

  assert.deepEqual(valid.errors, []);
  assert.deepEqual(validKinds.errors, []);
  assert.deepEqual(optOut.errors, []);
  assert.ok(invalid.errors.length > 0);
  assert.match(invalid.error, /ttl_dyas|Unrecognized key/i);
});

test('side-effecting send steps cannot enable memoization', () => {
  const result = normalizeConfig({ pipeline: [{
    kind: 'send_email',
    id: 'external_send',
    side_effecting: true,
    memoize: {},
    inputs: [],
  }] });

  assert.ok(result.errors.length > 0);
  assert.match(result.error, /memoization.*side-effecting|Expected never/i);
});

test('memoized generate steps replay their settled output and re-execute when a declared input changes', async () => {
  let providerCalls = 0;
  const step = {
    kind: 'generate',
    id: 'memoized_generate',
    inputs: { subject: { from: 'website' } },
    outputs: { generated_result: { type: 'string', description: 'Generated result.' } },
    memoize: {},
  };
  await withDb(async ({ db, root }) => {
    ensureRecordColumns({ db, columns: ['generated_result'] });
    const run = () => runGenerateStep({
      db,
      listDir: root,
      config: { ai: {} },
      step,
      rows: [currentRecord(db)],
      executeAction: async ({ record }) => {
        providerCalls += 1;
        return { outputs: { generated_result: `generated:${record.website}` }, usage: {} };
      },
    });
    await run();
    const firstOutput = currentRecord(db).generated_result;
    const second = await run();
    assert.equal(providerCalls, 1);
    assert.equal(second.memoization_hits, 1);
    assert.equal(second.non_execution_reasons['memoization-record'], 'memoization_hit');
    assert.equal(currentRecord(db).generated_result, firstOutput);

    upsertRecord({ db, row: { ...currentRecord(db), website: 'https://changed.example' } });
    await run();
    assert.equal(providerCalls, 2);
    assert.equal(currentRecord(db).generated_result, 'generated:https://changed.example');
  });
});

test('memoized compose steps replay their settled output and re-execute when a declared input changes', async () => {
  let providerCalls = 0;
  const step = {
    kind: 'compose',
    id: 'memoized_compose',
    model: 'openrouter/anthropic/claude-haiku-4.5',
    inputs: { subject: { from: 'website' } },
    structure: { headline: 'A brief headline.' },
    length: { max_words: 10 },
    outputs: { headline: { type: 'string', description: 'Headline.' } },
    memoize: {},
  };
  await withDb(async ({ db, root }) => {
    ensureRecordColumns({ db, columns: ['headline'] });
    const run = () => runComposeStep({
      db,
      listDir: root,
      config: { ai: {} },
      step,
      rows: [currentRecord(db)],
      stepId: step.id,
      generateObject: async () => {
        providerCalls += 1;
        return { object: { outputs: { headline: 'A brief note' } }, usage: {} };
      },
    });
    await run();
    const firstOutput = currentRecord(db).headline;
    const second = await run();
    assert.equal(providerCalls, 1);
    assert.equal(second.memoization_hits, 1);
    assert.equal(second.non_execution_reasons['memoization-record'], 'memoization_hit');
    assert.equal(currentRecord(db).headline, firstOutput);

    upsertRecord({ db, row: { ...currentRecord(db), website: 'https://changed.example' } });
    await run();
    assert.equal(providerCalls, 2);
  });
});

test('memoized score steps cache the complete sampled result and invalidate declared inputs and samples', async () => {
  let providerCalls = 0;
  const step = {
    kind: 'score',
    id: 'memoized_score',
    key: 'fit',
    model: 'openrouter/anthropic/claude-haiku-4.5',
    inputs: { evidence: { from: 'website' } },
    criteria: [{ id: 'fit', weight: 1, description: 'Declared evidence fit.' }],
    outputs: {
      fit_score: { type: 'number' },
      fit_breakdown: { type: 'json' },
      fit_reasoning: { type: 'string' },
    },
    memoize: {},
  };
  await withDb(async ({ db, root }) => {
    const run = (samples) => runScoreStage({
      db,
      listDir: root,
      config: { ai: {}, score: { samples } },
      step,
      rows: [currentRecord(db)],
      generateObject: async () => {
        providerCalls += 1;
        return {
          object: {
            criteria: [{ id: 'fit', grade: 6, assessable: true, reasoning: 'Declared evidence supports fit.' }],
            summary_reasoning: 'Settled score.',
          },
          usage: {},
        };
      },
    });
    await run(3);
    const first = currentRecord(db);
    const second = await run(3);
    assert.equal(providerCalls, 3, 'a cached samples: 3 result must not create another draw');
    assert.equal(second.get('memoization-record').reason, 'memoization_hit');
    assert.equal(currentRecord(db).fit_score, first.fit_score);
    assert.equal(JSON.parse(currentRecord(db).fit_breakdown).samples, 3);

    upsertRecord({ db, row: { ...currentRecord(db), website: 'https://changed.example' } });
    await run(3);
    assert.equal(providerCalls, 6, 'a changed declared input re-executes all three draws');

    await run(2);
    assert.equal(providerCalls, 8, 'changing samples invalidates the memoized full sampled result');
    assert.equal(JSON.parse(currentRecord(db).fit_breakdown).samples, 2);
  });
});

test('memoized generate, compose, and score errors re-execute and never leave a staleness entry', async () => {
  const generateStep = {
    kind: 'generate', id: 'memoized_generate_error', inputs: { subject: { from: 'website' } }, memoize: {},
    outputs: { generated_result: { type: 'string', description: 'Generated result.' } },
  };
  const composeStep = {
    kind: 'compose', id: 'memoized_compose_error', model: 'openrouter/anthropic/claude-haiku-4.5', memoize: {},
    inputs: { subject: { from: 'website' } }, structure: { headline: 'Headline.' }, length: { max_words: 10 },
    outputs: { headline: { type: 'string', description: 'Headline.' } },
  };
  const scoreStep = {
    kind: 'score', id: 'memoized_score_error', key: 'fit', model: 'openrouter/anthropic/claude-haiku-4.5', memoize: {},
    inputs: { subject: { from: 'website' } }, criteria: [{ id: 'fit', weight: 1, description: 'Declared fit.' }],
    outputs: { fit_score: { type: 'number' }, fit_breakdown: { type: 'json' }, fit_reasoning: { type: 'string' } },
  };
  await withDb(async ({ db, root }) => {
    let generateCalls = 0;
    const runGenerate = () => runGenerateStep({
      db, listDir: root, config: { ai: {} }, step: generateStep, rows: [currentRecord(db)],
      executeAction: async () => { generateCalls += 1; throw new Error('temporary generate outage'); },
    });
    await runGenerate();
    await runGenerate();
    assert.equal(generateCalls, 2);

    let composeCalls = 0;
    const runCompose = () => runComposeStep({
      db, listDir: root, config: { ai: {} }, step: composeStep, rows: [currentRecord(db)], stepId: composeStep.id,
      generateObject: async () => { composeCalls += 1; throw new Error('temporary compose outage'); },
    });
    await runCompose();
    await runCompose();
    assert.equal(composeCalls, 2);

    let scoreCalls = 0;
    const runScore = () => runScoreStage({
      db, listDir: root, config: { ai: {} }, step: scoreStep, rows: [currentRecord(db)],
      generateObject: async () => { scoreCalls += 1; throw new Error('temporary score outage'); },
    });
    await runScore();
    await runScore();
    assert.equal(scoreCalls, 2);

    for (const stepId of [generateStep.id, composeStep.id, scoreStep.id]) {
      assert.equal(db.prepare('SELECT 1 FROM staleness WHERE record_id = ? AND step_id = ?')
        .get('memoization-record', stepId), undefined);
    }
  });
});
