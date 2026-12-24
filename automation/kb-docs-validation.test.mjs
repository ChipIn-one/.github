import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowPath = resolve(root, '.github/workflows/kb-docs-validation.yml');

test('KB docs validation stays external, exact-revision, read-only, and fail-closed', async () => {
  const workflow = await readFile(workflowPath, 'utf8');
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /CHIPIN_DEV_READ_TOKEN/);
  assert.match(workflow, /gh api "repos\/\$\{KB_REPOSITORY\}\/git\/ref\/heads\/\$\{KB_BRANCH\}"/);
  assert.match(workflow, /checkout --quiet --detach "\$TARGET_SHA"/);
  assert.doesNotMatch(workflow, /uses: actions\/checkout@/);
  assert.match(workflow, /git -c credential\.helper= -c credential\.helper='!gh auth git-credential'/);
  // full history (the validator compares with master), and no output but one fixed message on failure
  assert.match(workflow, /^ +clone --quiet --no-checkout "https:\/\/github\.com\/\$\{KB_REPOSITORY\}\.git" "\$KB_PATH" &&$/m);
  assert.match(workflow, /^ +git -C "\$KB_PATH" checkout --quiet --detach "\$TARGET_SHA"; \} > \/dev\/null 2>&1; then$/m);
  assert.match(workflow, /^ +if ! python -m pip install [^\n]* > \/dev\/null 2>&1; then$/m);
  assert.match(workflow, /python-version: '3\.13'/);
  assert.match(workflow, /infra\/requirements-docs\.txt/);
  assert.match(workflow, /check-docs\.py --self-test > \/dev\/null 2>&1$/m);
  assert.match(workflow, /check-docs\.py --base master > \/dev\/null 2>&1$/m);
  assert.match(workflow, /validatorBlob/);
  assert.match(workflow, /requirementsBlob/);
  assert.match(workflow, /github\.run_attempt/);
  assert.match(workflow, /outcome=complete/);
  assert.match(workflow, /Enforce fail-closed validation/);
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /pull_request_target:/);
  assert.doesNotMatch(workflow, /^\s+(issues|pull-requests|actions): write$/m);
});
