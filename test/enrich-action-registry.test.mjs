/**
 * One table (ENRICH_ACTION_HANDLERS) both dispatches dedicated enrich actions
 * and classifies every other action as a generic model step. Pinned: each
 * dedicated action still reaches its own handler. Names that exist only on
 * Object.prototype (`constructor`, `__proto__`, ...) are model steps and take
 * the generic path.
 *
 * Already covered:
 * - the five dedicated actions keep their step config while model steps lose
 *   their scheduling keys: step-memoization.test.mjs;
 * - the ceiling gate runs before dispatch (tool_call over its ceiling never
 *   reaches a provider): enrichment-ceiling-gate.test.mjs;
 * - policy_apply dispatch: policy-wired.test.mjs.
 *
 * Fixture mode keeps the routing check provider-free: every dedicated handler
 * here has a distinctive fixture or no-input result.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { executeEnrichmentAction, isModelEnrichStep } from '../dist/orchestrator/enrichment/runner.js';
import { openListDb } from '../dist/orchestrator/runtime/db.js';

const PROTOTYPE_KEYS = ['constructor', '__proto__', 'toString', 'hasOwnProperty'];

// The five exact names are classified in step-memoization.test.mjs.
const classification = [
  [' Policy_Apply ', false],
  ...['', 'research', 'generate', 'decide', ...PROTOTYPE_KEYS].map((action) => [action, true]),
];

for (const [action, isModel] of classification) {
  test(`action ${JSON.stringify(action)} is ${isModel ? 'a model step' : 'a dedicated action'}`, () => {
    assert.equal(isModelEnrichStep({ action }), isModel);
  });
}

const genericFixture = (action) => (result) => {
  assert.deepEqual(result.artifacts, { fixture: true, action });
  assert.deepEqual(result.outputs, { summary: 'fixture_summary' }, 'declared outputs filled by the generic path');
};

const routes = [
  ['decision_makers', (result) => {
    assert.deepEqual(result.artifacts, { fixture: true, action: 'decision_makers' });
    assert.ok(Object.hasOwn(result.outputs, 'decision_makers_json'));
  }],
  ['linkedin_company_resolution', (result) => {
    assert.deepEqual(result.artifacts, { fixture: true, action: 'linkedin_company_resolution' });
    assert.equal(result.outputs.company_resolution, 'resolved');
  }],
  ['tool_call', (result) => {
    assert.equal(result.usage.tool_calls[0].tool, 'fixture_tool_call');
  }],
  ['email_verification', (result) => {
    assert.equal(result.artifacts.reason, 'email_missing');
  }],
  ...PROTOTYPE_KEYS.slice(0, 2).map((action) => [action, genericFixture(action)]),
  ['research', genericFixture('research')],
];

for (const [action, expectRoute] of routes) {
  test(`executeEnrichmentAction routes action ${JSON.stringify(action)} to its handler`, async () => {
    const previous = process.env.AO_PIPELINE_FIXTURE;
    process.env.AO_PIPELINE_FIXTURE = '1';
    const listDir = mkdtempSync(join(tmpdir(), 'ao-enrich-registry-'));
    const db = openListDb({ listDir, readonly: false });
    try {
      const result = await executeEnrichmentAction({
        db,
        mcp: null,
        listDir,
        stepId: 'registry_probe',
        description: 'probe',
        stepConfig: { action, field: 'contact_email', outputs: { summary: { type: 'string' } } },
        record: { _row_id: 'rec_probe', business_name: 'Probe Co' },
        aiConfig: {},
        context: {},
        outputSchema: undefined,
      });
      expectRoute(result);
    } finally {
      db.close();
      if (previous === undefined) delete process.env.AO_PIPELINE_FIXTURE;
      else process.env.AO_PIPELINE_FIXTURE = previous;
    }
  });
}
