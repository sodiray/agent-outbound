import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { formatErrorMessage } from '../../lib/error-format.js';
import { markProviderCallTimedOut } from '../../lib/provider-retry.js';

/**
 * Process lifecycle for command-provider tools.
 *
 * The contract: a tool invocation owns a slot from spawn until its whole
 * process group is gone. A slot is never released while the tool's process,
 * or anything it started, can still be running. So the limit bounds live
 * processes, not promises. Every child is reaped before its call settles.
 *
 * - Each child is spawned as the leader of its own process group (POSIX).
 * - On timeout the group gets SIGTERM, then SIGKILL after a grace period, and
 *   the call settles only after the child has exited.
 * - When the child exits, stragglers still in its group are killed, so
 *   grandchildren die with the group.
 * - If AO itself exits or is interrupted, every live group is killed.
 */

const DEFAULT_PROCESS_LIMIT = 10;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
/** How long to wait for stdio to close after the child exits before killing pipe holders. */
const CLOSE_AFTER_EXIT_MS = 2_000;
/** Upper bound on waiting for a killed group to disappear. */
const GROUP_GONE_WAIT_MS = 2_000;

const positiveInt = (value: unknown, fallback: number) => {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const commandTimeoutMs = () => positiveInt(process.env.AO_COMMAND_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
export const commandKillGraceMs = () => positiveInt(process.env.AO_COMMAND_KILL_GRACE_MS, DEFAULT_KILL_GRACE_MS);

const usesProcessGroups = process.platform !== 'win32';

// ---------------------------------------------------------------------------
// Slots: a process-wide bound on live tool processes.
// ---------------------------------------------------------------------------

const slots = {
  active: 0,
  maxActive: 0,
  waiters: [] as Array<() => void>,
  scopedLimits: [] as number[],
};

/**
 * The effective bound on live tool processes. It is the tightest of:
 * AO_COMMAND_CONCURRENCY, if set, and any active run scope. A pipeline run
 * opens a scope at its `--concurrency`. With neither, the bound is 10.
 */
export const commandProcessLimit = () => {
  const candidates = [...slots.scopedLimits];
  const configured = String(process.env.AO_COMMAND_CONCURRENCY || '').trim();
  if (configured) candidates.push(positiveInt(configured, DEFAULT_PROCESS_LIMIT));
  return candidates.length > 0 ? Math.min(...candidates) : DEFAULT_PROCESS_LIMIT;
};

const drainSlotWaiters = () => {
  while (slots.waiters.length > 0 && slots.active < commandProcessLimit()) {
    slots.active += 1;
    slots.maxActive = Math.max(slots.maxActive, slots.active);
    const next = slots.waiters.shift();
    next?.();
  }
};

const acquireSlot = async () => {
  if (slots.waiters.length === 0 && slots.active < commandProcessLimit()) {
    slots.active += 1;
    slots.maxActive = Math.max(slots.maxActive, slots.active);
  } else {
    await new Promise<void>((resolve) => { slots.waiters.push(resolve); });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slots.active -= 1;
    drainSlotWaiters();
  };
};

/** Run `task` with live tool processes bounded by `limit`, in addition to any wider bound. */
export const withCommandProcessLimit = async <T>(limit: number, task: () => Promise<T>): Promise<T> => {
  const scoped = positiveInt(limit, DEFAULT_PROCESS_LIMIT);
  slots.scopedLimits.push(scoped);
  try {
    return await task();
  } finally {
    const index = slots.scopedLimits.indexOf(scoped);
    if (index >= 0) slots.scopedLimits.splice(index, 1);
    drainSlotWaiters();
  }
};

// ---------------------------------------------------------------------------
// Live groups: killed if AO exits or is interrupted.
// ---------------------------------------------------------------------------

const liveGroups = new Set<number>();
let exitHooksInstalled = false;

const signalGroup = (pid: number, signal: NodeJS.Signals) => {
  // Never signal pid 0 / -0: that would target AO's own process group.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(usesProcessGroups ? -pid : pid, signal);
    return true;
  } catch {
    return false;
  }
};

const killAllLiveGroups = () => {
  for (const pid of liveGroups) signalGroup(pid, 'SIGKILL');
};

const installExitHooks = () => {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  process.on('exit', killAllLiveGroups);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const onSignal = () => {
      killAllLiveGroups();
      // Detached groups no longer receive the terminal's SIGINT, so AO kills
      // them here. If no one else handles the signal, restore the default
      // (terminate) by re-raising it without this listener.
      if (process.listenerCount(signal) === 1) {
        process.removeListener(signal, onSignal);
        process.kill(process.pid, signal);
      }
    };
    process.on(signal, onSignal);
  }
};

const groupAlive = (pid: number) => {
  try {
    process.kill(usesProcessGroups ? -pid : pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
};

const waitForGroupGone = async (pid: number) => {
  const deadline = Date.now() + GROUP_GONE_WAIT_MS;
  while (groupAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** Introspection for tests and diagnostics. */
export const commandProcessStats = () => ({
  active: slots.active,
  max_active: slots.maxActive,
  waiting: slots.waiters.length,
  live_groups: liveGroups.size,
  limit: commandProcessLimit(),
});

export const resetCommandProcessStats = () => {
  slots.maxActive = slots.active;
};

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export type CommandOutput = {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
};

const commandEnvironment = new AsyncLocalStorage<Record<string, string>>();
export const withCommandEnvironment = <T>(environment: Record<string, string>, work: () => Promise<T>) =>
  commandEnvironment.run(environment, work);

export type RunCommandOptions = {
  command: string;
  argv: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  killGraceMs?: number;
  label: string;
};

/**
 * Carries `provider_call_timed_out` (lib/provider-retry.ts): the enrich runner
 * does not re-attempt a timed-out call in-process, but a later run does.
 */
export class CommandTimeoutError extends Error {
  timeoutMs: number;
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms.`);
    this.name = 'CommandTimeoutError';
    this.timeoutMs = timeoutMs;
    markProviderCallTimedOut(this);
  }
}

/**
 * Spawn one tool process and settle only after it, and its process group, are gone.
 * This function does not take a slot. Use runCommandProcess.
 */
const spawnAndReap = ({
  command,
  argv,
  cwd,
  env = {},
  timeoutMs = commandTimeoutMs(),
  killGraceMs = commandKillGraceMs(),
  label,
}: RunCommandOptions) => new Promise<CommandOutput>((resolve, reject) => {
  const child = spawn(command, argv, {
    cwd: cwd || undefined,
    env: { ...process.env, ...env, ...commandEnvironment.getStore() },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: usesProcessGroups,
  });
  const pid = child.pid;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const state = {
    timedOut: false,
    exited: false,
    settled: false,
    exit: { code: null as number | null, signal: null as NodeJS.Signals | null },
  };
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const later = (ms: number, fn: () => void) => { timers.push(setTimeout(fn, ms)); };
  const clearTimers = () => { for (const timer of timers.splice(0)) clearTimeout(timer); };

  if (pid) {
    installExitHooks();
    liveGroups.add(pid);
  }

  const settle = async () => {
    if (state.settled) return;
    state.settled = true;
    clearTimers();
    if (pid) {
      // The invocation's process group never outlives the invocation.
      signalGroup(pid, 'SIGKILL');
      await waitForGroupGone(pid);
      liveGroups.delete(pid);
    }
    if (state.timedOut) {
      reject(new CommandTimeoutError(label, timeoutMs));
      return;
    }
    resolve({
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
      code: state.exit.code,
      signal: state.exit.signal,
    });
  };

  later(timeoutMs, () => {
    if (state.exited || !pid) return;
    state.timedOut = true;
    signalGroup(pid, 'SIGTERM');
    later(killGraceMs, () => {
      if (!state.exited) signalGroup(pid, 'SIGKILL');
    });
  });

  child.stdout?.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
  child.stderr?.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
  child.on('error', (error) => {
    if (!pid) {
      // Never spawned: nothing to reap.
      state.settled = true;
      clearTimers();
      reject(new Error(`${label} failed to start: ${formatErrorMessage(error)}`));
    }
    // A spawned child's later errors (e.g. a failed kill) don't settle the
    // call. Its exit does.
  });
  child.on('exit', (code, signal) => {
    state.exited = true;
    state.exit = { code, signal };
    // Normally 'close' follows once stdio drains. If something in the group
    // still holds the pipes, kill the group. If a process that escaped the
    // group still holds them, stop waiting.
    later(CLOSE_AFTER_EXIT_MS, () => {
      if (state.settled) return;
      if (pid) signalGroup(pid, 'SIGKILL');
      later(CLOSE_AFTER_EXIT_MS, () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        void settle();
      });
    });
  });
  child.on('close', () => { void settle(); });
});

/**
 * Run a tool command under the process-wide slot bound. The slot is held from
 * before spawn until the child has exited, been reaped, and its group is gone.
 * The timeout clock starts at spawn, not at enqueue.
 */
export const runCommandProcess = async (options: RunCommandOptions): Promise<CommandOutput> => {
  const release = await acquireSlot();
  try {
    return await spawnAndReap(options);
  } finally {
    release();
  }
};
