import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { resolveToolWaterfall } from '../orchestrator/enrichment/actions/tool-call.js';
import { readProviderRegistry } from '../orchestrator/lib/provider-registry.js';
import { getGlobalRoot } from '../orchestrator/runtime/paths.js';

const schema = z.object({
  list_dir: z.string(),
  loader: z.string(),
  steps: z.array(z.object({
    step: z.string(), server: z.string(), tool: z.string(), first_arg: z.string(), program: z.string(),
  })).min(1),
  transport_recovery: z.array(z.string()).optional(),
  admission_priority: z.object({step:z.string(),module:z.string(),profile:z.string()}).optional(),
  files: z.record(z.string().regex(/^[a-f0-9]{64}$/)),
});

export const factoryDiscovery = async (listDir: string, steps: Record<string, unknown>[]) => {
  const file = process.env.AO_FACTORY_DISCOVERY_BINDING;
  if (!file) return null;
  const contract = schema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const registry = join(listDir, 'mcp.json');
  if (contract.list_dir !== listDir || !isAbsolute(contract.loader) || !contract.files[registry] || !contract.files[contract.loader]) {
    throw new Error('Factory discovery does not match the sealed lane.');
  }
  const {mcpServers} = readProviderRegistry(listDir);
  for (const route of contract.steps) {
    const step = steps.find(({id}) => id === route.step);
    const chain = step ? resolveToolWaterfall(step) : [];
    const [tool] = chain;
    const command = mcpServers[route.server];
    const entry = command?.type === 'command' ? command.tools.find(({slug}) => slug === route.tool) : undefined;
    if (step?.kind !== 'enrich' || step.action !== 'tool_call' || chain.length !== 1
      || tool?.server !== route.server || tool.tools?.length !== 1 || tool.tools[0] !== route.tool
      || command?.type !== 'command' || command.command !== 'node' || command.args[0] !== route.program
      || entry?.invoke.argv[0] !== route.first_arg || !contract.files[route.program]) {
      throw new Error(`Factory discovery no longer matches the sealed command for ${route.step}.`);
    }
  }
  const assertCurrent = () => {
    for (const [path, digest] of Object.entries(contract.files)) {
      if (!isAbsolute(path) || createHash('sha256').update(readFileSync(path)).digest('hex') !== digest) {
        throw new Error('Factory discovery source or registry digest changed.');
      }
    }
  };
  assertCurrent();
  const transportSteps = new Set(contract.transport_recovery ?? []);
  if ([...transportSteps].some((step) => !contract.steps.some((route) => route.step === step))) {
    throw new Error('Transport recovery must name a sealed discovery route.');
  }
  const priority = contract.admission_priority ? await (async () => {
    const {step,module,profile} = contract.admission_priority!;
    if (!contract.steps.some((route)=>route.step===step) || !isAbsolute(module) || !contract.files[module]) {
      throw new Error('Contact admission priority requires a sealed discovery step and module.');
    }
    const exports = await import(pathToFileURL(module).href) as
      {scoreContactSignals?: (row:Record<string,unknown>,profile:string)=>number|null};
    if (typeof exports.scoreContactSignals !== 'function') throw new Error('Missing sealed contact admission scorer.');
    const score = exports.scoreContactSignals;
    return {step,score:(row:Record<string,unknown>)=>score(row,profile)};
  })() : null;
  return {
    priority,
    transportSteps,
    environment(step: string) {
      const route = contract.steps.find((item) => item.step === step);
      if (!route) return null;
      assertCurrent();
      return {
        AO_GLOBAL_ROOT: getGlobalRoot(),
        AO_FACTORY_DISCOVERY_PROGRAM: route.program,
        AO_FACTORY_DISCOVERY_LANE: listDir,
        AO_FACTORY_DISCOVERY_QUEUE_URL: new URL('../orchestrator/runtime/factory-queue.js', import.meta.url).href,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(contract.loader).href}`].filter(Boolean).join(' '),
      };
    },
  };
};
