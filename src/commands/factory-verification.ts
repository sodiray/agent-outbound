import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { resolveToolWaterfall } from '../orchestrator/enrichment/actions/tool-call.js';
import { readProviderRegistry } from '../orchestrator/lib/provider-registry.js';

const binding = z.object({
  list_dir: z.string(),
  step: z.string(),
  server: z.string(),
  tool: z.string(),
  mode: z.string(),
  program: z.string(),
  files: z.record(z.string().regex(/^[a-f0-9]{64}$/)),
});

export const factoryVerification = (listDir: string, steps: Record<string, unknown>[], contactSteps: Set<string>) => {
  const file = process.env.AO_FACTORY_VERIFICATION_BINDING;
  if (!file) return null;
  const contract = binding.parse(JSON.parse(readFileSync(file,'utf8')));
  const registry = join(listDir,'mcp.json');
  const step = steps.find(({ id }) => id === contract.step);
  const chain = step ? resolveToolWaterfall(step) : [];
  const [tool] = chain;
  const command = readProviderRegistry(listDir).mcpServers[contract.server];
  const entry = command?.type === 'command' ? command.tools.find(({ slug }) => slug === contract.tool) : undefined;
  if (contract.list_dir !== listDir || !contactSteps.has(contract.step) || step?.kind !== 'enrich'
    || step.action !== 'tool_call' || chain.length !== 1 || tool?.server !== contract.server
    || tool.tools?.length !== 1 || tool.tools[0] !== contract.tool || !entry
    || command?.type !== 'command' || command.args[0] !== contract.program || entry.invoke.argv[0] !== contract.mode
    || !contract.files[registry] || !contract.files[contract.program]) {
    throw new Error('Factory verifier no longer matches the sealed single-command step.');
  }
  const assertCurrent = () => {
    for (const [path,sha] of Object.entries(contract.files)) {
      if (!isAbsolute(path) || createHash('sha256').update(readFileSync(path)).digest('hex') !== sha) {
        throw new Error('Factory verifier source or registry digest changed. Recheck the route binding.');
      }
    }
  };
  assertCurrent();
  return { step:contract.step, assertCurrent };
};
