import type { RunOptions } from './cli/types.js';
import { run } from './cli.js';
import { diagnostic } from './diagnostics/error.js';

export async function migrationWorkflow(
  command: 'plan' | 'verify' | 'deploy' | 'validate' | 'status' | 'preflight',
  args: readonly string[],
  options: Pick<RunOptions, 'signal' | 'onProgress'> & { cwd?: string } = {},
) {
  const { cwd = process.cwd(), signal, onProgress } = options;
  signal?.throwIfAborted();
  const lines: string[] = [];
  if (args.some((a) => /^--(?:json|help|h)(?:=|$)|^-h$/.test(a))) throw diagnostic('plan_path');
  const exitCode = await run([command, ...args, '--json'], cwd, {
    signal,
    onProgress,
    log: (s) => lines.push(s),
  });
  return { exitCode, report: JSON.parse(lines[0]!) as Record<string, unknown> };
}
