import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AgentOutboundError } from '../orchestrator/runtime/contract.js';

export type JsonlRow = {
  line: number;
  row: Record<string, unknown> | null;
  error: string;
};

/**
 * Read a JSONL batch file for the bulk commands. Blank lines are skipped; every
 * other line must be one JSON object. Parse failures are returned per line
 * (never thrown) so a bulk command can report every bad row at once.
 */
export const readJsonlRows = ({ file, command }: { file: string; command: string }): JsonlRow[] => {
  const path = resolve(String(file || '').trim());
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new AgentOutboundError({
      code: 'INVALID_ARGUMENT',
      message: `${command}: cannot read --file ${path}: ${String((error as Error)?.message || error)}`,
      retryable: false,
    });
  }
  const rows: JsonlRow[] = [];
  text.split(/\r?\n/u).forEach((raw, index) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const line = index + 1;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        rows.push({ line, row: null, error: 'line is not a JSON object' });
        return;
      }
      rows.push({ line, row: parsed as Record<string, unknown>, error: '' });
    } catch (error) {
      rows.push({ line, row: null, error: `invalid JSON: ${String((error as Error)?.message || error)}` });
    }
  });
  if (rows.length === 0) {
    throw new AgentOutboundError({
      code: 'INVALID_ARGUMENT',
      message: `${command}: --file ${path} has no rows.`,
      retryable: false,
    });
  }
  return rows;
};

/** A row field as a trimmed string; non-string scalars are stringified, objects rejected. */
export const rowString = (row: Record<string, unknown> | null, key: string): string | null => {
  const value = row?.[key];
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return null;
  return String(value).trim();
};
