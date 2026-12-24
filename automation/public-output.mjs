// What a run may print or upload. Logs, summaries and artifacts of a run are as visible as the repository it runs in, so
// receipts hold counts for private repositories unless the run itself is in a private repository (or local).
// Visibility comes from workflow-registry.yaml and fails closed: an unknown repository or value counts as private.
import process from 'node:process';
import { getRepositoryProfile, loadRegistry } from './registry.mjs';

export const WITHHELD = 'details withheld (public run)';

const visibility = (repository, registry) => getRepositoryProfile(repository, registry)?.visibility;

export const isPublicRepository = (repository, registry = loadRegistry()) => visibility(repository, registry) === 'public';

/** True when outsiders may read the output of this run: a GitHub Actions run whose repository is not known to be private. */
export function isPublicRun(env = process.env, registry = loadRegistry()) {
  return env.GITHUB_ACTIONS === 'true' && visibility(env.GITHUB_REPOSITORY, registry) !== 'private';
}

// Error classes whose messages this code writes. Any other error may carry an API answer, so a public run never prints its text.
const OWN_ERRORS = new Set(['OwnError', 'CompletionBlocked', 'InProgressBlocked', 'PreflightError', 'RegistryError', 'RelationshipError', 'UntrustedProductionEvidence']);
export class OwnError extends Error {
  constructor(message, options) { super(message, options); this.name = 'OwnError'; }
}

// every string inside a value, one per line, with encoded separators decoded
const strings = value => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []);
const plain = value => strings(value).join('\n').replaceAll('\\/', '/').replace(/%(?:25)*2f/gi, '/').replace(/%(?:25)*23/g, '#');

const REFERENCES = [
  /([\w.-]+\/[\w.-]+)#\d/g, // owner/repo#1
  /github\.com\/(?:repos\/)?([\w.-]+\/[\w.-]+)/gi,
  /\b(chipin-one\/[\w.-]+)/gi,
  /(repositories\/\d+)/gi, // API path by id
];
const SHORT_REFERENCE = /([\p{L}\p{N}_.-]+)#\d/gu; // repo#1

/** True when a value (text, or anything JSON can hold) refers to a repository that is not public. */
export function mentionsPrivate(value, registry = loadRegistry()) {
  const text = plain(value);
  const lower = text.toLowerCase();
  const nameOf = p => p.repository.split('/')[1].toLowerCase();
  if (registry.repositories.some(p => p.visibility !== 'public' && lower.includes(nameOf(p)))) return true;
  const publicNames = new Set(registry.repositories.filter(p => p.visibility === 'public').map(nameOf));
  if ([...lower.matchAll(SHORT_REFERENCE)].some(([, name]) => !publicNames.has(name))) return true;
  return REFERENCES.some(pattern => [...text.matchAll(pattern)].some(([, name]) => !isPublicRepository(name.replace(/(?:\.git)?\.*$/i, ''), registry)
    && !isPublicRepository(name, registry)));
}

// Text that carries the message of another error: a client error (`GET /path -> 403: ...`), or our words for a failed read
// or write followed by the cause (`... unreadable: <cause>`, `... failed: <cause>`, `cannot compare a with b (<cause>)`).
const QUOTES_ERROR = /-> \d{3}\b|(?:unreadable|not be read|no longer readable|failed|cannot verify|cannot compare|could not record)\b[^\n]*?[:(]/i;

/** May a public run print this text (or value) about a public repository? */
export const isPublishable = (value, registry = loadRegistry()) => !mentionsPrivate(value, registry) && !QUOTES_ERROR.test(plain(value));

/** May this run publish `value`, which describes `repository`? */
export function mayPublish(repository, value, { env = process.env, registry = loadRegistry() } = {}) {
  return !isPublicRun(env, registry) || (isPublicRepository(repository, registry) && isPublishable(value, registry));
}

/** What replaces a withheld error text: at most its HTTP status. */
export function withheldError(value) {
  const status = /-> (\d{3})\b/.exec(plain(value))?.[1];
  return status ? `${WITHHELD}, HTTP ${status}` : WITHHELD;
}

// Constants of the runtime, never text of an answer: `TypeError ECONNRESET` for a failed fetch.
const BUILT_IN = new Set(['TypeError', 'SyntaxError', 'RangeError', 'AbortError', 'TimeoutError']);
const CODE = /^[A-Z][A-Z0-9_]*$/;
const kindOf = error => [CODE.test(error?.code ?? '') ? error.code : BUILT_IN.has(error?.name) ? error.name : 'ERROR',
  ...(CODE.test(error?.cause?.code ?? '') ? [error.cause.code] : [])].join(' ');

/** Error text for the log. A public run prints only messages of our own error classes that may be published; else the kind of error and HTTP status. */
export function visibleErrorText(error, repository, { env = process.env, registry, text = error instanceof Error ? error.message : String(error) } = {}) {
  if (env.GITHUB_ACTIONS !== 'true') return text;
  try {
    if (!isPublicRun(env, registry) || (OWN_ERRORS.has(error?.name) && mayPublish(repository, text, { env, registry }))) return text;
  } catch { /* unreadable registry: withhold */ }
  return `${kindOf(error)}: ${withheldError(text)}`;
}
