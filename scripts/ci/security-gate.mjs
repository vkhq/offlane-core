// SPDX-License-Identifier: GPL-3.0-or-later
// Reads what the security scanners found, as SARIF files, and decides whether
// a branch may go on: it fails when a high finding is in a file the branch
// changed against main, and lists everything else in the job's summary
// without failing anything.
//
// A finding is high when:
//
// - Semgrep gave it ERROR (SARIF level `error`);
// - CodeQL gave it a `security-severity` of 7.0 or more;
// - OSV-Scanner gave it a `security-severity` of 7.0 or more. A package's
//   advisory is "in" the lockfile whatever the branch changed, so an OSV
//   finding stops a branch only when it changed package.json or
//   package-lock.json, and only when the branch brought it in: main's
//   lockfile, at the same commit "changed" is measured from, is scanned too
//   (--osv-base), and an advisory it already has for that same package and
//   version is listed, not held against the branch. An update of one
//   package then passes while older advisories stand; a package added, or
//   a version moved, with a high advisory of its own fails.
//
// "Changed" is against the merge base of the branch and main when they
// share history, which needs that history fetched; with none in common it
// is against main itself. With --report-only (main, the weekly run and a
// run by hand) nothing is compared and nothing fails: main is never turned
// red by a finding, because releases wait for it to be green.
//
// A scanner's file that is missing, unreadable or not that scanner's fails
// the gate: no result must never pass for a clean one. With --report-only
// it is named at the top of the summary instead.
//
// Waivers are a JSON list of { rule, file, reason }. One takes a finding of
// that rule in that file out of the gate, but not out of the summary. The
// rule is the scanner's id, or its last dotted part (Semgrep puts the rule
// file's folder before our own rules' ids). A waiver without a reason waives
// nothing, and one that matches nothing in a file that is there is likely
// stale: both are named in the summary.
//
// A finding silenced by a comment in the code (`nosemgrep`, or CodeQL's
// own) is counted all the same, and the summary says which they are.
//
//   node scripts/ci/security-gate.mjs --codeql <sarif> --semgrep <sarif>
//     --osv <sarif> --osv-base <sarif> [--waivers <json>]
//     [--base origin/main] [--report-only] [--summary <file>]
//   node scripts/ci/security-gate.mjs --print-base [--base origin/main]
//
// Every scanner's file must be named; main's OSV file is needed only when
// the gate doesn't only report. --print-base prints the commit "changed"
// is measured from, for the workflow to take main's lockfile from. The
// summary, in Markdown, is added to
// --summary (the job's GITHUB_STEP_SUMMARY), or printed when there is none.
// Exits 0 when the gate passes, 1 when a high finding stops it, 2 when it
// can't tell (a scanner's file, the waivers or git failed it). Runs with
// Node alone: it imports nothing outside Node.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** The scanners, in the order the summary lists them. */
export const TOOLS = ['codeql', 'semgrep', 'osv'];

/** How each scanner names itself in its SARIF, so that one file passed for
 *  another is caught. */
const DRIVER = { codeql: /codeql/i, semgrep: /semgrep/i, osv: /osv/i };

/** The lowest `security-severity` that is high, as CodeQL and GitHub take
 *  it. */
export const HIGH_SEVERITY = 7.0;

/** The files whose change makes an advisory on a package the branch's
 *  doing. */
export const MANIFESTS = ['package.json', 'package-lock.json'];

/** How many findings the summary lists in each part; the rest are counted.
 *  A step's summary is cut off past 1 MiB. */
const LISTED = 200;

/**
 * The findings in one scanner's SARIF text, or an error saying why there
 * are none to trust. Paths are made relative to `root`.
 *
 * @param {string} tool one of TOOLS
 * @param {string} text the file's contents
 * @param {string} root the checkout the scan was of
 * @returns {{ findings: Finding[] } | { error: string }}
 *
 * @typedef {{ tool: string, rule: string, file: string, line: number | null,
 *   severity: number | null, level: string | null, high: boolean,
 *   message: string, silenced: boolean, package: string | null,
 *   onMain?: boolean }} Finding
 */
export function findingsOf(tool, text, root) {
  let sarif;
  try {
    sarif = JSON.parse(text);
  } catch {
    return { error: 'is not JSON' };
  }
  if (!Array.isArray(sarif?.runs) || sarif.runs.length === 0) {
    return { error: 'has no runs' };
  }
  /** @type {Finding[]} */
  const findings = [];
  for (const run of sarif.runs) {
    const name = run?.tool?.driver?.name;
    if (typeof name !== 'string' || !DRIVER[tool].test(name)) {
      return { error: `is not ${tool}'s (made by ${String(name)})` };
    }
    if (run.results !== undefined && !Array.isArray(run.results)) {
      return { error: 'has results that are not a list' };
    }
    for (const result of run.results ?? []) {
      // A result or a list of rules in another shape would otherwise throw,
      // and the gate would exit as if it had found something, even when it
      // only reports.
      try {
        findings.push(findingOf(tool, run, result, root));
      } catch {
        return { error: 'has a result that the gate cannot read' };
      }
    }
  }
  return { findings };
}

/**
 * The rule a result is of. CodeQL lists its queries' rules under the pack
 * they came from (`tool.extensions`) and points at them with
 * `rule.toolComponent`; the others list them on the driver and point with
 * `ruleIndex`. Looking up by id is the last resort.
 */
function ruleOf(run, result) {
  const id = result.ruleId ?? result.rule?.id;
  const component = result.rule?.toolComponent?.index;
  const rules =
    typeof component === 'number'
      ? run.tool.extensions?.[component]?.rules
      : run.tool.driver.rules;
  const index = result.rule?.index ?? result.ruleIndex;
  const byIndex = typeof index === 'number' ? rules?.[index] : undefined;
  if (byIndex && (id === undefined || byIndex.id === id)) return byIndex;
  const everyRule = [
    ...(run.tool.driver.rules ?? []),
    ...(run.tool.extensions ?? []).flatMap((each) => each.rules ?? []),
  ];
  return everyRule.find((rule) => rule?.id === id);
}

/** OSV-Scanner's message for an advisory, which is where it names the
 *  package and version: `Package 'name@1.2.3' is vulnerable to '…'`. */
const OSV_MESSAGE = /^Package '(.+@[^@']+)' is vulnerable to '/;

/**
 * Whether a result was silenced by a comment in the code: SARIF's in-source
 * suppression, which Semgrep gives a `nosemgrep` finding and CodeQL one
 * with its own comment. A suppression marked rejected doesn't count.
 */
const silencedOf = (result) =>
  Array.isArray(result.suppressions) &&
  result.suppressions.some(
    (each) => each?.kind === 'inSource' && each?.status !== 'rejected',
  );

/** A finding as the gate reads it. */
function findingOf(tool, run, result, root) {
  const rule = ruleOf(run, result);
  const location = result.locations?.[0]?.physicalLocation;
  const severity = Number.parseFloat(
    result.properties?.['security-severity'] ??
      rule?.properties?.['security-severity'],
  );
  const level = result.level ?? rule?.defaultConfiguration?.level ?? 'warning';
  const known = Number.isFinite(severity) ? severity : null;
  return {
    tool,
    rule: String(result.ruleId ?? result.rule?.id ?? rule?.id ?? 'unknown'),
    file: relativeFile(location?.artifactLocation?.uri, root),
    line: location?.region?.startLine ?? null,
    severity: known,
    level,
    high:
      tool === 'semgrep'
        ? level === 'error'
        : known !== null && known >= HIGH_SEVERITY,
    message: String(result.message?.text ?? ''),
    silenced: silencedOf(result),
    package:
      tool === 'osv'
        ? (OSV_MESSAGE.exec(String(result.message?.text ?? ''))?.[1] ?? null)
        : null,
  };
}

/**
 * What tells one advisory on one package version from another, or null
 * when the package can't be read from the finding: such a finding is never
 * taken to be on main already.
 */
export const advisoryKey = (finding) =>
  finding.package === null ? null : `${finding.package} ${finding.rule}`;

/**
 * A SARIF location's file, relative to `root` and with forward slashes.
 * Scanners give it relative, or as a file: URL to the checkout (OSV-Scanner
 * does); one outside the checkout is kept whole.
 */
export function relativeFile(uri, root) {
  if (typeof uri !== 'string' || uri === '') return '';
  let file = uri;
  if (file.startsWith('file:')) {
    try {
      file = fileURLToPath(file);
    } catch {
      return file;
    }
  }
  if (path.isAbsolute(file)) {
    const relative = path.relative(root, file);
    const outside =
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative);
    if (outside) return file;
    file = relative;
  }
  return path.posix.normalize(file.split(path.sep).join('/'));
}

/**
 * The waivers in the file's text, split into those that may waive and those
 * that may not, each with why. Throws when the file isn't a JSON list.
 *
 * @param {string} text
 * @returns {{ valid: Waiver[], invalid: { waiver: unknown, why: string }[] }}
 *
 * @typedef {{ rule: string, file: string, reason: string }} Waiver
 */
export function waiversOf(text) {
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error('is not a list');
  const valid = [];
  const invalid = [];
  for (const waiver of list) {
    if (
      typeof waiver !== 'object' ||
      waiver === null ||
      typeof waiver.rule !== 'string' ||
      waiver.rule.trim() === '' ||
      typeof waiver.file !== 'string' ||
      waiver.file.trim() === ''
    ) {
      invalid.push({ waiver, why: 'needs a rule and a file' });
    } else if (
      typeof waiver.reason !== 'string' ||
      waiver.reason.trim() === ''
    ) {
      invalid.push({ waiver, why: 'gives no reason, so it waives nothing' });
    } else {
      valid.push(waiver);
    }
  }
  return { valid, invalid };
}

/** Whether a waiver covers a finding: its file, and its rule by full id or
 *  by the id's last dotted part. */
export const waives = (waiver, finding) =>
  waiver.file === finding.file &&
  (waiver.rule === finding.rule || finding.rule.endsWith(`.${waiver.rule}`));

/**
 * What the gate makes of the findings: which stop the branch, which are
 * waived, which are only listed, and which waivers matched nothing in a
 * file that `exists`. `changed` is null with --report-only: then nothing
 * stops anything. `onMain` holds the advisoryKey of each advisory main's
 * lockfile already has; null when that is unknown, and then none is.
 *
 * @param {{ findings: Finding[], changed: Set<string> | null,
 *   waivers: Waiver[], exists: (file: string) => boolean,
 *   onMain?: Set<string> | null }} of
 */
export function judge({ findings, changed, waivers, exists, onMain = null }) {
  const manifestChanged =
    changed !== null && MANIFESTS.some((file) => changed.has(file));
  const blocking = [];
  const waived = [];
  const other = [];
  const used = new Set();
  for (const found of findings) {
    const key = found.tool === 'osv' ? advisoryKey(found) : null;
    const alreadyOnMain = key !== null && onMain !== null && onMain.has(key);
    // Marked, so that the summary says why it isn't held against the branch.
    const finding = alreadyOnMain ? { ...found, onMain: true } : found;
    const waiver = waivers.find((each) => waives(each, finding));
    if (waiver) used.add(waiver);
    const inChange =
      changed !== null &&
      (finding.tool === 'osv'
        ? manifestChanged && !alreadyOnMain
        : changed.has(finding.file));
    if (finding.high && inChange) {
      (waiver ? waived : blocking).push(finding);
    } else if (waiver) {
      waived.push(finding);
    } else {
      other.push(finding);
    }
  }
  const unused = waivers.filter(
    (waiver) => !used.has(waiver) && exists(waiver.file),
  );
  const gone = waivers.filter(
    (waiver) => !used.has(waiver) && !exists(waiver.file),
  );
  const silenced = findings.filter((finding) => finding.silenced);
  return { blocking, waived, other, unused, gone, silenced };
}

/** The most severe first: high before the rest, then by severity, then by
 *  where. */
const bySeverity = (a, b) =>
  Number(b.high) - Number(a.high) ||
  (b.severity ?? -1) - (a.severity ?? -1) ||
  a.file.localeCompare(b.file) ||
  (a.line ?? 0) - (b.line ?? 0);

/**
 * The files the branch at `head` changed against `base`, and how that was
 * worked out: against their merge base when the two share history, against
 * `base` itself when they share none. Throws when git can't tell, for
 * example when the clone is too shallow to find the merge base.
 *
 * @param {{ base: string, head?: string, cwd: string }} of
 * @returns {{ files: Set<string>, against: string, how: string }}
 */
export function changedFiles({ base, head = 'HEAD', cwd }) {
  const git = (args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
  const found = spawnSync('git', ['merge-base', base, head], {
    cwd,
    encoding: 'utf8',
  });
  let against;
  let how;
  if (found.status === 0) {
    against = found.stdout.trim();
    how = 'merge base';
  } else if (found.status === 1) {
    // No common commit. In a shallow clone that may only mean it wasn't
    // fetched, and comparing with main itself would blame the branch for
    // everything main did since.
    if (git(['rev-parse', '--is-shallow-repository']).trim() === 'true') {
      throw new Error(
        `No merge base of ${base} and ${head} in this shallow clone: fetch the whole history.`,
      );
    }
    against = git(['rev-parse', base]).trim();
    how = 'no common history';
  } else {
    throw new Error(`git merge-base failed: ${found.stderr.trim()}`);
  }
  const names = git([
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    against,
    head,
  ]);
  return {
    files: new Set(names.split('\0').filter((name) => name !== '')),
    against,
    how,
  };
}

/** Text made safe for a cell of a Markdown table: one line, no pipes, no
 *  HTML, not too long. */
export function cell(text) {
  const flat = String(text)
    .replace(/\s+/g, ' ')
    .replace(/[|<>`]/g, (char) => `&#${char.charCodeAt(0)};`)
    .trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

/** What the severity column says of a finding. */
const severityOf = (finding) =>
  [
    `${finding.severity ?? finding.level ?? ''}`,
    finding.high ? ' (high)' : '',
    finding.onMain ? ', already on main' : '',
    finding.silenced ? ', silenced by a comment' : '',
  ].join('');

/** A finding's place, as `file:line`. */
const where = (finding) =>
  finding.line ? `${finding.file}:${finding.line}` : finding.file || '—';

/** A table of findings, the most severe first, cut at LISTED rows. */
function table(findings) {
  const rows = findings.toSorted(bySeverity);
  const lines = [
    '| Scanner | Rule | Where | Severity | Finding |',
    '| --- | --- | --- | --- | --- |',
    ...rows
      .slice(0, LISTED)
      .map(
        (each) =>
          `| ${each.tool} | ${cell(each.rule)} | ${cell(where(each))} | ${severityOf(
            each,
          )} | ${cell(each.message)} |`,
      ),
  ];
  if (rows.length > LISTED) {
    lines.push('', `And ${rows.length - LISTED} more.`);
  }
  return lines.join('\n');
}

/** A waiver as one line of the summary. */
const waiverLine = (waiver, why) => `- ${cell(JSON.stringify(waiver))}: ${why}`;

/**
 * The job's summary, in Markdown.
 *
 * @param {{ verdict: ReturnType<typeof judge>, missing: string[],
 *   invalid: { waiver: unknown, why: string }[], waiverError: string | null,
 *   compared: { against: string, how: string, count: number } | null,
 *   reportOnly: boolean }} of
 */
export function summary({
  verdict,
  missing,
  invalid,
  waiverError,
  compared,
  reportOnly,
}) {
  const { blocking, waived, other, unused, gone, silenced } = verdict;
  const parts = ['## Security scan', ''];
  if (reportOnly) {
    parts.push('Report only: nothing here fails the run.', '');
  } else if (compared) {
    parts.push(
      `Compared with main at \`${compared.against.slice(0, 12)}\` (${compared.how}): ${compared.count} files changed.`,
      '',
    );
  } else {
    parts.push(
      'What this branch changed is unknown, so every high finding in the code is held against it.',
      '',
    );
  }
  if (missing.length > 0) {
    parts.push(
      '### No results to trust',
      '',
      ...missing.map((each) => `- ${cell(each)}`),
      '',
    );
  }
  if (waiverError) {
    parts.push('### Waivers unreadable', '', `- ${cell(waiverError)}`, '');
  }
  if (silenced.length > 0) {
    parts.push(
      `### Silenced by a comment in the code: ${silenced.length}`,
      '',
      'The gate counts these all the same: a comment in the code takes nothing out of it. A waiver, with its reason, does.',
      '',
      table(silenced),
      '',
    );
  }
  if (!reportOnly) {
    parts.push(
      `### High, in files this branch changed: ${blocking.length}`,
      '',
      blocking.length > 0 ? table(blocking) : 'None.',
      '',
    );
  }
  if (invalid.length > 0 || unused.length > 0 || gone.length > 0) {
    parts.push(
      '### Waivers to look at',
      '',
      ...invalid.map(({ waiver, why }) => waiverLine(waiver, why)),
      ...unused.map((waiver) => waiverLine(waiver, 'matches nothing')),
      ...gone.map((waiver) =>
        waiverLine(waiver, 'its file is not there any more'),
      ),
      '',
    );
  }
  if (waived.length > 0) {
    parts.push(`### Waived: ${waived.length}`, '', table(waived), '');
  }
  parts.push(
    `### Everything else: ${other.length}`,
    '',
    other.length > 0 ? table(other) : 'None.',
    '',
  );
  return parts.join('\n');
}

/** A value for a workflow command's property or message, which can't then
 *  end the line or start another command. */
const escapeCommand = (text, property = false) => {
  const escaped = String(text)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
  return property
    ? escaped.replaceAll(':', '%3A').replaceAll(',', '%2C')
    : escaped;
};

/**
 * Runs the gate as the workflow does, and gives back what it would exit
 * with and what it printed.
 *
 * @param {{ sarif: Record<string, string | undefined>, osvBase?: string,
 *   waivers?: string, base: string, reportOnly: boolean, cwd: string }}
 *   options
 * @returns {{ code: number, summary: string, lines: string[] }}
 */
export function run({ sarif, osvBase, waivers, base, reportOnly, cwd }) {
  const lines = [];
  const missing = [];
  /** The findings in one file, or null when it gave none to trust. */
  const readFindings = (tool, label, file) => {
    if (!file) {
      missing.push(`${label}: no file was named`);
      return null;
    }
    let text;
    try {
      text = readFileSync(path.resolve(cwd, file), 'utf8');
    } catch (error) {
      missing.push(`${label}: ${file} can't be read (${error.code ?? error})`);
      return null;
    }
    const read = findingsOf(tool, text, cwd);
    if ('error' in read) {
      missing.push(`${label}: ${file} ${read.error}`);
      return null;
    }
    return read.findings;
  };
  const findings = TOOLS.flatMap(
    (tool) => readFindings(tool, tool, sarif[tool]) ?? [],
  );
  // Main's advisories matter only when something can be held against the
  // branch.
  let onMain = null;
  if (!reportOnly) {
    const found = readFindings('osv', "osv on main's lockfile", osvBase);
    if (found) {
      onMain = new Set(found.map(advisoryKey).filter((key) => key !== null));
    }
  }

  let valid = [];
  let invalid = [];
  let waiverError = null;
  if (waivers) {
    try {
      ({ valid, invalid } = waiversOf(
        readFileSync(path.resolve(cwd, waivers), 'utf8'),
      ));
    } catch (error) {
      waiverError = `${waivers}: ${error.message}`;
    }
  }

  let changed = null;
  let compared = null;
  let gitError = null;
  if (!reportOnly) {
    try {
      const found = changedFiles({ base, cwd });
      changed = found.files;
      compared = { ...found, count: found.files.size };
    } catch (error) {
      gitError = error.message;
      // What changed is unknown: every high finding is held against the
      // branch, so that nothing passes for want of knowing.
      changed = new Set(findings.map((each) => each.file).concat(MANIFESTS));
    }
  }

  const verdict = judge({
    findings,
    changed,
    waivers: valid,
    exists: (file) => existsSync(path.resolve(cwd, file)),
    onMain,
  });
  if (gitError) missing.push(`What this branch changed: ${gitError}`);
  const text = summary({
    verdict,
    missing,
    invalid,
    waiverError,
    compared,
    reportOnly,
  });

  for (const each of missing) {
    lines.push(`::error title=Security scan::${escapeCommand(each)}`);
  }
  if (waiverError) {
    lines.push(`::error title=Security waivers::${escapeCommand(waiverError)}`);
  }
  for (const finding of verdict.blocking) {
    const at = finding.line ? `,line=${finding.line}` : '';
    lines.push(
      `::error file=${escapeCommand(finding.file, true)}${at},title=${escapeCommand(
        `${finding.tool}: ${finding.rule}`,
        true,
      )}::${escapeCommand(finding.message)}`,
    );
  }
  lines.push(
    `${verdict.blocking.length} high in changed files, ${verdict.waived.length} waived, ${verdict.other.length} listed.`,
  );

  let code = 0;
  if (!reportOnly) {
    if (missing.length > 0 || waiverError) code = 2;
    else if (verdict.blocking.length > 0) code = 1;
  }
  return { code, summary: text, lines };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        codeql: { type: 'string' },
        semgrep: { type: 'string' },
        osv: { type: 'string' },
        'osv-base': { type: 'string' },
        'print-base': { type: 'boolean', default: false },
        waivers: { type: 'string' },
        base: { type: 'string', default: 'origin/main' },
        'report-only': { type: 'boolean', default: false },
        summary: { type: 'string' },
      },
    }));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  if (values['print-base']) {
    try {
      console.log(
        changedFiles({ base: values.base, cwd: process.cwd() }).against,
      );
      process.exit(0);
    } catch (error) {
      console.error(error.message);
      process.exit(2);
    }
  }
  const result = run({
    sarif: { codeql: values.codeql, semgrep: values.semgrep, osv: values.osv },
    osvBase: values['osv-base'],
    waivers: values.waivers,
    base: values.base,
    reportOnly: values['report-only'],
    cwd: process.cwd(),
  });
  if (values.summary) appendFileSync(values.summary, `${result.summary}\n`);
  else console.log(result.summary);
  for (const line of result.lines) console.log(line);
  process.exit(result.code);
}
