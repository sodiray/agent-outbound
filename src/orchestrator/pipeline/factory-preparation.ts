import { flattenPipelineSteps } from '../lib/subpipelines.js';

type Node = Record<string, unknown>;
const object = (value: unknown): Node => value && typeof value === 'object' ? value as Node : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const refs = (step: Node) => [step.tool, ...array(step.waterfall), ...array(step.fallback_tools)].filter(Boolean);
const effect = (tool: unknown) => object(object(tool).effect);
const outbound = (tool: unknown) => ['human_contact', 'external_mutation'].includes(String(effect(tool).class))
  || Boolean(effect(tool).channel);

export const factoryPreparation = (config: unknown) => {
  const steps = flattenPipelineSteps(config);
  const policy = object(object(config).factory_run);
  const declared = new Set(array(policy.dormant_actions).map(String));
  for (const id of declared) {
    const step = steps.find((candidate) => candidate.id === id);
    const dependent = steps.find((candidate) => [candidate.depends_on, candidate.runs_after]
      .some((dependencies) => array(dependencies).includes(id)));
    if (step?.kind !== 'action' || !array(object(step.when).conditions).length || dependent) {
      throw new Error(`Dormant factory action "${id}" must be a conditional leaf action.`);
    }
  }
  const executable = steps.filter((step) => !declared.has(String(step.id)));
  const local_enrichments = executable.filter((step) => {
    const tools = refs(step);
    const local = step.kind === 'enrich' && step.action === 'tool_call' && tools.length > 0
      && Object.keys(object(step.outputs)).length > 0
      && tools.every((tool) => ['data_lookup', 'data_enrichment'].includes(String(effect(tool).class)) && !outbound(tool));
    if (/^(?:send_|linkedin_connect$|action$|on_event$)/.test(String(step.kind || ''))
      || tools.some(outbound) || (step.side_effecting === true && !local)) {
      throw new Error(`Bounded runs require a preparation-only pipeline. Step "${step.id}" has an outbound or unclassified effect.`);
    }
    return step.side_effecting === true;
  }).map((step) => String(step.id));
  const source = object(object(config).source);
  for (const pass of [...array(source.searches), ...array(source.strategies)]) {
    if (refs(object(pass)).some(outbound)) throw new Error('Bounded runs refuse outbound or externally mutating sourcing tools.');
  }
  return { steps: executable, dormant_actions: [...declared], local_enrichments };
};
