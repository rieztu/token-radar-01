// Gate check for a Token Launch Radar output directory.
//
// Usage: node tools/gate-check.mjs <output-dir> <snapshot.json>
//
// Runs seven independent gates over one finished run and reports each one
// as PASS or FAIL. Exit code 0 means every gate passed; any failure exits
// non-zero and the failing gate is named on its own line, so a broken run
// can be diagnosed without re-reading the whole output.
//
// The gates, in order:
//   1. dashboard files   - index.html, app.js, app.css present under dashboard/
//   2. board file        - board.json parses and holds a non-empty rows list
//   3. sort order        - rows run in descending implied_value_usd
//   4. watchlist         - every watchlist slug from the snapshot is ranked
//   5. farm steps        - every row carries a farm plan: steps, a cost, a timing
//   6. screenshots       - the three expected screenshots exist and are non-empty
//   7. dossier equality  - dossier.json is byte-identical to a fresh build
//                          from the same dashboard/ and screenshots/
//
// Gate 7 reuses the project's own dossier builder (vendor/makefun-board.ts),
// the same library the program itself writes dossier.json with, so the
// comparison is against the authoritative derivation, not a second guess.
// The text cap below (65536) is the one the program writes dossier.json with.

import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DASHBOARD_FILES = ['index.html', 'app.js', 'app.css'];
const SCREENSHOT_FILES = ['1-board.png', '2-detail.png', '3-filtered.png'];
const DOSSIER_TEXT_CAP = 65536;
const COST_HINT = /\$|cost|budget|fee|gas/i;
const TIME_HINT = /week|day|month|hour|session/i;

// ------------------------------------------------------------------ inputs

function loadJsonFile(path, label) {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')), error: null };
  } catch (err) {
    return { value: null, error: `${label} at ${path} is unreadable: ${err.message}` };
  }
}

function filePresentNonEmpty(path) {
  try {
    return statSync(path).isFile() && statSync(path).size > 0;
  } catch {
    return false;
  }
}

function buildContext(outDir, snapshotPath) {
  const board = loadJsonFile(join(outDir, 'board.json'), 'board.json');
  const snapshot = loadJsonFile(snapshotPath, 'snapshot');
  const rows =
    board.value !== null && Array.isArray(board.value.rows) ? board.value.rows : null;
  return { outDir, snapshotPath, board, snapshot, rows };
}

// ------------------------------------------------------------------ verdicts

function pass(key, title, detail) {
  return { key, title, ok: true, detail };
}

function fail(key, title, detail) {
  return { key, title, ok: false, detail };
}

// ------------------------------------------------------------------ the gates

function gateDashboardFiles(ctx) {
  const key = 'dashboard-files';
  const title = 'dashboard files';
  const missing = DASHBOARD_FILES.filter(
    (name) => !filePresentNonEmpty(join(ctx.outDir, 'dashboard', name)),
  );
  if (missing.length > 0) {
    return fail(key, title, `missing or empty in dashboard/: ${missing.join(', ')}`);
  }
  return pass(key, title, `${DASHBOARD_FILES.join(', ')} all present and non-empty`);
}

function gateBoardFile(ctx) {
  const key = 'board-file';
  const title = 'board file';
  if (ctx.board.error !== null) return fail(key, title, ctx.board.error);
  if (ctx.rows === null) {
    return fail(key, title, 'board.json has no "rows" array');
  }
  if (ctx.rows.length === 0) return fail(key, title, 'board.json rows array is empty');
  return pass(key, title, `${ctx.rows.length} rows parsed`);
}

function gateSortOrder(ctx) {
  const key = 'sort-order';
  const title = 'sort order';
  if (ctx.rows === null) return fail(key, title, 'board unreadable, order cannot be checked');
  for (let i = 1; i < ctx.rows.length; i++) {
    const prev = ctx.rows[i - 1].implied_value_usd;
    const curr = ctx.rows[i].implied_value_usd;
    if (typeof prev !== 'number' || typeof curr !== 'number' || !Number.isFinite(prev) || !Number.isFinite(curr)) {
      return fail(
        key,
        title,
        `row ${i + 1} (${ctx.rows[i].slug ?? '?'}) or its predecessor lacks a numeric implied_value_usd`,
      );
    }
    if (curr > prev) {
      return fail(
        key,
        title,
        `row ${i + 1} (${ctx.rows[i].slug}) at ${curr} sits above row ${i} (${ctx.rows[i - 1].slug}) at ${prev}`,
      );
    }
  }
  return pass(key, title, `all ${ctx.rows.length} rows in descending implied_value_usd`);
}

function gateWatchlist(ctx) {
  const key = 'watchlist-coverage';
  const title = 'watchlist coverage';
  if (ctx.rows === null) return fail(key, title, 'board unreadable, coverage cannot be checked');
  if (ctx.snapshot.error !== null) return fail(key, title, ctx.snapshot.error);
  const wanted = ctx.snapshot.value?.watchlist;
  if (!Array.isArray(wanted)) {
    return fail(key, title, 'snapshot has no "watchlist" array');
  }
  const ranked = new Set(ctx.rows.map((row) => row.slug));
  const absent = wanted.filter((slug) => !ranked.has(slug));
  if (absent.length > 0) {
    return fail(
      key,
      title,
      `${absent.length} watchlist slug(s) not ranked: ${absent.slice(0, 5).join(', ')}${absent.length > 5 ? ', …' : ''}`,
    );
  }
  return pass(key, title, `all ${wanted.length} watchlist slugs ranked`);
}

function planProblem(row) {
  const steps = row.farm_steps;
  if (!Array.isArray(steps) || steps.length === 0) return 'no farm_steps';
  for (const step of steps) {
    if (typeof step !== 'string' || step.trim() === '') return 'an empty farm step';
  }
  const text = steps.join(' ');
  if (!COST_HINT.test(text)) return 'no cost mentioned in the plan';
  if (!TIME_HINT.test(text)) return 'no timing mentioned in the plan';
  return null;
}

function gateFarmSteps(ctx) {
  const key = 'farm-steps';
  const title = 'farm steps';
  if (ctx.rows === null) return fail(key, title, 'board unreadable, farm plans cannot be checked');
  for (const row of ctx.rows) {
    const problem = planProblem(row);
    if (problem !== null) {
      return fail(key, title, `row ${row.slug ?? row.rank ?? '?'}: ${problem}`);
    }
  }
  return pass(key, title, `every one of ${ctx.rows.length} rows has steps with a cost and a timing`);
}

function gateScreenshots(ctx) {
  const key = 'screenshots';
  const title = 'screenshots';
  const missing = SCREENSHOT_FILES.filter(
    (name) => !filePresentNonEmpty(join(ctx.outDir, 'screenshots', name)),
  );
  if (missing.length > 0) {
    return fail(key, title, `missing or empty in screenshots/: ${missing.join(', ')}`);
  }
  return pass(key, title, `${SCREENSHOT_FILES.join(', ')} all present and non-empty`);
}

async function gateDossier(ctx) {
  const key = 'dossier-byte-equality';
  const title = 'dossier byte-equality';
  const storedPath = join(ctx.outDir, 'dossier.json');
  let stored;
  try {
    stored = readFileSync(storedPath);
  } catch {
    return fail(key, title, `dossier.json at ${storedPath} cannot be read`);
  }
  let builder;
  try {
    ({ buildDossier: builder } = await import('../vendor/makefun-board.ts'));
  } catch (err) {
    return fail(key, title, `dossier library could not be loaded: ${err.message}`);
  }
  let fresh;
  try {
    fresh = Buffer.from(builder(ctx.outDir, { text_max_bytes: DOSSIER_TEXT_CAP }));
  } catch (err) {
    return fail(key, title, `dossier could not be rebuilt: ${err.message}`);
  }
  if (fresh.equals(stored)) {
    return pass(key, title, `dossier.json matches a fresh build (${stored.length} bytes)`);
  }
  let firstDiff = 0;
  const limit = Math.min(fresh.length, stored.length);
  while (firstDiff < limit && fresh[firstDiff] === stored[firstDiff]) firstDiff++;
  const sizeNote =
    fresh.length === stored.length
      ? `${stored.length} bytes each`
      : `fresh build ${fresh.length} bytes vs stored ${stored.length} bytes`;
  return fail(key, title, `dossier.json differs (${sizeNote}); first differing byte at offset ${firstDiff}`);
}

// ------------------------------------------------------------------ runner

const GATES = [
  gateDashboardFiles,
  gateBoardFile,
  gateSortOrder,
  gateWatchlist,
  gateFarmSteps,
  gateScreenshots,
  gateDossier,
];

function usage() {
  console.error('usage: node tools/gate-check.mjs <output-dir> <snapshot.json>');
}

async function main(argv) {
  if (argv.length !== 2) {
    usage();
    return 2;
  }
  const [outDirArg, snapshotArg] = argv;
  const ctx = buildContext(resolve(outDirArg), resolve(snapshotArg));

  const verdicts = [];
  for (const gate of GATES) {
    verdicts.push(await gate(ctx));
  }

  verdicts.forEach((v, i) => {
    const mark = v.ok ? 'PASS' : 'FAIL';
    console.log(`[${mark}] ${i + 1}/7 ${v.title}: ${v.detail}`);
  });

  const failures = verdicts.filter((v) => !v.ok);
  if (failures.length === 0) {
    console.log(`\nAll 7 checks passed.`);
    return 0;
  }
  console.log(
    `\n${failures.length} check(s) failed: ${failures.map((v) => v.title).join(', ')}.`,
  );
  return 1;
}

process.exitCode = await main(process.argv.slice(2));
