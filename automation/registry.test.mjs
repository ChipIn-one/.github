import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SUPPORTED_REPOSITORIES, readTaskIdentityMarker } from './development-link.mjs';
import { isSupportedIntakeRepository } from './issue-intake.mjs';
import { admissionProfile, admissionRepositories, requiredOwner } from './issue-admission.mjs';
import { taskIdentitiesForPr } from './issue-admission-pr.mjs';
import {
  KIND_DEFAULTS, REGISTRY_PATH, RegistryError, getRepositoryProfile, integrationBranch,
  listRepositories, loadRegistry, main, parseYamlSubset, requireRepositoryProfile, validateRegistry,
} from './registry.mjs';

const FE = 'ChipIn-one/chipin-frontend';
const BE = 'ChipIn-one/chipin-backend';
const ANDROID = 'ChipIn-one/chipin-android';
const IOS = 'ChipIn-one/chipin-ios';
const KB = 'ChipIn-one/chipin-knowledge-base';
const META = 'ChipIn-one/.github';
const NOTIF = 'ChipIn-one/chipin-notifications'; // archived, not registered (.github#442)
const PY = 'ChipIn-one/chipin-backend-python';
const SLACK = 'ChipIn-one/slack-rofls';
// a registered repository with every capability off (no live record has this): the live file plus one fixture record
const OFF = 'ChipIn-one/example-off';
const WITH_OFF = loadRegistry({ text: `${readFileSync(REGISTRY_PATH, 'utf8')}
  - repository: ${OFF}
    kind: docs
    visibility: private
    owner: null
    branches: { default: master, integration: master }
    deploymentProfile: none
    completion: manual
    protection: unavailable
    requiredChecks: []
    release: { strategy: none }
    capabilities: { admission: off, developmentLink: off, prMetadata: off, relationships: off, completion: manual, milestones: off, dependabot: off, agentRouting: off }
` });

const record = (overrides = {}) => ({
  repository: 'ChipIn-one/example', kind: 'code', visibility: 'public', owner: 'syllik',
  branches: { default: 'main', integration: 'main' }, deploymentProfile: 'none',
  completion: 'production-merge', protection: 'unavailable', requiredChecks: [], release: { strategy: 'none' }, ...overrides,
});
const document = (repositories = [record()]) => ({
  schemaVersion: 1, standardVersion: 'v1', project: { number: 5, statuses: ['Backlog', 'Done'] }, repositories,
});
const rejects = (fn, code) => assert.throws(fn, error => error instanceof RegistryError && error.code === code,
  `expected ${code}`);

test('YAML subset: block and flow collections, comments, scalars', () => {
  const parsed = parseYamlSubset([
    '# header',
    'a: 1  # trailing',
    'b: [x y, "q # not comment", \'s\']',
    'c: { k: v, n: null, t: true, e: [] }',
    'list:',
    '  - name: one',
    '    deep:',
    '      - 7',
    '  - plain',
    'empty:',
    'tail: value',
  ].join('\n'));
  assert.deepEqual(parsed, {
    a: 1, b: ['x y', 'q # not comment', 's'], c: { k: 'v', n: null, t: true, e: [] },
    list: [{ name: 'one', deep: [7] }, 'plain'], empty: null, tail: 'value',
  });
});

test('YAML subset rejects what it does not understand instead of guessing', () => {
  rejects(() => parseYamlSubset(''), 'YAML_EMPTY');
  rejects(() => parseYamlSubset('a: 1\na: 2'), 'YAML_DUPLICATE_KEY');
  rejects(() => parseYamlSubset('a: { k: 1, k: 2 }'), 'YAML_DUPLICATE_KEY');
  rejects(() => parseYamlSubset('a:\n\tb: 1'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('a: &anchor 1'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('a: |\n  text'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('a: !tag 1'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('a: b: c'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('a: [1, 2'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('a: "open'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('a: [1] extra'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('---\na: 1'), 'YAML_UNSUPPORTED');
  rejects(() => parseYamlSubset('a: 1\n  b: 2'), 'YAML_INDENT');
  rejects(() => parseYamlSubset('just text'), 'YAML_SYNTAX');
});

test('workflow-registry.yaml matches the approved standard exactly', () => {
  const registry = loadRegistry();
  assert.equal(registry.schemaVersion, 1);
  assert.equal(registry.standardVersion, 'v1');
  assert.deepEqual(registry.project, { number: 5, statuses: ['Backlog', 'Todo', 'In Progress', 'Awaiting release', 'Done'] });
  assert.deepEqual(registry.repositories.map(profile => profile.repository), [FE, BE, ANDROID, IOS, KB, META]);

  // .github#216: canonical master, deployment-receipt with production evidence, deploy tags;
  // .github#217: engine on, run only by the org sweep (no FE completion caller, owner decision 2026-10-22)
  assert.deepEqual(getRepositoryProfile(FE), {
    repository: FE, kind: 'code', visibility: 'private', owner: 'syllik',
    branches: { default: 'master', integration: 'master', promotion: null },
    deploymentProfile: 'production', completion: 'deployment-receipt', completionRunner: 'org-sweep',
    // .github#337: per-environment evidence, the Workers app receipt of release-after-promote.yml (chipin-frontend#1215
    // PR 4c) proven by its run; the Vercel entry left with Vercel (chipin-frontend#1398, .github#348)
    productionEvidence: [
      { environment: 'Workers Production \u2013 chipin-app', creator: 'github-actions[bot]', task: 'deploy:workers-production',
        verifier: 'workflow-run', workflow: '.github/workflows/release-after-promote.yml', branch: 'master', job: 'receipt', payload: 'workers-app' },
    ],
    protection: 'ruleset',
    // the five checks of the live master ruleset (.github#390, .github#248)
    requiredChecks: ['frontend-ci', 'design-approval', 'semgrep', 'zizmor-gitleaks', 'admission'],
    requireUpToDateBranch: false,
    release: { strategy: 'deploy-tag', trigger: 'production-deploy', tagPrefix: 'v', tagProtection: 'ruleset' },
    capabilities: { admission: 'required', developmentLink: 'required', prMetadata: 'required',
      relationships: 'required', completion: 'automatic', milestones: 'enabled',
      dependabot: 'required', agentRouting: 'required' },
  });
  // chipin-backend#184 (step A3): engine on, receipt of record-receipt verified against its Deploy Production run;
  // productionEvidence replaces release.productionSource (only one production source is allowed)
  assert.deepEqual(getRepositoryProfile(BE), {
    repository: BE, kind: 'code', visibility: 'private', owner: 'olegbal',
    branches: { default: 'develop', integration: 'develop', promotion: null },
    deploymentProfile: 'production', completion: 'deployment-receipt', completionRunner: 'repository',
    productionEvidence: { environment: 'production-receipt', creator: 'github-actions[bot]', task: 'deploy:image-receipt',
      verifier: 'workflow-run', workflow: '.github/workflows/deploy-production.yml', branch: 'develop', job: 'record-receipt' },
    protection: 'unavailable',
    requiredChecks: ['Unit and integration tests'], requireUpToDateBranch: false,
    release: { strategy: 'deploy-tag', trigger: 'production-deploy', tagPrefix: 'v' },
    capabilities: { admission: 'advisory', developmentLink: 'required', prMetadata: 'required',
      relationships: 'required', completion: 'automatic', milestones: 'enabled',
      dependabot: 'required', agentRouting: 'required' },
  });
  // .github#428: registered before its first code, so no deployment and no release yet; the ruleset came first
  assert.deepEqual(getRepositoryProfile(ANDROID), {
    repository: ANDROID, kind: 'code', visibility: 'private', owner: 'syllik',
    branches: { default: 'master', integration: 'master', promotion: null },
    deploymentProfile: 'none', completion: 'integration-merge', completionRunner: 'repository', protection: 'ruleset', requiredChecks: ['admission', 'secret-scan'], requireUpToDateBranch: true,
    release: { strategy: 'none', trigger: null, tagPrefix: 'v' },
    capabilities: { admission: 'required', developmentLink: 'required', prMetadata: 'required',
      relationships: 'required', completion: 'automatic', milestones: 'off',
      dependabot: 'required', agentRouting: 'required' },
  });
  // .github#433: the same model as chipin-android, another owner
  assert.deepEqual(getRepositoryProfile(IOS), {
    repository: IOS, kind: 'code', visibility: 'private', owner: 'olegbal',
    branches: { default: 'master', integration: 'master', promotion: null },
    deploymentProfile: 'none', completion: 'integration-merge', completionRunner: 'repository', protection: 'unavailable', requiredChecks: [], requireUpToDateBranch: false,
    release: { strategy: 'none', trigger: null, tagPrefix: 'v' },
    capabilities: { admission: 'advisory', developmentLink: 'required', prMetadata: 'required',
      relationships: 'required', completion: 'automatic', milestones: 'off',
      dependabot: 'required', agentRouting: 'required' },
  });
  assert.deepEqual(getRepositoryProfile(KB), {
    repository: KB, kind: 'docs', visibility: 'private', owner: null,
    branches: { default: 'master', integration: 'master', promotion: null },
    deploymentProfile: 'none', completion: 'integration-merge', completionRunner: 'repository', protection: 'ruleset', requiredChecks: ['docs-check'], requireUpToDateBranch: false,
    release: { strategy: 'none', trigger: null, tagPrefix: 'v' },
    capabilities: { admission: 'advisory', developmentLink: 'required', prMetadata: 'off',
      relationships: 'required', completion: 'automatic', milestones: 'off',
      dependabot: 'required', agentRouting: 'required' },
  });
  assert.deepEqual(getRepositoryProfile(META), {
    repository: META, kind: 'meta', visibility: 'public', owner: 'syllik',
    branches: { default: 'master', integration: 'master', promotion: null },
    deploymentProfile: 'none', completion: 'integration-merge', completionRunner: 'repository', protection: 'ruleset',
    requiredChecks: ['evaluate-fixtures'], requireUpToDateBranch: true,
    release: { strategy: 'semver-by-impact', trigger: 'integration-merge', tagPrefix: 'v' },
    capabilities: { admission: 'advisory', developmentLink: 'required', prMetadata: 'off',
      relationships: 'required', completion: 'automatic', milestones: 'off',
      dependabot: 'required', agentRouting: 'required' },
  });
  // every capability off, no release, protection unavailable without checks: valid, only in the fixture
  assert.deepEqual(getRepositoryProfile(OFF, WITH_OFF), {
    repository: OFF, kind: 'docs', visibility: 'private', owner: null,
    branches: { default: 'master', integration: 'master', promotion: null },
    deploymentProfile: 'none', completion: 'manual', completionRunner: 'repository', protection: 'unavailable', requiredChecks: [], requireUpToDateBranch: false,
    release: { strategy: 'none', trigger: null, tagPrefix: 'v' },
    capabilities: { admission: 'off', developmentLink: 'off', prMetadata: 'off',
      relationships: 'off', completion: 'manual', milestones: 'off',
      dependabot: 'off', agentRouting: 'off' },
  });
  // Owner decision 2026-10-21: these two stay outside the standard.
  assert.equal(getRepositoryProfile(PY), null);
  assert.equal(getRepositoryProfile(SLACK), null);
  assert.equal(getRepositoryProfile(NOTIF), null);
});

test('loaded registry is immutable and cached for the default path', () => {
  const registry = loadRegistry();
  assert.equal(loadRegistry(), registry);
  assert.throws(() => { registry.repositories[0].owner = 'someone'; }, TypeError);
  assert.throws(() => { registry.repositories[0].capabilities.admission = 'off'; }, TypeError);
  assert.throws(() => { registry.project.statuses.push('X'); }, TypeError);
});

test('unknown repository is null for lookup and fail-closed for require', () => {
  assert.equal(getRepositoryProfile(PY), null);
  assert.equal(getRepositoryProfile(undefined), null);
  rejects(() => requireRepositoryProfile(SLACK), 'UNKNOWN_REPOSITORY');
  rejects(() => integrationBranch(PY), 'UNKNOWN_REPOSITORY');
  assert.equal(getRepositoryProfile('chipin-one/CHIPIN-FRONTEND').repository, FE);
});

test('schema rejects unknown keys at every level and missing keys', () => {
  rejects(() => validateRegistry({ ...document(), extra: 1 }), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry({ ...document(), project: { number: 5, statuses: ['A'], extra: 1 } }), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry(document([record({ surprise: true })])), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry(document([record({ branches: { default: 'main', integration: 'main', x: 'y' } })])), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry(document([record({ capabilities: { teleport: 'required' } })])), 'REGISTRY_SCHEMA');
  const { owner, ...withoutOwner } = record();
  rejects(() => validateRegistry(document([withoutOwner])), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry(document([])), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry({ schemaVersion: 1, standardVersion: 'v1', repositories: [] }), 'REGISTRY_SCHEMA');
});

test('requireUpToDateBranch is an optional boolean, false by default, and true needs an enforced check (.github#400)', () => {
  const read = overrides => validateRegistry(document([record(overrides)])).repositories[0].requireUpToDateBranch;
  const enforced = { protection: 'ruleset', requiredChecks: ['ci'] };
  assert.equal(read({}), false);
  assert.equal(read(enforced), false);
  assert.equal(read({ ...enforced, requireUpToDateBranch: false }), false);
  assert.equal(read({ ...enforced, requireUpToDateBranch: true }), true);
  for (const value of ['true', 'strict', null, 1]) rejects(() => read({ ...enforced, requireUpToDateBranch: value }), 'REGISTRY_VALUE');
  rejects(() => read({ ...enforced, requiredChecks: [], requireUpToDateBranch: true }), 'REGISTRY_VALUE');
  rejects(() => read({ ...enforced, protection: 'unavailable', requireUpToDateBranch: true }), 'REGISTRY_VALUE');
});

test('schema rejects invalid values', () => {
  rejects(() => validateRegistry({ ...document(), schemaVersion: 2 }), 'REGISTRY_VALUE');
  rejects(() => validateRegistry({ ...document(), standardVersion: '1.0' }), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ capabilities: { admission: 'sometimes' } })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ capabilities: { prMetadata: 'advisory' } })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ kind: 'service' })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ protection: 'maybe' })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ repository: 'other-org/repo' })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ owner: 'not a login' })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ owner: null })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ requiredChecks: ['a', 'a'] })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ branches: { default: '', integration: 'main' } })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry({ ...document(), project: { number: 0, statuses: ['A'] } }), 'REGISTRY_VALUE');
  rejects(() => validateRegistry({ ...document(), project: { number: 5, statuses: ['A', 'A'] } }), 'REGISTRY_VALUE');
  // `automatic` needs a strategy the completion engine implements (automation/completion.mjs)
  rejects(() => validateRegistry(document([record({ completion: 'manual', capabilities: { completion: 'automatic' } })])),
    'REGISTRY_VALUE');
  for (const completion of ['production-merge', 'integration-merge']) {
    const ok = validateRegistry(document([record({ completion, capabilities: { completion: 'automatic' } })]));
    assert.equal(ok.repositories[0].capabilities.completion, 'automatic');
  }
  assert.equal(validateRegistry(document([record({ ...RECEIPT, capabilities: { completion: 'manual' } })]))
    .repositories[0].completion, 'deployment-receipt');
});

// a deployment-receipt record (.github#212): production Deployments of one environment, written by one creator
const RECEIPT = {
  completion: 'deployment-receipt', deploymentProfile: 'production',
  productionEvidence: { environment: 'Production', creator: 'vercel[bot]' },
};

test('deployment-receipt is automatic and declares its production evidence', () => {
  const [profile] = validateRegistry(document([record({ ...RECEIPT, capabilities: { completion: 'automatic' } })])).repositories;
  assert.equal(profile.completion, 'deployment-receipt');
  assert.equal(profile.capabilities.completion, 'automatic');
  assert.deepEqual(profile.productionEvidence, { environment: 'Production', creator: 'vercel[bot]' });
  assert.throws(() => { profile.productionEvidence.creator = 'someone'; }, TypeError);
  // other strategies keep their exact profile shape (no productionEvidence key)
  const [other] = validateRegistry(document([record()])).repositories;
  assert.equal(Object.hasOwn(other, 'productionEvidence'), false);
  // a plain login is a valid creator as well
  assert.equal(validateRegistry(document([record({ ...RECEIPT, productionEvidence: { environment: 'prod', creator: 'syllik' } })]))
    .repositories[0].productionEvidence.creator, 'syllik');
  // the YAML subset reads the creator quoted in a flow mapping
  const parsed = parseYamlSubset('productionEvidence: { environment: Production, creator: "vercel[bot]" }');
  assert.deepEqual(parsed, { productionEvidence: { environment: 'Production', creator: 'vercel[bot]' } });
});

// a backend-style record (chipin-backend#184): the receipt is written by our own workflow and proven against its run
const RUN_EVIDENCE = {
  environment: 'production-receipt', creator: 'github-actions[bot]', task: 'deploy:image-receipt',
  verifier: 'workflow-run', workflow: '.github/workflows/deploy-production.yml', branch: 'main', job: 'record-receipt',
};

test('deployment-receipt with verifier workflow-run declares task, workflow, branch and job (chipin-backend#184)', () => {
  const [profile] = validateRegistry(document([record({ ...RECEIPT, productionEvidence: RUN_EVIDENCE })])).repositories;
  assert.deepEqual(profile.productionEvidence, RUN_EVIDENCE);
  assert.throws(() => { profile.productionEvidence.workflow = '.github/workflows/x.yml'; }, TypeError);
  // the frontend shape stays exactly { environment, creator }
  assert.deepEqual(Object.keys(validateRegistry(document([record(RECEIPT)])).repositories[0].productionEvidence), ['environment', 'creator']);
  // the YAML subset reads the backend line as written in workflow-registry.yaml
  const line = 'productionEvidence: { environment: production-receipt, creator: "github-actions[bot]", task: "deploy:image-receipt",'
    + ' verifier: workflow-run, workflow: .github/workflows/deploy-production.yml, branch: main, job: record-receipt }';
  assert.deepEqual(parseYamlSubset(line), { productionEvidence: RUN_EVIDENCE });
  for (const key of ['task', 'verifier', 'workflow', 'branch', 'job']) {
    const { [key]: _dropped, ...partial } = RUN_EVIDENCE;
    rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: partial })])), 'REGISTRY_VALUE');
  }
  for (const [key, value] of [
    ['verifier', 'signature'], ['verifier', ''],
    ['workflow', 'deploy-production.yml'], ['workflow', '.github/workflows/../x.yml'], ['workflow', '.github/workflows/x.txt'],
    ['branch', 'develop'], // not the integration branch of the record
    ['branch', ''], ['job', ' record-receipt'], ['job', 'record-receipt '], ['job', 'record\treceipt'], ['job', 'record\u0007receipt'], ['job', 'record\u200breceipt'], ['job', '\u200brecord-receipt'], ['job', 'record-receipt\u00a0'], ['job', ''], ['job', 7], ['task', 'deploy image'], ['task', ''], ['task', 7],
  ]) {
    rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { ...RUN_EVIDENCE, [key]: value } })])), 'REGISTRY_VALUE');
  }
  rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { ...RUN_EVIDENCE, extra: 1 } })])), 'REGISTRY_SCHEMA');
  // `job` is the display name the jobs API reports, so a `name:` with spaces is valid
  assert.equal(validateRegistry(document([record({ ...RECEIPT, productionEvidence: { ...RUN_EVIDENCE, job: 'deploy / deploy' } })]))
    .repositories[0].productionEvidence.job, 'deploy / deploy');
});

test('#287 productionEvidence.environment: a list of exact names is valid; empty, duplicate, non-string or padded is not', () => {
  const names = ['Production', 'Production \u2013 chipin-frontend'];
  const [profile] = validateRegistry(document([record({ ...RECEIPT, productionEvidence: { environment: names, creator: 'vercel[bot]' } })])).repositories;
  assert.deepEqual(profile.productionEvidence, { environment: names, creator: 'vercel[bot]' });
  assert.throws(() => { profile.productionEvidence.environment.push('Preview'); }, TypeError, 'the list is frozen');
  // a one-name list is a list; a single string keeps its exact shape for every other record
  assert.deepEqual(validateRegistry(document([record({ ...RECEIPT, productionEvidence: { environment: ['Production'], creator: 'vercel[bot]' } })]))
    .repositories[0].productionEvidence.environment, ['Production']);
  assert.equal(validateRegistry(document([record(RECEIPT)])).repositories[0].productionEvidence.environment, 'Production');
  // the YAML subset reads the live line: a flow sequence inside the flow mapping, the EN DASH name quoted
  assert.deepEqual(parseYamlSubset('productionEvidence: { environment: [Production, "Production \u2013 chipin-frontend"], creator: "vercel[bot]" }'),
    { productionEvidence: { environment: names, creator: 'vercel[bot]' } });
  for (const environment of [
    [], ['Production', 'Production'], ['Production', 7], ['Production', null], ['Production', ['Preview']], ['Production', ''],
    ['Production', ' Production \u2013 chipin-frontend'], ['Production \u2013 chipin-frontend '], ['Production', '\tProduction'], {}, null,
  ]) {
    rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { environment, creator: 'vercel[bot]' } })])), 'REGISTRY_VALUE');
  }
  // the workflow-run verifier counts the latest receipt of one environment: it keeps a single name, never a list
  rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { ...RUN_EVIDENCE, environment: ['production-receipt'] } })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { ...RUN_EVIDENCE, environment: ['production-receipt', 'Production'] } })])), 'REGISTRY_VALUE');
});

test('completionRunner: repository by default, org-sweep only for an automatic code or docs record (.github#217)', () => {
  const automatic = { ...RECEIPT, capabilities: { completion: 'automatic' } };
  assert.equal(validateRegistry(document([record(automatic)])).repositories[0].completionRunner, 'repository');
  assert.equal(validateRegistry(document([record({ ...automatic, completionRunner: 'repository' })])).repositories[0].completionRunner, 'repository');
  assert.equal(validateRegistry(document([record({ ...automatic, completionRunner: 'org-sweep' })])).repositories[0].completionRunner, 'org-sweep');
  assert.equal(validateRegistry(document([record({ kind: 'docs', owner: null, completion: 'integration-merge', completionRunner: 'org-sweep' })]))
    .repositories[0].completionRunner, 'org-sweep', 'docs default to automatic');
  rejects(() => validateRegistry(document([record({ ...automatic, completionRunner: 'sweep' })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ ...RECEIPT, completionRunner: 'org-sweep', capabilities: { completion: 'manual' } })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ kind: 'meta', completion: 'integration-merge', completionRunner: 'org-sweep' })])), 'REGISTRY_VALUE');
});

test('deployment-receipt without valid production evidence is rejected; other strategies must not declare it', () => {
  const { productionEvidence, ...withoutEvidence } = RECEIPT;
  rejects(() => validateRegistry(document([record({ ...withoutEvidence, capabilities: { completion: 'automatic' } })])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record(withoutEvidence)])), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: null })])), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { environment: 'Production' } })])), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { ...productionEvidence, region: 'eu' } })])), 'REGISTRY_SCHEMA');
  // the workflow-run keys exist only together with the verifier (chipin-backend#184)
  rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { ...productionEvidence, branch: 'main' } })])), 'REGISTRY_VALUE');
  for (const bad of [
    { environment: '', creator: 'vercel[bot]' },
    { environment: ' Production', creator: 'vercel[bot]' },
    { environment: 7, creator: 'vercel[bot]' },
    { environment: 'Production', creator: '' },
    { environment: 'Production', creator: null },
    { environment: 'Production', creator: 'vercel [bot]' },
    { environment: 'Production', creator: 'vercel[app]' },
  ]) {
    rejects(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: bad })])), 'REGISTRY_VALUE');
  }
  rejects(() => validateRegistry(document([record({ ...RECEIPT, deploymentProfile: 'staging' })])), 'REGISTRY_VALUE');
  for (const completion of ['production-merge', 'integration-merge', 'manual']) {
    rejects(() => validateRegistry(document([record({ completion, productionEvidence })])), 'REGISTRY_VALUE');
  }
});

test('owner may be null only for docs repositories', () => {
  const docs = validateRegistry(document([record({ kind: 'docs', owner: null })]));
  assert.equal(docs.repositories[0].owner, null);
});

test('duplicate repository is rejected case-insensitively', () => {
  rejects(() => validateRegistry(document([record(), record({ repository: 'ChipIn-one/EXAMPLE' })])), 'REGISTRY_DUPLICATE');
});

test('capabilities default by kind and the record overrides the default', () => {
  const [code, docs, meta, override] = validateRegistry(document([
    record({ repository: 'ChipIn-one/a' }),
    record({ repository: 'ChipIn-one/b', kind: 'docs' }),
    record({ repository: 'ChipIn-one/c', kind: 'meta' }),
    record({ repository: 'ChipIn-one/d', capabilities: { admission: 'advisory', milestones: 'off' } }),
  ])).repositories;
  assert.deepEqual(code.capabilities, KIND_DEFAULTS.code);
  assert.equal(docs.capabilities.prMetadata, 'off');
  assert.equal(docs.capabilities.milestones, 'off');
  assert.equal(docs.capabilities.admission, 'required');
  assert.equal(meta.capabilities.prMetadata, 'off');
  assert.equal(meta.capabilities.milestones, 'enabled');
  assert.equal(override.capabilities.admission, 'advisory');
  assert.equal(override.capabilities.milestones, 'off');
  assert.equal(override.capabilities.prMetadata, 'required');
});

test('loadRegistry reports an unreadable file as a registry error', () => {
  rejects(() => loadRegistry({ path: '/nonexistent/workflow-registry.yaml' }), 'REGISTRY_UNREADABLE');
});

test('listRepositories filters by kind and capability', () => {
  assert.deepEqual(listRepositories({ kinds: ['code', 'docs'], capability: 'developmentLink' }), [FE, BE, ANDROID, IOS, KB]);
  assert.deepEqual(listRepositories({ kinds: ['code', 'docs', 'meta'], capability: 'developmentLink' }), [FE, BE, ANDROID, IOS, KB, META]);
  assert.deepEqual(listRepositories({ capability: 'milestones', values: ['enabled'] }), [FE, BE]);
  assert.deepEqual(listRepositories({ capability: 'prMetadata' }), [FE, BE, ANDROID, IOS]);
  assert.deepEqual(listRepositories({ capability: 'admission', values: ['advisory'] }), [BE, IOS, KB, META]);
  assert.deepEqual(listRepositories({ kinds: ['meta'] }), [META]);
  rejects(() => listRepositories({ capability: 'nope' }), 'REGISTRY_VALUE');
});

test('admission and intake scope is the registry: every repository with admission on, owner from its record', async () => {
  const taskRepositories = listRepositories({ kinds: ['code', 'docs', 'meta'], capability: 'developmentLink' });
  assert.deepEqual([...SUPPORTED_REPOSITORIES], taskRepositories);
  assert.deepEqual(taskRepositories, [FE, BE, ANDROID, IOS, KB, META], '.github PRs are linked since #179');
  assert.deepEqual(listRepositories({ capability: 'admission' }), [FE, BE, ANDROID, IOS, KB, META]);
  assert.deepEqual(admissionRepositories(), [FE, BE, ANDROID, IOS, KB, META]);
  for (const repository of [FE, BE, ANDROID, IOS, KB, META]) assert.equal(isSupportedIntakeRepository(repository), true);
  // registered with every task capability off: no task repository, refused by admission and by the PR gate
  assert.deepEqual(listRepositories({ kinds: ['code', 'docs', 'meta'], capability: 'developmentLink' }, WITH_OFF), taskRepositories);
  assert.deepEqual(listRepositories({ kinds: ['code', 'docs', 'meta'], capability: 'admission' }, WITH_OFF), [FE, BE, ANDROID, IOS, KB, META]);
  assert.equal(admissionProfile(OFF, WITH_OFF), null, 'admission off');
  assert.equal(admissionProfile(KB, WITH_OFF).repository, KB);
  assert.throws(() => taskIdentitiesForPr(OFF, {}, WITH_OFF), /Unsupported PR admission repository/);
  assert.equal(isSupportedIntakeRepository(NOTIF), false, 'unregistered');
  assert.equal(isSupportedIntakeRepository('ChipIn-one/Chipin-Frontend'), false, 'exact spelling only (GitHub would resolve the mis-cased name)');
  assert.equal(isSupportedIntakeRepository('ChipIn-one/slack-rofls'), false, 'unregistered');

  for (const repository of [FE, BE, ANDROID, IOS, KB, META]) {
    const { owner } = getRepositoryProfile(repository);
    assert.equal(requiredOwner(repository, owner === null ? 'syllik' : null), owner ?? 'syllik');
  }
  assert.equal(requiredOwner(META), 'syllik');
  assert.throws(() => requiredOwner(NOTIF), /Unsupported admission repository/);
  assert.throws(() => requiredOwner('ChipIn-one/slack-rofls'), /Unsupported admission repository/);

  const migration = JSON.parse(await readFile(new URL('./metadata-migration.config.json', import.meta.url), 'utf8'));
  assert.equal(migration.project.number, loadRegistry().project.number);
  assert.deepEqual(migration.project.statusValues, [...loadRegistry().project.statuses]);
});

test('consumers resolve the same behavior from the registry as the old literals', () => {
  assert.deepEqual([...SUPPORTED_REPOSITORIES].sort(), [META, ANDROID, BE, FE, IOS, KB]);
  assert.equal(integrationBranch(FE), 'master');
  assert.equal(integrationBranch(BE), 'develop');
  assert.equal(integrationBranch(KB), 'master');
  for (const repository of [FE, BE, ANDROID, IOS, KB, META]) {
    assert.equal(readTaskIdentityMarker(`Task identity: ${repository}#12`).repository, repository);
  }
  assert.throws(() => readTaskIdentityMarker(`Task identity: ${NOTIF}#12`), /./);
  assert.throws(() => readTaskIdentityMarker('Task identity: ChipIn-one/chipin-frontendX#12'), /./);
});

test('CLI validates the real registry and fails closed on a broken file', async () => {
  const out = []; const err = [];
  const stdout = { write: text => out.push(text) };
  const stderr = { write: text => err.push(text) };
  assert.equal(main(['--validate'], stdout, stderr), 0);
  assert.match(out.join(''), /^REGISTRY OK: 6 repositories, standard v1/);

  const dir = await mkdtemp(join(tmpdir(), 'registry-test-'));
  const broken = join(dir, 'broken.yaml');
  const real = await readFile(REGISTRY_PATH, 'utf8');
  await writeFile(broken, real.replace('owner: olegbal', 'owner: olegbal\n    surprise: 1'));
  assert.equal(main(['--validate', '--file', broken], stdout, stderr), 1);
  assert.match(err.join(''), /REGISTRY INVALID: REGISTRY_SCHEMA: repositories\[1\]: unknown key "surprise"/);

  assert.equal(main([], stdout, stderr), 2);
  assert.equal(main(['--validate', '--file'], stdout, stderr), 2);
  assert.equal(main(['--validate', '--bogus'], stdout, stderr), 2);
});

test('release block: strategy and trigger must agree and fit the repository', () => {
  const ok = (release, extra = {}) => validateRegistry(document([record({ branches: { default: 'main', integration: 'dev', promotion: 'main' }, deploymentProfile: 'production', release, ...extra })])).repositories[0].release;
  assert.deepEqual(ok({ strategy: 'semver-by-impact', trigger: 'promotion-merge' }), { strategy: 'semver-by-impact', trigger: 'promotion-merge', tagPrefix: 'v' });
  assert.deepEqual(ok({ strategy: 'semver-by-impact', trigger: 'integration-merge', tagPrefix: 'rel' }), { strategy: 'semver-by-impact', trigger: 'integration-merge', tagPrefix: 'rel' });
  assert.deepEqual(ok({ strategy: 'deploy-tag', trigger: 'production-deploy' }), { strategy: 'deploy-tag', trigger: 'production-deploy', tagPrefix: 'v' });
  assert.deepEqual(ok({ strategy: 'none' }), { strategy: 'none', trigger: null, tagPrefix: 'v' });
  rejects(() => ok({ strategy: 'none', trigger: 'promotion-merge' }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'deploy-tag', trigger: 'promotion-merge' }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'semver-by-impact', trigger: 'production-deploy' }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'semver-by-impact' }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'calver', trigger: 'promotion-merge' }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'semver-by-impact', trigger: 'promotion-merge', tagPrefix: 'V1' }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'none', surprise: 1 }), 'REGISTRY_SCHEMA');
  rejects(() => validateRegistry(document([record({ release: undefined })])), 'REGISTRY_SCHEMA');
  const { release, ...withoutRelease } = record();
  rejects(() => validateRegistry(document([withoutRelease])), 'REGISTRY_SCHEMA');
  rejects(() => ok({ strategy: 'semver-by-impact', trigger: 'promotion-merge' }, { branches: { default: 'main', integration: 'main' } }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'deploy-tag', trigger: 'production-deploy' }, { deploymentProfile: 'staging' }), 'REGISTRY_VALUE');
});

test('release.productionSource (.github#254): deploy-tag only, environment and creator required, task optional', () => {
  const ok = release => validateRegistry(document([record({ deploymentProfile: 'production', release })])).repositories[0].release;
  const deploy = productionSource => ({ strategy: 'deploy-tag', trigger: 'production-deploy', productionSource });
  assert.deepEqual(ok(deploy({ environment: 'production-receipt', creator: 'github-actions[bot]', task: 'deploy:image-receipt' })).productionSource,
    { environment: 'production-receipt', creator: 'github-actions[bot]', task: 'deploy:image-receipt' });
  assert.deepEqual(ok(deploy({ environment: 'Production', creator: 'vercel[bot]' })).productionSource, { environment: 'Production', creator: 'vercel[bot]' });
  assert.equal(Object.hasOwn(ok({ strategy: 'deploy-tag', trigger: 'production-deploy' }), 'productionSource'), false);
  rejects(() => ok({ strategy: 'semver-by-impact', trigger: 'integration-merge', productionSource: { environment: 'p', creator: 'x' } }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'none', productionSource: { environment: 'p', creator: 'x' } }), 'REGISTRY_VALUE');
  rejects(() => ok(deploy({ environment: 'p' })), 'REGISTRY_SCHEMA');
  rejects(() => ok(deploy({ environment: 'p', creator: 'x', job: 'y' })), 'REGISTRY_SCHEMA');
  rejects(() => ok(deploy({ environment: ' p', creator: 'x' })), 'REGISTRY_VALUE');
  rejects(() => ok(deploy({ environment: 'p', creator: 'not a login' })), 'REGISTRY_VALUE');
  rejects(() => ok(deploy({ environment: 'p', creator: 'x', task: 'has space' })), 'REGISTRY_VALUE');
  rejects(() => ok(deploy({ environment: 'production', creator: 'olegbal' })), 'REGISTRY_VALUE');
  rejects(() => validateRegistry(document([record({ deploymentProfile: 'production', completion: 'deployment-receipt', productionEvidence: { environment: 'Production', creator: 'vercel[bot]' },
    release: deploy({ environment: 'production-receipt', creator: 'github-actions[bot]' }) })])), 'REGISTRY_VALUE');
});

test('release.tagProtection (.github#390): optional, only ruleset, only for a record with releases', () => {
  const ok = release => validateRegistry(document([record({ deploymentProfile: 'production', release })])).repositories[0].release;
  const deploy = { strategy: 'deploy-tag', trigger: 'production-deploy' };
  assert.deepEqual(ok({ ...deploy, tagProtection: 'ruleset' }), { ...deploy, tagPrefix: 'v', tagProtection: 'ruleset' });
  assert.equal(Object.hasOwn(ok(deploy), 'tagProtection'), false);
  for (const value of ['protection', true, null, '']) rejects(() => ok({ ...deploy, tagProtection: value }), 'REGISTRY_VALUE');
  rejects(() => ok({ strategy: 'none', tagProtection: 'ruleset' }), 'REGISTRY_VALUE');
});

test('release decisions of 2026-10-21 are recorded for every registered repository', () => {
  const by = Object.fromEntries(loadRegistry().repositories.map(p => [p.repository, p.release]));
  // FE moved from semver-by-impact / promotion-merge to deploy tags with the master cutover (.github#216)
  // .github#390: its release tags are protected by a tag ruleset
  assert.deepEqual(by[FE], { strategy: 'deploy-tag', trigger: 'production-deploy', tagPrefix: 'v', tagProtection: 'ruleset' });
  // the backend production SHA source moved from release.productionSource to productionEvidence (chipin-backend#184)
  assert.deepEqual(by[BE], { strategy: 'deploy-tag', trigger: 'production-deploy', tagPrefix: 'v' });
  assert.deepEqual(by[META], { strategy: 'semver-by-impact', trigger: 'integration-merge', tagPrefix: 'v' });
  assert.equal(by[KB].strategy, 'none');
  assert.deepEqual(listRepositories({ kinds: ['docs'] }), [KB]);
  assert.equal(getRepositoryProfile(OFF, WITH_OFF).release.strategy, 'none');
  assert.deepEqual(listRepositories({ kinds: ['docs'] }, WITH_OFF), [KB, OFF]);
});

test('frontend record (.github#217): engine on via the org sweep; engine off and the dev/main rollback record still validate', async () => {
  const live = await readFile(REGISTRY_PATH, 'utf8');
  const engineOn = /^      completion: automatic {5}# automatic \| manual; engine on since #217 \(Promote evidence checked in cutover step 7\)$/m;
  const runner = /^    completionRunner: org-sweep {8}# repository \| org-sweep; [^\n]*\n/m;
  assert.match(live, engineOn);
  assert.match(live, runner);
  // reverting #217 (engine off, runner back to the default) gives the valid .github#216 record
  const reverted = live.replace(engineOn, '      completion: manual').replace(runner, '');
  const off = getRepositoryProfile(FE, loadRegistry({ text: reverted }));
  assert.equal(off.capabilities.completion, 'manual');
  assert.equal(off.completionRunner, 'repository');
  // switching the engine off without dropping org-sweep is refused (org-sweep needs automatic)
  assert.throws(() => loadRegistry({ text: live.replace(engineOn, '      completion: manual') }), /completionRunner org-sweep needs capabilities\.completion "automatic"/);
  // rollback window of chipin-frontend#497: reverting #217 and then the frontend record gives a valid registry again
  const rollback = reverted
    .replace(/branches: \{ default: master, integration: master \}[^\n]*\n/, 'branches: { default: main, integration: dev, promotion: main }\n')
    .replace(/completion: deployment-receipt[^\n]*\n(?:    #[^\n]*\n)*    productionEvidence:\n(?:      - [^\n]*\n)+/, 'completion: production-merge\n')
    .replace(/    # tag \+ GitHub Release by the frontend release.yml[^\n]*\n    release: \{[^\n]*\n/,
      '    release: { strategy: semver-by-impact, trigger: promotion-merge, tagPrefix: v }\n')
    .replace(/^      completion: manual$/m, '      completion: automatic');
  const legacy = getRepositoryProfile(FE, loadRegistry({ text: rollback }));
  assert.deepEqual(legacy.branches, { default: 'main', integration: 'dev', promotion: 'main' });
  assert.equal(legacy.completion, 'production-merge');
  assert.equal(legacy.productionEvidence, undefined);
  assert.deepEqual(legacy.release, { strategy: 'semver-by-impact', trigger: 'promotion-merge', tagPrefix: 'v' });
  assert.equal(legacy.capabilities.completion, 'automatic');
  // every other record is untouched by the rollback
  for (const repository of [BE, ANDROID, IOS, KB, META]) {
    assert.deepEqual(getRepositoryProfile(repository, loadRegistry({ text: rollback })), getRepositoryProfile(repository), repository);
  }
});

test('#337 per-environment productionEvidence: a list of entries, each with its own evidence; no creator list', () => {
  // a neutral platform entry next to the Workers entry: the generic list form, not the live record (.github#348)
  const platform = { environment: ['Production', 'Production – app'], creator: 'platform[bot]' };
  const workers = { ...RUN_EVIDENCE, environment: 'Workers Production – chipin-app', task: 'deploy:workers-production',
    workflow: '.github/workflows/release-after-promote.yml', job: 'receipt', payload: 'workers-app' };
  const [profile] = validateRegistry(document([record({ ...RECEIPT, productionEvidence: [platform, workers] })])).repositories;
  assert.deepEqual(profile.productionEvidence, [platform, workers]);
  assert.throws(() => { profile.productionEvidence.push(platform); }, TypeError, 'the list is frozen');
  assert.throws(() => { profile.productionEvidence[1].creator = 'someone'; }, TypeError, 'each entry is frozen');
  // a list of one is valid; the payload rule is optional with the verifier
  const { payload: _payload, ...plain } = workers;
  assert.deepEqual(validateRegistry(document([record({ ...RECEIPT, productionEvidence: [plain] })])).repositories[0].productionEvidence, [plain]);
  // the mapping form keeps its exact shape, with the payload rule too
  assert.deepEqual(validateRegistry(document([record({ ...RECEIPT, productionEvidence: { ...RUN_EVIDENCE, payload: 'workers-app' } })]))
    .repositories[0].productionEvidence, { ...RUN_EVIDENCE, payload: 'workers-app' });
  for (const [label, evidence, code] of [
    ['an empty list', [], 'REGISTRY_VALUE'],
    // a creator list does not exist: each entry has exactly one creator string
    ['a creator list', [{ ...platform, creator: ['platform[bot]', 'github-actions[bot]'] }], 'REGISTRY_VALUE'],
    // github-actions[bot] only through the workflow-run verifier: any branch workflow posts as that login
    ['github-actions[bot] without the verifier', [platform, { environment: 'Workers Production – chipin-app', creator: 'github-actions[bot]' }], 'REGISTRY_VALUE'],
    ['a name in two entries', [platform, { ...workers, environment: 'Production' }], 'REGISTRY_VALUE'],
    ['a verifier entry with a list of names', [platform, { ...workers, environment: ['Workers Production – chipin-app'] }], 'REGISTRY_VALUE'],
    ['a verifier entry without its job', [platform, (({ job: _job, ...rest }) => rest)(workers)], 'REGISTRY_VALUE'],
    ['a payload rule without the verifier', [{ ...platform, payload: 'workers-app' }], 'REGISTRY_VALUE'],
    ['an unknown payload rule', [platform, { ...workers, payload: 'workers-site' }], 'REGISTRY_VALUE'],
    ['a branch that is not the integration branch', [platform, { ...workers, branch: 'dev' }], 'REGISTRY_VALUE'],
    ['an unknown key', [platform, { ...workers, region: 'eu' }], 'REGISTRY_SCHEMA'],
    ['an entry that is not a mapping', [platform, 'Workers Production'], 'REGISTRY_SCHEMA'],
  ]) {
    assert.throws(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: evidence })])), (error) => error.code === code, label);
  }
  // the same guard in the mapping form: github-actions[bot] without the verifier is refused, with it accepted
  assert.throws(() => validateRegistry(document([record({ ...RECEIPT, productionEvidence: { environment: 'prod', creator: 'github-actions[bot]' } })])),
    (error) => error.code === 'REGISTRY_VALUE' && /github-actions\[bot\] needs verifier workflow-run/u.test(error.message), 'mapping without the verifier');
  assert.deepEqual(validateRegistry(document([record({ ...RECEIPT, productionEvidence: RUN_EVIDENCE })])).repositories[0].productionEvidence, RUN_EVIDENCE);
  // only deployment-receipt reads production evidence, in either form
  rejects(() => validateRegistry(document([record({ completion: 'integration-merge', productionEvidence: [platform] })])), 'REGISTRY_VALUE');
  // the YAML subset reads a block sequence of one-line flow mappings
  assert.deepEqual(parseYamlSubset('productionEvidence:\n  - { environment: [Production, "Production – app"], creator: "platform[bot]" }\n'
    + '  - { environment: "Workers Production – chipin-app", creator: "github-actions[bot]", task: "deploy:workers-production", verifier: workflow-run,'
    + ' workflow: .github/workflows/release-after-promote.yml, branch: main, job: receipt, payload: workers-app }\n'),
  { productionEvidence: [platform, workers] });
});
