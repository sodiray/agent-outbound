import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import { flattenPipelineSteps } from '../orchestrator/lib/subpipelines.js';

type PipelineConfigStep = ReturnType<typeof flattenPipelineSteps>[number];
type Config = Parameters<typeof flattenPipelineSteps>[0];
type Fields = Record<string, unknown>;
type Divergence = { path: string; template: unknown; actual: unknown; justify: string };

const object = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const fields = object(value);
    return `{${Object.keys(fields).sort().map((key) => `${JSON.stringify(key)}:${stable(fields[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
};
const gate = (step?: PipelineConfigStep) => {
  if (!step || !['filter', 'exit', 'review'].includes(String(step.kind))) return null;
  const { when, id, description, ...policy } = step;
  return policy;
};
const matchingPredicate = (a: unknown, b: unknown) => stable(a) === stable(b);
const stepsById = (config: Config) => new Map(flattenPipelineSteps(config).map((step) => [String(step.id), step]));

const whenWarnings = (steps: Map<string, PipelineConfigStep>) => {
  const seen = new Map<string, PipelineConfigStep[]>();
  const warnings: string[] = [];
  for (const [id, step] of steps) {
    if (gate(step)) {
      const predicateFields = [
        ...(Array.isArray(step.conditions) ? step.conditions : []),
        ...(Array.isArray(object(step.filter).conditions) ? object(step.filter).conditions as unknown[] : []),
      ].map((condition) => object(condition).field);
      const fields = new Set([...(Array.isArray(step.inputs) ? step.inputs : []), ...predicateFields].filter((field) => typeof field === 'string'));
      for (const field of fields) {
        const producers = seen.get(String(field)) || [];
        if (producers.length && producers.every((producer) => producer.when && !matchingPredicate(step.when, producer.when))) {
          warnings.push(`Gate "${id}" reads "${field}", whose producer(s) ${producers.map(({ id }) => id).join(', ')} can be skipped by a when the gate does not share.`);
        }
      }
    }
    for (const key of Object.keys(object(step.outputs))) seen.set(key, [...(seen.get(key) ?? []), step]);
  }
  return warnings;
};

const roles = (listDir: string, config: Config) => {
  const file = join(listDir, 'lane.json');
  const result = new Map<string, unknown>();
  const visit = (value: unknown, path: string) => {
    for (const [key, item] of Object.entries(object(value))) {
      const name = `${path}.${key}`;
      if (Array.isArray(item) && /(?:^|_)(?:roles?|titles?)(?:_|$)/i.test(key)) result.set(name, item);
      else if (!Array.isArray(item)) visit(item, name);
    }
  };
  visit(config, 'outbound');
  if (existsSync(file)) visit(JSON.parse(readFileSync(file, 'utf8')), 'lane');
  return result;
};

export const validateLineage = (listDir: string, raw: Config) => {
  const settings = object(raw);
  const steps = stepsById(raw);
  const divergences: Divergence[] = [];
  const errors: string[] = [];
  const warnings = whenWarnings(steps);
  const parent = String(settings.extends || '');
  if (!parent) return { divergences, errors, warnings };
  const templateDir = join(dirname(listDir), parent);
  const templateFile = join(templateDir, 'outbound.yaml');
  if (templateDir === listDir) return { divergences, errors: ['A list cannot extend itself.'], warnings };
  if (!existsSync(templateFile)) {
    errors.push(`Lineage template "${parent}" is missing at ${templateFile}.`);
    return { divergences, errors, warnings };
  }
  const template = yaml.load(readFileSync(templateFile, 'utf8')) as Config;
  const base = stepsById(template);
  const explanations = object(settings.justify);
  const compare = (path: string, original: unknown, actual: unknown) => {
    if (stable(original) === stable(actual)) return;
    const note = explanations[path];
    const justify = typeof note === 'string' ? note.trim() : '';
    divergences.push({ path, template: original ?? null, actual: actual ?? null, justify });
    if (!justify) errors.push(`Missing justify for "${path}".`);
  };
  for (const id of new Set([...base.keys(), ...steps.keys()])) {
    const original = base.get(id);
    const actual = steps.get(id);
    compare(`pipeline.${id}.gate`, gate(original), gate(actual));
    compare(`pipeline.${id}.when`, original?.when, actual?.when);
  }
  for (const [id, parentId] of Object.entries(object(settings.lineage_prompt_from))) {
    const actual = steps.get(id);
    const inherited = base.get(String(parentId));
    if (!actual || !inherited) {
      errors.push(`Invalid prompt lineage from "${parentId}" to "${id}".`);
      continue;
    }
    const prompt = (step: PipelineConfigStep) => ({ description: step.description, prompt_file: step.prompt_file });
    compare(`pipeline.${id}.prompt`, prompt(inherited), prompt(actual));
  }
  const originalRoles = roles(templateDir, template);
  const actualRoles = roles(listDir, raw);
  for (const key of new Set([...originalRoles.keys(), ...actualRoles.keys()])) compare(key, originalRoles.get(key), actualRoles.get(key));
  return { divergences, errors, warnings };
};

export const lineageMarkdown = (rows: Divergence[]) => {
  const cell = (value: unknown) => String(value ?? '—').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  return [
    '## Lineage divergences', '', '| Path | Template | Lane | Justification |', '| --- | --- | --- | --- |',
    ...rows.map(({ path, template, actual, justify }) => `| ${cell(path)} | ${cell(stable(template))} | ${cell(stable(actual))} | ${cell(justify || 'missing')} |`),
  ].join('\n') + '\n';
};
