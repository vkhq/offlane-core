// AppleScript, through osascript. Scripts are constants: nothing anyone typed
// is ever put in one. What a script needs from outside is passed to it as an
// argument, which it reads from `argv`. No Electron import, so unit tests can load it.
import { execFile } from 'node:child_process';

/** Runs a script, with its arguments: its output, and what it said if it
 *  failed. */
export type RunScript = (
  script: string,
  timeout: number,
  args?: readonly string[],
) => Promise<{ stdout: string; failure: string | null }>;

export const runOsascript: RunScript = (script, timeout, args = []) =>
  new Promise((resolve) =>
    execFile(
      '/usr/bin/osascript',
      ['-e', script, ...args],
      { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({ stdout, failure: error ? stderr || error.message : null }),
    ),
  );

export type ScriptResult =
  | { kind: 'ok'; output: string }
  /** macOS won't let Offlane control that app (error -1743). */
  | { kind: 'refused' }
  | { kind: 'failed'; message: string };

/** Whether a failure is macOS not letting Offlane control the app. */
export const isRefusal = (failure: string) => /\(-1743\)/.test(failure);

export async function runAppleScript(
  script: string,
  timeoutMs = 3000,
  run: RunScript = runOsascript,
  args?: readonly string[],
): Promise<ScriptResult> {
  const { stdout, failure } = await (args
    ? run(script, timeoutMs, args)
    : run(script, timeoutMs));
  if (failure === null) return { kind: 'ok', output: stdout.trim() };
  return isRefusal(failure)
    ? { kind: 'refused' }
    : { kind: 'failed', message: failure.trim() };
}
