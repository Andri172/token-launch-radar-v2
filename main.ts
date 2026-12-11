// Token Radar v2 entry point (Node 22+, standard library only).
//
// Reads the sealed snapshot (/input/snapshot.json, or --input <file|dir>),
// builds the ranked board with lib/model.ts, and writes into the output
// directory (MAKEFUN_OUTPUT_DIR, --output, or /output):
//   board.json   the ranked rows the gate checks
//   data.js      window.RADAR = {...} for the static dashboard
//   dashboard/   copied static page (index.html, app.css, app.js)
//   screenshots/ copied board/detail/filtered images
//   dossier.json written LAST via the vendored make.fun library; the
//                scorer rebuilds it from the output and compares bytes.
//
// Local run:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import {
  copyFileSync, existsSync, mkdirSync,
  readFileSync, readdirSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

// Caps mirrored from the competition gate: text is shaped to 64KiB,
// screenshots and dashboard size refuse beyond these bounds.
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function option(name: string, fallback: string): string {
  const argv = process.argv.slice(2);
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && at + 1 < argv.length ? argv[at + 1]! : fallback;
}

function fail(message: string, code = 1): never {
  process.stderr.write(`token radar v2: ${message}\n`);
  process.exit(code);
}

const inputArg = option('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  fail(`no snapshot at ${inputFile} — pass --input <snapshot.json|directory>`, 2);
}
const outDir = option('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) fail(`board refused by self-check: ${issue}`);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(outDir, 'data.js'), dataScript(radar));

/** Copy a directory's regular, non-dot files; returns the names copied. */
function copyDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const names: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const src = join(from, name);
    if (!statSync(src).isFile()) continue;
    copyFileSync(src, join(to, name));
    names.push(name);
  }
  return names;
}

const dashFiles = copyDir(join(here, 'dashboard'), join(outDir, 'dashboard'));
if (dashFiles.length === 0) fail('dashboard/ is empty');
const shots = copyDir(join(here, 'screenshots'), join(outDir, 'screenshots'));
if (shots.length < 3) fail(`screenshots/ holds ${shots.length} images; hand in 3`);
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) fail(`screenshots/${name}: name must be letters, digits, . _ -`);
}

// Dossier last, always.
writeFileSync(
  join(outDir, 'dossier.json'),
  buildDossier(outDir, {
    text_max_bytes: TEXT_MAX_BYTES,
    screenshots: SCREENSHOT_CAPS,
    dashboard: DASHBOARD_CAPS,
  }),
);

const m = radar.metrics;
process.stdout.write(
  `token radar v2: ${radar.lanes.total} protocols accounted ` +
  `(${radar.lanes.live_token} live-token, ${radar.lanes.ranked_pre_token} ranked, ` +
  `${radar.lanes.wrapped_staked_bridge_cex} wrapped/staked/bridge/CEX, ` +
  `${radar.lanes.versioned} versioned); watchlist ${radar.lanes.watchlist} covered\n` +
  `token radar v2: value 2x2 median error — base CV x${m.value_cv_median_x_base} / ` +
  `walk-forward x${m.value_walkforward_median_x_base}; +age/age-missing/chains CV ` +
  `x${m.value_cv_median_x_age_chains} / walk-forward x${m.value_walkforward_median_x_age_chains}; ` +
  `chosen ${m.value_variant} (CV x${m.value_cv_median_x} vs naive x${m.value_naive_cv_median_x}, ` +
  `walk-forward x${m.value_walkforward_median_x}, 80% band coverage ${m.value_interval_coverage})\n` +
  `token radar v2: selection — ${m.value_selection_verdict}\n` +
  `odds AUC ${m.odds_auc}, Brier ${m.odds_brier} vs base ${m.odds_base_brier} (lambda ${m.odds_lambda} by CV Brier)\n` +
  `token radar v2: wrote board.json (${board.length} rows), data.js, dashboard/ ` +
  `(${dashFiles.length} files), screenshots/ (${shots.length}), dossier.json to ${outDir}\n`,
);
