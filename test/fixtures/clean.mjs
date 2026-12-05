#!/usr/bin/env node
// Remove the integration tests' generated state: the shared working copy under
// the OS temp directory (fixture project, fake ESP-IDF and warm build) and the
// fetched LVGL source plus download staging. Committed files are never touched.
//
// Safe to run repeatedly: a missing path is reported as already absent.

import fs from 'node:fs';
import path from 'node:path';

import { repoRoot, workDir } from '../integration/helpers/fixture.mjs';

const TMP_DIR = path.join(repoRoot, 'test', '.tmp');
const TARGETS = [
  workDir,
  path.join(TMP_DIR, 'lvgl'),
  path.join(TMP_DIR, 'download'),
];

let removed = 0;
for (const target of TARGETS) {
  if (!fs.existsSync(target)) {
    console.log(`absent ${target}`);
    continue;
  }
  fs.rmSync(target, { recursive: true, force: true });
  console.log(`removed ${target}`);
  removed++;
}
console.log(`${removed} of ${TARGETS.length} paths removed`);