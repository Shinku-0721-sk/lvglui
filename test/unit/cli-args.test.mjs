// parseArgs is pure: keep it importable without running a command. These tests
// pin the flag names the CLI contract exposes (camelCase) and the dsh/help
// special cases.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { parseArgs, USAGE, validationProblem } from '../../cli/lvglui.mjs';

const CLI = path.resolve(import.meta.dirname, '../../cli/lvglui.mjs');

test('defaults to render in the current project', () => {
  const parsed = parseArgs([]);
  assert.equal(parsed.command, 'render');
  assert.equal(parsed.flags.project, process.env.LVGLUI_PROJECT || process.cwd());
  assert.deepEqual(parsed.positionals, []);
});

test('global flags map to camelCase and numeric values', () => {
  const parsed = parseArgs([
    'render',
    '--project', 'D:/proj/lvglui_app',
    '--width', '240',
    '--height', '320',
    '--frames', '30',
    '--out', 'D:/tmp/out',
    '--no-build',
    '--json',
  ]);
  assert.equal(parsed.command, 'render');
  assert.deepEqual(parsed.flags, {
    project: 'D:/proj/lvglui_app',
    width: 240,
    height: 320,
    frames: 30,
    out: 'D:/tmp/out',
    noBuild: true,
    json: true,
  });
  assert.deepEqual(parsed.positionals, []);
});

test('flags may appear before the command and accept = syntax', () => {
  const parsed = parseArgs(['--project=D:/p', '--width=240', 'build']);
  assert.equal(parsed.command, 'build');
  assert.equal(parsed.flags.project, 'D:/p');
  assert.equal(parsed.flags.width, 240);
});

test('dsh install is one command with no extra positionals', () => {
  const parsed = parseArgs(['dsh', 'install', '--project', 'D:/p']);
  assert.equal(parsed.command, 'dsh install');
  assert.deepEqual(parsed.positionals, []);
  assert.equal(parsed.flags.project, 'D:/p');
});

test('--help selects the help command', () => {
  assert.equal(parseArgs(['--help']).command, 'help');
  assert.equal(parseArgs(['help']).command, 'help');
});

test('unknown flags stay in flags for main to reject', () => {
  const parsed = parseArgs(['render', '--entry']);
  assert.equal(parsed.flags.entry, true);
  const withValue = parseArgs(['render', '--entry', 'ui_start']);
  assert.equal(withValue.flags.entry, true);
  assert.deepEqual(withValue.positionals, ['ui_start']);
});

test('importing the CLI does not execute main', () => {
  const script = [
    `await import(${JSON.stringify(pathToFileURL(CLI).href)});`,
    "console.log('imported');",
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstderr: ${run.stderr}`);
  assert.equal(run.stdout.trim(), 'imported');
  assert.equal(run.stderr, '');
});
test('--scroll is a render-only value flag', () => {
  const parsed = parseArgs(['render', '--scroll', 'fixture.page=bottom']);
  assert.equal(parsed.flags.scroll, 'fixture.page=bottom');
  assert.equal(parseArgs(['render', '--scroll=120']).flags.scroll, '120');
  assert.equal(parseArgs(['render', '--scroll', '120', '--all-pages']).flags.allPages, true);
});

test('--scroll and --max-heap-pct are render-only flags', () => {
  const parsed = parseArgs(['render', '--scroll', 'fixture.page=bottom', '--max-heap-pct', '70']);
  assert.equal(parsed.flags.scroll, 'fixture.page=bottom');
  assert.equal(parsed.flags.maxHeapPct, 70);
  assert.equal(parseArgs(['render', '--scroll=120']).flags.scroll, '120');
  assert.equal(parseArgs(['render', '--scroll', '120', '--all-pages']).flags.allPages, true);
});

test('validationProblem gates --stop to preview', () => {
  const base = { project: 'D:/proj/lvglui_app' };
  assert.equal(validationProblem('preview', { ...base, stop: true }, []), null);
  assert.match(validationProblem('render', { ...base, stop: true }, []), /只用于 preview/);
});

test('validationProblem gates scroll and heap budget before any work starts', () => {
  const base = { project: 'D:/x' };
  assert.equal(validationProblem('render', { ...base, scroll: '120' }, []), null);
  assert.match(validationProblem('preview', { ...base, scroll: '120' }, []), /只用于 render/);
  assert.match(
    validationProblem('render', { ...base, scroll: '120', allPages: true }, []),
    /不能同时使用/,
  );
  assert.match(validationProblem('render', { ...base, scroll: '' }, []), /需要一个值.*top\|bottom/);

  assert.equal(validationProblem('render', { ...base, maxHeapPct: 70 }, []), null);
  assert.match(validationProblem('preview', { ...base, maxHeapPct: 70 }, []), /只用于 render/);
  assert.match(
    validationProblem('render', { ...base, maxHeapPct: 70, allPages: true }, []),
    /不能同时使用/,
  );
  assert.match(validationProblem('render', { ...base, maxHeapPct: 0 }, []), /1-100/);
  assert.match(validationProblem('render', { ...base, maxHeapPct: 101 }, []), /1-100/);
  assert.match(validationProblem('render', { ...base, maxHeapPct: 'x' }, []), /1-100/);
});

test('--rebuild / --force-build are render-only and conflict with --no-build', () => {
  const base = { project: 'D:/proj/lvglui_app' };
  const rebuild = parseArgs(['render', '--rebuild']);
  assert.equal(rebuild.flags.rebuild, true);
  assert.equal(validationProblem('render', { ...base, rebuild: true }, []), null);
  const forceBuild = parseArgs(['render', '--force-build']);
  assert.equal(forceBuild.flags.forceBuild, true);
  assert.equal(validationProblem('render', { ...base, forceBuild: true }, []), null);

  assert.match(validationProblem('build', { ...base, rebuild: true }, []), /只用于 render/);
  assert.match(
    validationProblem('render', { ...base, rebuild: true, noBuild: true }, []),
    /不能同时使用/,
  );
  assert.match(
    validationProblem('render', { ...base, forceBuild: true, noBuild: true }, []),
    /不能同时使用/,
  );
});

test('validationProblem rejects --page for build, watch, and serve', () => {
  const base = { project: 'D:/proj/lvglui_app', page: 'home' };
  assert.equal(validationProblem('render', base, []), null);
  assert.equal(validationProblem('preview', base, []), null);
  for (const cmd of ['build', 'watch', 'serve']) {
    assert.match(validationProblem(cmd, base, []), /--page 只用于 render 或 preview/);
  }
});

test('P1-32: boolean flags reject inline =value instead of treating "false" as truthy', () => {
  for (const arg of ['--json=false', '--no-render=false', '--dry-run=false', '--verify=false', '--help=false']) {
    const parsed = parseArgs(['render', arg]);
    assert.notEqual(parsed.command, 'help', `${arg} must not switch to help`);
    assert.equal(parsed.flags.json, undefined, `${arg} must not set json`);
    assert.equal(parsed.flags.noRender, undefined, `${arg} must not set noRender`);
    assert.equal(parsed.flags.dryRun, undefined, `${arg} must not set dryRun`);
    assert.equal(parsed.flags.verify, undefined, `${arg} must not set verify`);
    const problem = validationProblem(parsed.command, parsed.flags, parsed.positionals);
    assert.ok(problem, `${arg} must be rejected`);
    assert.match(problem, /does not take a value/);
  }
  // The CLI entry exits 2 for both a normal subcommand and --help=false.
  for (const argv of [['render', '--json=false'], ['--help=false']]) {
    const run = spawnSync(process.execPath, [CLI, ...argv], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
    assert.equal(run.status, 2, `${argv.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /does not take a value/);
    assert.equal(run.stdout, '');
  }
});

test('P1-33: validationProblem rejects flags outside the per-command allowlist', () => {
  const rejected = [
    [['init', '--dry-run', '--width', '240', '--height', '320'], /--dry-run/],
    [['font', 'off', '--dry-run'], /--dry-run/],
    [['font', 'add', '--dry-run'], /--dry-run/],
    [['dsh', 'install', '--dry-run'], /--dry-run/],
    [['watch', '--no-build'], /--no-build/],
    [['replay', '--list', '--frames', '99'], /--frames/],
    [['render', '--topmost'], /--topmost/],
    [['render', '--no-render'], /--no-render/],
    [['init', '--json'], /--json/],
    [['build', '--no-build'], /--no-build/],
    [['font', 'status', '--preset', 'noto-sans-sc'], /--preset/],
  ];
  for (const [argv, pattern] of rejected) {
    const parsed = parseArgs(argv);
    const problem = validationProblem(parsed.command, parsed.flags, parsed.positionals);
    assert.ok(problem, `${argv.join(' ')} must be rejected`);
    assert.match(problem, pattern);
  }

  const accepted = [
    ['render', ['render', '--json', '--width', '240', '--height', '320', '--shape', 'round', '--frames', '2', '--seed', '1', '--out', 'out', '--no-build', '--page', 'home', '--max-heap-pct', '80', '--mock', 'a=1', '--mock-file', 's.json', '--expect', '{"target":"@a","exists":true}', '--save', 's1', '--save-on-fail', 'f1']],
    ['render (gestures)', ['render', '--gesture', 'tap:@btn', '--tap', '1,2', '--scroll', '10', '--rebuild', '--force-build']],
    ['replay', ['replay', 's1', '--json', '--verify', '--no-build', '--out', 'out', '--to-step', '1', '--save', 's2', '--branch-gesture', 'tap:@btn', '--branch-mock', '{"a":1}', '--max-heap-pct', '80', '--width', '240', '--height', '320', '--shape', 'round']],
    ['replay --list', ['replay', '--list', '--json']],
    ['scenes', ['scenes', '--json']],
    ['build', ['build', '--json', '--width', '240', '--height', '320']],
    ['watch', ['watch', '--width', '240', '--height', '320', '--frames', '2', '--out', 'out']],
    ['serve', ['serve', '--port', '8765', '--no-build', '--out', 'out', '--frames', '2', '--width', '240', '--height', '320']],
    ['preview', ['preview', '--json', '--topmost', '--stop', '--page', 'home', '--shape', 'round', '--mock', 'a=1', '--mock-file', 's.json']],
    ['init', ['init', '--width', '240', '--height', '320', '--shape', 'round', '--force', '--no-render', '--frames', '2', '--out', 'out']],
    ['new', ['new', 'about', '--json', '--dry-run']],
    ['doctor', ['doctor', '--json']],
    ['font add', ['font', 'add', '--json', '--preset', 'noto-sans-sc', '--size', '16', '--chars', '你好', '--name', 'ui_font_x', '--dynamic', 'labels', '--fs-path', 'A:/x.ttf', '--freetype-dir', 'C:/ft']],
    ['font off', ['font', 'off', '--json']],
    ['font status', ['font', 'status', '--json']],
    ['setup', ['setup', '--json', '--yes', '--force', '--dry-run', '--url', 'https://x/y.zip', '--sha256', 'a'.repeat(64), '--dir', 'D:/t']],
    ['dsh install', ['dsh', 'install', '--json']],
  ];
  for (const [label, argv] of accepted) {
    const parsed = parseArgs(argv);
    assert.equal(
      validationProblem(parsed.command, parsed.flags, parsed.positionals),
      null,
      `${label} must be accepted (${argv.join(' ')})`,
    );
  }
});

test('P1-34: string flags reject missing/empty values and font add rejects --preset with a positional', () => {
  for (const flag of ['--font', '--preset', '--dynamic', '--name', '--fs-path', '--freetype-dir', '--chars']) {
    const parsed = parseArgs(['font', 'add', flag]);
    const problem = validationProblem(parsed.command, parsed.flags, parsed.positionals);
    assert.ok(problem, `font add ${flag} without a value must be rejected`);
    assert.match(problem, new RegExp(`${flag} `));
    assert.match(problem, /非空字符串/);
  }
  for (const argv of [
    ['font', 'add', '--font='],
    ['font', 'add', '--preset='],
    ['font', 'add', '--chars', ''],
    ['font', 'add', '--dynamic', '   '],
  ]) {
    const parsed = parseArgs(argv);
    const problem = validationProblem(parsed.command, parsed.flags, parsed.positionals);
    assert.ok(problem, `${argv.join(' ')} must be rejected`);
    assert.match(problem, /非空字符串/);
  }
  const positionalPreset = parseArgs(['font', 'add', 'custom.ttf', '--preset', 'noto-sans-sc']);
  assert.match(
    validationProblem(positionalPreset.command, positionalPreset.flags, positionalPreset.positionals),
    /--preset/,
  );
  const fontAndPreset = parseArgs(['font', 'add', '--font', 'custom.ttf', '--preset', 'noto-sans-sc']);
  assert.match(
    validationProblem(fontAndPreset.command, fontAndPreset.flags, fontAndPreset.positionals),
    /--preset/,
  );

  const run = spawnSync(process.execPath, [CLI, 'font', 'add', '--project', process.cwd(), '--font'], {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /--font/);
});

test('P2-19/P2-20: USAGE lists font and dsh install under --json and top|bottom under --scroll', () => {
  const jsonLine = USAGE.split(/\r?\n/).find((line) => line.includes('--json'));
  assert.ok(jsonLine, 'missing --json line in USAGE');
  assert.match(jsonLine, /\bfont\b/);
  assert.match(jsonLine, /\bdsh install\b/);

  const scrollLine = USAGE.split(/\r?\n/).find((line) => line.includes('--scroll'));
  assert.ok(scrollLine, 'missing --scroll line in USAGE');
  assert.match(scrollLine, /<name>=top\|bottom/);
});

test('M24a: CLI gates --sim, --sim-duration, --sim-timeout and --tick-ms to render with range checks', () => {
  const ok = parseArgs(['render', '--sim', 'node sim.mjs', '--sim-duration', '1500', '--sim-timeout', '5000', '--tick-ms', '10']);
  assert.equal(validationProblem(ok.command, ok.flags, ok.positionals), null);
  assert.equal(ok.flags.sim, 'node sim.mjs');
  assert.equal(ok.flags.simDuration, 1500);
  assert.equal(ok.flags.simTimeout, 5000);
  assert.equal(ok.flags.tickMs, 10);

  const okTickOnly = parseArgs(['render', '--tick-ms', '1']);
  assert.equal(validationProblem(okTickOnly.command, okTickOnly.flags, okTickOnly.positionals), null);

  for (const argv of [
    ['build', '--sim', 'node sim.mjs'],
    ['build', '--tick-ms', '16'],
    ['render', '--sim', 'node sim.mjs', '--all-pages'],
    ['render', '--sim-duration', '1000'],
    ['render', '--sim-timeout', '5000'],
    ['render', '--sim', 'node sim.mjs', '--sim-duration', '0'],
    ['render', '--sim', 'node sim.mjs', '--sim-duration', '600001'],
    ['render', '--sim', 'node sim.mjs', '--sim-timeout', '50'],
    ['render', '--tick-ms', '0'],
    ['render', '--tick-ms', '34'],
    ['render', '--sim', '   '],
  ]) {
    const parsed = parseArgs(argv);
    assert.ok(validationProblem(parsed.command, parsed.flags, parsed.positionals), `expected rejection: ${argv.join(' ')}`);
  }
});

test('M25a: CLI gates preview sim flags, mutual exclusion, and ranges with exit code 2', () => {
  const okPreview = parseArgs([
    'preview', '--sim', 'node sim.mjs',
    '--sim-duration', '2000', '--sim-timeout', '8000',
    '--tick-ms', '16', '--sim-speed', '2.5', '--sim-loop',
  ]);
  assert.equal(validationProblem(okPreview.command, okPreview.flags, okPreview.positionals), null);
  assert.equal(okPreview.flags.simSpeed, 2.5);
  assert.equal(okPreview.flags.simLoop, true);

  for (const argv of [
    ['preview', '--stop', '--sim', 'node sim.mjs'],
    ['preview', '--stop', '--sim-loop'],
    ['preview', '--stop', '--tick-ms', '16'],
    ['preview', '--sim', 'node sim.mjs', '--sim-loop=false'],
    ['preview', '--sim', 'node sim.mjs', '--sim-speed', '99'],
    ['preview', '--sim', 'node sim.mjs', '--sim-speed', '0.1'],
    ['preview', '--sim', 'node sim.mjs', '--sim-speed', 'fast'],
    ['preview', '--sim-loop'],
    ['preview', '--sim-speed', '2'],
    ['preview', '--sim-duration', '1000'],
    ['preview', '--sim-timeout', '5000'],
    ['preview', '--tick-ms', '16'],
    ['render', '--sim', 'node sim.mjs', '--sim-speed', '2'],
    ['render', '--sim', 'node sim.mjs', '--sim-loop'],
  ]) {
    const parsed = parseArgs(argv);
    assert.ok(validationProblem(parsed.command, parsed.flags, parsed.positionals), `expected rejection: ${argv.join(' ')}`);
  }

  for (const argv of [
    ['preview', '--stop', '--sim', 'node sim.mjs'],
    ['preview', '--sim', 'node sim.mjs', '--sim-loop=false'],
    ['preview', '--sim', 'node sim.mjs', '--sim-speed', '99'],
    ['preview', '--sim-loop'],
    ['preview', '--tick-ms', '16'],
  ]) {
    const run = spawnSync(process.execPath, [CLI, ...argv], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    assert.equal(run.status, 2, `${argv.join(' ')}: stdout=${run.stdout} stderr=${run.stderr}`);
  }
});

test('M26a: CLI gates --strict-sim to render (with --sim) and replay, rejects inline values and wrong commands', () => {
  const okRender = parseArgs(['render', '--sim', 'node sim.mjs', '--strict-sim']);
  assert.equal(validationProblem(okRender.command, okRender.flags, okRender.positionals), null);
  assert.equal(okRender.flags.strictSim, true);

  const okReplay = parseArgs(['replay', 'foo', '--strict-sim']);
  assert.equal(validationProblem(okReplay.command, okReplay.flags, okReplay.positionals), null);
  assert.equal(okReplay.flags.strictSim, true);

  for (const argv of [
    ['render', '--strict-sim'],
    ['render', '--sim', '   ', '--strict-sim'],
    ['render', '--sim', 'node sim.mjs', '--strict-sim=false'],
    ['preview', '--strict-sim'],
    ['preview', '--sim', 'node sim.mjs', '--strict-sim'],
    ['replay', '--list', '--strict-sim'],
    ['build', '--strict-sim'],
  ]) {
    const parsed = parseArgs(argv);
    assert.ok(validationProblem(parsed.command, parsed.flags, parsed.positionals), `expected rejection: ${argv.join(' ')}`);
  }

  // Usage errors exit with code 2 without touching the project.
  for (const argv of [
    ['render', '--strict-sim'],
    ['render', '--sim', 'node sim.mjs', '--strict-sim=false'],
    ['preview', '--strict-sim'],
  ]) {
    const run = spawnSync(process.execPath, [CLI, ...argv], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    assert.equal(run.status, 2, `${argv.join(' ')}: stdout=${run.stdout} stderr=${run.stderr}`);
  }
});
