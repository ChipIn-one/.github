// Shared GitHub transport and active canonical-schema readers.

import { setTimeout as delay } from "node:timers/promises";

const API = "https://api.github.com";
const GRAPHQL = `${API}/graphql`;
const API_VERSION = "2026-03-10";

export function verifyOrgSchema(config, fields, types) {
  const blockers = [];
  for (const [name, expected] of Object.entries(config.issueFields)) {
    const matches = fields.filter((field) => Number(field.id) === expected.id);
    if (matches.length !== 1) {
      blockers.push(`Issue field ${name} id=${expected.id} is missing or ambiguous`);
      continue;
    }
    const field = matches[0];
    if (field.name !== name || field.data_type !== expected.dataType) {
      blockers.push(`Issue field id=${expected.id} has unexpected name/data type`);
      continue;
    }
    const options = new Set((field.options ?? []).map((option) => option.name));
    for (const option of expected.options) {
      if (!options.has(option)) blockers.push(`Issue field ${name} is missing option ${option}`);
    }
  }
  for (const [name, id] of Object.entries(config.issueTypes)) {
    const matches = types.filter((type) => Number(type.id) === id);
    if (matches.length !== 1 || matches[0].name !== name || matches[0].is_enabled === false) {
      blockers.push(`Issue Type ${name} id=${id} is missing, renamed, disabled, or ambiguous`);
    }
  }
  return blockers;
}


export function verifyProjectSnapshot(config, project) {
  const blockers = [];
  if (!project) return [`Project #${config.project.number} is unreadable`];
  for (const [name, expected] of Object.entries(config.issueFields)) {
    const matches = project.fields.filter((field) => field.name === name);
    if (matches.length !== 1) {
      blockers.push(`Project field ${name} is missing or ambiguous (${matches.length} matches)`);
      continue;
    }
    const field = matches[0];
    const linkedId = field.issueField?.fullDatabaseId == null ? null : Number(field.issueField.fullDatabaseId);
    if (!field.isIssueField || linkedId !== expected.id || field.issueField?.name !== name) {
      blockers.push(`Project field ${name} is not linked to org Issue Field id=${expected.id}`);
    }
  }
  const statusMatches = project.fields.filter((field) => field.name === config.project.statusField);
  if (statusMatches.length !== 1) {
    blockers.push(`Project Status is missing or ambiguous (${statusMatches.length} matches)`);
  } else {
    const status = statusMatches[0];
    if (status.isIssueField) blockers.push("Project Status must remain project-local");
    const options = new Set((status.options ?? []).map((option) => option.name));
    for (const value of config.project.statusValues) {
      if (!options.has(value)) blockers.push(`Project Status is missing option ${value}`);
    }
  }
  return blockers;
}


/** Characters of REST answers one client keeps for conditional GETs; least recently used answers go first. */
export const CONDITIONAL_READS_MAX_CHARS = 8 * 1024 * 1024;
/**
 * ETag -> answer text per exact path, for one client instance (.github#385). Not an answer cache: a caller
 * sends every GET with the stored ETag and uses the text only when GitHub answers 304, which does not count
 * against the REST limit. Text, not objects: every parse is a fresh copy, and the size is known.
 */
export class ConditionalReads {
  #entries = new Map();
  #chars = 0;
  #maxChars;
  constructor(maxChars = CONDITIONAL_READS_MAX_CHARS) { this.#maxChars = maxChars; }
  // The caller holds the returned entry for its whole request, so a parallel GET cannot change or evict it.
  get(path) {
    const entry = this.#entries.get(path);
    if (entry) { this.#entries.delete(path); this.#entries.set(path, entry); }
    return entry;
  }
  drop(path) {
    const entry = this.#entries.get(path);
    if (!entry) return;
    this.#entries.delete(path);
    this.#chars -= entry.text.length;
  }
  /** Replace the entry; an answer without a valid ETag, or larger than the whole limit, only drops the old one. */
  store(path, etag, text) {
    this.drop(path);
    if (typeof etag !== "string" || !/^(?:W\/)?"[\x21\x23-\x7e]*"$/.test(etag) || text.length > this.#maxChars) return;
    this.#entries.set(path, { etag, text });
    this.#chars += text.length;
    for (const oldest of this.#entries.keys()) {
      if (this.#chars <= this.#maxChars) break;
      this.drop(oldest);
    }
  }
}

/** One attempt: connection, headers and body together. Ordinary answers take seconds; GitHub itself ends a request after about 10 s. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Attempts of one read. A write is always sent once. */
export const READ_ATTEMPTS = 3;
const READ_RETRY_DELAYS_MS = Object.freeze([1000, 3000]);
/** GitHub's documented wait for a rate limit answer that names no time. */
const RATE_LIMIT_WAIT_MS = 60_000;
/**
 * What one client may lose to failed reads and the waits after them, over its whole life: it never refills, and parallel
 * requests share the time. Room for one read with three timeouts or one 60 s rate limit. Past it a read fails at once
 * instead of sleeping. The budget is per client, so a short job with several clients gives each a smaller one
 * (development-link.mjs).
 */
export const READ_RETRY_BUDGET_MS = 90_000;
/** For the scans of all repositories (conformance, relationships): hundreds of reads by one client in jobs of 15 minutes and more. */
export const LONG_SCAN_RETRY_BUDGET_MS = 5 * 60_000;
/** Marks the error of a read that this client gave up on: a caller with its own retry must not start over for it. */
export const READ_GAVE_UP = /\(read failed after \d+ attempts?\b/;

const CONSTANT = /^[A-Z][A-Z0-9_]*$/;
const NETWORK_CODE = /^(?:ECONN[A-Z]+|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_[A-Z_]+)$/;
const RATE_LIMIT_TEXT = /secondary rate limit|API rate limit (?:already )?exceeded|abuse detection/i;

/** First constant code (`ECONNRESET`) of an error or its causes; fetch puts it one or two levels down. */
function constantOf(error) {
  for (let at = error, depth = 0; at && depth < 5; at = at.cause, depth += 1) {
    if (typeof at.code === "string" && CONSTANT.test(at.code)) return at.code;
  }
  return null;
}

/** A failed attempt. `message(note)` gives the text; `note` says how often a read was tried. */
class Failure {
  constructor(message, { transient = false, retryAfterMs = null, code, cause } = {}) {
    Object.assign(this, { message, transient, retryAfterMs, code, cause });
  }
  /**
   * `transient`: the same request may succeed later. `retryAfterMs`: the wait GitHub asked for. `code`: the constant of
   * a network error; its original is `cause`.
   */
  toError(note = "") {
    const error = new Error(this.message(note), this.cause === undefined ? undefined : { cause: this.cause });
    if (this.cause !== undefined) error.name = this.cause.name;
    if (this.code) error.code = this.code;
    if (this.transient) error.transient = true;
    if (this.retryAfterMs !== null) error.retryAfterMs = this.retryAfterMs;
    return error;
  }
}

/** The request got no complete answer (no connection, reset while the body was read, timeout); null for any other error. */
function networkFailure(label, cause) {
  const aborted = cause?.name === "TimeoutError" || cause?.name === "AbortError";
  const constant = constantOf(cause);
  const fetchError = cause instanceof TypeError && /^(?:fetch failed|terminated)$/.test(cause.message);
  if (!aborted && !fetchError && !NETWORK_CODE.test(constant ?? "")) return null;
  const code = constant ?? (aborted ? "REQUEST_TIMEOUT" : "FETCH_FAILED");
  return new Failure((note) => `${label}: fetch failed (${code})${note && ` ${note}`}`, { transient: true, code, cause });
}

function retryAfterOf(headers, now) {
  const raw = headers?.get?.("retry-after")?.trim();
  if (!raw) return null;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

/** The wait a rate limit answer asks for: Retry-After, else the reset time of a used-up limit, else a minute. */
function rateLimitWait(headers, now) {
  const reset = Number(headers?.get?.("x-ratelimit-reset") ?? 0);
  return retryAfterOf(headers, now)
    ?? (headers?.get?.("x-ratelimit-remaining") === "0" && reset > 0 ? Math.max(0, reset * 1000 - now) + 1000 : RATE_LIMIT_WAIT_MS);
}

function statusFailure(label, { status, headers }, body, now) {
  // a 403 is a rate limit only when GitHub says so; any other 403 is a permission answer
  const rateLimited = status === 429 || (status === 403 && (retryAfterOf(headers, now) !== null
    || headers?.get?.("x-ratelimit-remaining") === "0" || RATE_LIMIT_TEXT.test(body)));
  const unavailable = status === 502 || status === 503 || status === 504;
  return new Failure((note) => `${label} -> ${status}: ${note && `${note} `}${body}`, {
    transient: rateLimited || unavailable,
    retryAfterMs: rateLimited ? rateLimitWait(headers, now) : unavailable ? retryAfterOf(headers, now) : null,
  });
}

/** GraphQL reports its rate limit and its own timeouts as HTTP 200 with `errors`. */
function payloadFailure(errors, headers, now) {
  const text = errors.map((error) => error.message).join("; ");
  const rateLimited = errors.some((error) => error.type === "RATE_LIMITED" || RATE_LIMIT_TEXT.test(error.message));
  const timedOut = errors.every((error) => /^Something went wrong while executing your query/.test(error.message));
  return new Failure((note) => `${note && `${note} `}${text}`, {
    transient: rateLimited || timedOut, retryAfterMs: rateLimited ? rateLimitWait(headers, now) : null,
  });
}

/** Only a document that is clearly one or more queries is a read; anything else counts as a write. */
export const isGraphqlRead = (document) => /^\s*(?:query\b|\{)/.test(document) && !/\b(?:mutation|subscription)\b/i.test(document);

/**
 * The GitHub client of all scripts (.github#396). Every attempt has a timeout. A read (GET, GraphQL query) is tried up to
 * three times after a network error, 502/503/504 or a rate limit, within READ_RETRY_BUDGET_MS. A write is sent once: a
 * lost answer is not a lost write, and after a wait the caller's checks before the write are stale, so only a caller
 * that reads the state again may repeat it. That holds for a rate limit too, although GitHub did not run that write.
 */
export class GitHubClient {
  #reads = new ConditionalReads();
  #options;
  #lostMs = 0;
  #lostUntil = -Infinity;
  constructor(token, fetchImpl = fetch, { attempts = READ_ATTEMPTS, timeoutMs = REQUEST_TIMEOUT_MS, budgetMs = READ_RETRY_BUDGET_MS,
    wait = delay, now = Date.now, timeoutSignal = (ms) => AbortSignal.timeout(ms) } = {}) {
    if (!token) throw new Error("GITHUB_TOKEN is required");
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.#options = { attempts, timeoutMs, budgetMs, wait, now, timeoutSignal };
  }
  /** Time lost so far to failed reads and the waits after them. */
  get lostMs() { return this.#lostMs; }
  // Time from..to that no other failed request of this client already counted.
  #uncounted(from, to) { return Math.max(0, to - Math.max(from, this.#lostUntil)); }
  #lose(from, to) {
    this.#lostMs += this.#uncounted(from, to);
    this.#lostUntil = Math.max(this.#lostUntil, to);
  }
  // `answer` reads the response completely, so a body that breaks off is a failed attempt as well.
  async #send(label, url, init, read, answer) {
    const { attempts, timeoutMs, budgetMs, wait, now, timeoutSignal } = this.#options;
    for (let attempt = 1; ; attempt += 1) {
      const started = now();
      try {
        return await answer(await this.fetchImpl(url, { ...init, signal: timeoutSignal(timeoutMs) }));
      } catch (error) {
        const failure = error instanceof Failure ? error : networkFailure(label, error);
        if (!failure) throw error;
        if (!read || !failure.transient || attempts === 1) throw failure.toError();
        const failed = now();
        this.#lose(started, failed);
        const gaveUp = (why = "") => failure.toError(`(read failed after ${attempt} attempt${attempt === 1 ? "" : "s"}${why})`);
        if (attempt >= attempts) throw gaveUp();
        const pause = Math.max(READ_RETRY_DELAYS_MS[attempt - 1] ?? READ_RETRY_DELAYS_MS.at(-1), failure.retryAfterMs ?? 0);
        if (this.#lostMs + this.#uncounted(failed, failed + pause) > budgetMs) {
          throw gaveUp(`: the next needs a wait of ${Math.ceil(pause / 1000)} s, past the retry budget of ${budgetMs / 1000} s`);
        }
        this.#lose(failed, failed + pause);
        await wait(pause);
      }
    }
  }
  // A GET is always sent; a repeated one is conditional, and 304 returns a fresh copy of the stored answer.
  async request(path, { method = "GET", body, allow404 = false } = {}) {
    const conditional = method === "GET" && !body;
    const known = conditional ? this.#reads.get(path) : undefined;
    const label = `${method} ${path}`;
    const init = {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": API_VERSION,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(known ? { "If-None-Match": known.etag } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    };
    try {
      return await this.#send(label, `${API}${path}`, init, method === "GET", async (response) => {
        if (known && response.status === 304) return JSON.parse(known.text);
        if (allow404 && response.status === 404) {
          if (conditional) this.#reads.drop(path);
          return null;
        }
        if (!response.ok) throw statusFailure(label, response, await response.text(), this.#options.now());
        if (response.status === 204) return null;
        const etag = conditional ? response.headers?.get?.("etag") : null;
        if (!etag) {
          if (conditional) this.#reads.drop(path);
          return response.json();
        }
        const text = await response.text();
        const value = JSON.parse(text);
        this.#reads.store(path, etag, text);
        return value;
      });
    } catch (error) {
      if (conditional) this.#reads.drop(path);
      throw error;
    }
  }
  // GET a plain-text answer (e.g. a job log: 302 to a signed URL, which fetch follows); errors as in request.
  // `maxChars` caps the answer in characters (String length): a Content-Length (bytes, >= characters for UTF-8)
  // above it is refused before the body is read, and the decoded text is checked again. Either way the error has
  // code RESPONSE_TOO_LARGE.
  async requestText(path, { maxChars } = {}) {
    const label = `GET ${path}`;
    const init = {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": API_VERSION,
      },
    };
    return this.#send(label, `${API}${path}`, init, true, async (response) => {
      if (!response.ok) throw statusFailure(label, response, await response.text(), this.#options.now());
      const tooLarge = () => Object.assign(new Error(`${label}: answer exceeds ${maxChars} characters`), { code: "RESPONSE_TOO_LARGE" });
      const length = Number(response.headers?.get?.("content-length") ?? NaN);
      if (Number.isFinite(maxChars) && Number.isFinite(length) && length > maxChars) {
        await response.body?.cancel?.();
        throw tooLarge();
      }
      const text = await response.text();
      if (Number.isFinite(maxChars) && text.length > maxChars) throw tooLarge();
      return text;
    });
  }
  async listAll(path) {
    const separator = path.includes("?") ? "&" : "?";
    const values = [];
    let previousFirst = null;
    for (let page = 1; ; page += 1) {
      const batch = await this.request(`${path}${separator}per_page=100&page=${page}`);
      if (!Array.isArray(batch)) throw new Error(`Expected array from ${path}`);
      // an endpoint that ignores page (e.g. git/matching-refs) repeats the same full page forever
      const first = batch.length ? JSON.stringify(batch[0]) : null;
      if (page > 1 && first !== null && first === previousFirst) throw new Error(`${path} ignores pagination: page ${page} repeats page ${page - 1}`);
      previousFirst = first;
      values.push(...batch);
      if (batch.length < 100) return values;
    }
  }
  async graphql(query, variables) {
    const init = {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": API_VERSION,
      },
      body: JSON.stringify({ query, variables }),
    };
    return this.#send("GraphQL", GRAPHQL, init, isGraphqlRead(query), async (response) => {
      if (!response.ok) throw statusFailure("GraphQL", response, await response.text(), this.#options.now());
      const payload = await response.json();
      if (payload.errors?.length) throw payloadFailure(payload.errors, response.headers, this.#options.now());
      return payload.data;
    });
  }
}

const LIST_GROWTH_REREADS = 2;

/**
 * Runs `read`, a whole paginated read, again when the list grew under it: the error code ends in `_GREW` (more entries
 * than the totalCount of the first page). Every other incomplete read still fails.
 */
export async function rereadGrownList(read) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (!/_GREW$/.test(error?.code ?? "") || attempt >= LIST_GROWTH_REREADS) throw error;
    }
  }
}

const PROJECT_FIELDS_SELECTION = `fields(first: 100, after: $fieldsAfter) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on ProjectV2Field {
            id name dataType isIssueField
            issueField { __typename ... on IssueFieldSingleSelect { fullDatabaseId name } }
          }
          ... on ProjectV2SingleSelectField {
            id name dataType isIssueField options { id name }
            issueField { __typename ... on IssueFieldSingleSelect { fullDatabaseId name } }
          }
        }
      }`;

const PROJECT_QUERY = `
query MetadataProject($org: String!, $number: Int!, $itemsAfter: String, $fieldsAfter: String) {
  organization(login: $org) {
    projectV2(number: $number) {
      id
      ${PROJECT_FIELDS_SELECTION}
      items(first: 100, after: $itemsAfter) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          content { __typename ... on Issue { number repository { nameWithOwner } } }
          fieldValueByName(name: "Status") {
            __typename
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
        }
      }
    }
  }
}`;

const PROJECT_SCHEMA_QUERY = `
query MetadataProjectSchema($org: String!, $number: Int!, $fieldsAfter: String) {
  organization(login: $org) {
    projectV2(number: $number) {
      id
      number
      closed
      ${PROJECT_FIELDS_SELECTION}
    }
  }
}`;

const ISSUE_PROJECT_ITEMS_QUERY = `
query MetadataIssueProjectItems($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      number
      projectItems(first: 50, includeArchived: true) {
        totalCount
        nodes {
          id
          isArchived
          project { id number owner { __typename ... on Organization { login } } }
          fieldValueByName(name: "Status") {
            __typename
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
        }
      }
    }
  }
}`;

/**
 * Issue-side read of the Project memberships of one Issue. The organization Project items listing
 * (readProjectSnapshot) can lag behind a fresh addProjectV2ItemById for minutes and was observed
 * (.github#326) to omit every item added in the previous 19+ hours while still reporting a complete
 * totalCount; the Issue's own projectItems connection is an independent view used to avoid a
 * duplicate add and as the admission authority for membership and Status.
 * Archived items are included (includeArchived: true) and marked `archived` (null when GitHub does
 * not report a boolean); admission, intake and the In Progress writer count only `archived === false`.
 * `projectId` is the item's Project node id (null when unreadable), so a writer can check it against
 * the Project it mutates.
 * Only items of `organization`'s Project `projectNumber` count (.github#218): a user-owned or another
 * organization's Project with the same number is ignored. A same-numbered item whose owner is unreadable fails closed.
 */
export async function readIssueProjectItems(client, repository, number, projectNumber, organization) {
  if (typeof organization !== "string" || !organization) throw new Error("Project owner organization is required to read Issue Project items");
  const [owner, repo] = repository.split("/");
  const data = await client.graphql(ISSUE_PROJECT_ITEMS_QUERY, { owner, repo, number });
  const issue = data?.repository?.issue;
  const connection = issue?.projectItems;
  if (issue?.number !== number || !Number.isInteger(connection?.totalCount) || !Array.isArray(connection.nodes)) {
    throw new Error(`Issue ${repository}#${number} Project items are unreadable`);
  }
  if (connection.nodes.length !== connection.totalCount) {
    throw new Error(`Issue ${repository}#${number} Project items are incomplete: read ${connection.nodes.length} of ${connection.totalCount}`);
  }
  const sameNumber = connection.nodes.filter((item) => item?.project?.number === projectNumber);
  if (sameNumber.some((item) => !item.project.owner?.__typename)) {
    throw new Error(`Issue ${repository}#${number} Project #${projectNumber} owner is unreadable`);
  }
  return sameNumber
    .filter((item) => item.project.owner.__typename === "Organization" && item.project.owner.login === organization)
    .map((item) => ({
      id: item.id, repository, number, status: item.fieldValueByName?.name ?? null,
      archived: typeof item.isArchived === "boolean" ? item.isArchived : null,
      projectId: typeof item.project.id === "string" && item.project.id ? item.project.id : null,
    }));
}

/**
 * Splits readIssueProjectItems rows into live (`archived === false`) and archived items. Fails closed:
 * a non-array result or any row without a boolean archived state throws.
 */
export function partitionIssueProjectItems(rows) {
  if (!Array.isArray(rows)) throw new Error("Issue-side Project items are unreadable (non-array result)");
  if (rows.some((row) => typeof row?.archived !== "boolean")) throw new Error("Issue-side Project item archived state is unreadable");
  return { live: rows.filter((row) => row.archived === false), archived: rows.filter((row) => row.archived === true) };
}

/**
 * Delays before re-reading a phantom Project items page (see isPhantomProjectItemsPage).
 * The phantom answer is per request, not time-correlated: a back-to-back re-read of the same
 * page usually returns the real one, so short delays suffice.
 */
export const PROJECT_PAGE_RETRY_DELAYS_MS = Object.freeze([100, 250, 500, 1000, 2000, 4000]);

/**
 * Budget of one whole Project read (all pages, phantom retries and growth re-reads). What the client itself loses to
 * failed requests and waits has its own budget and is not counted here, else one rate limit wait would end the read.
 */
export const PROJECT_READ_DEADLINE_MS = 60_000;

/**
 * GitHub's Projects v2 items connection intermittently (observed on Project #5 in issue #221
 * at roughly one request in four, first page and cursor pages alike) answers HTTP 200, without
 * `errors`, with a degenerate empty connection:
 *   { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
 * Re-reading the same page returns the real one. On a cursor page this used to end the read
 * short ("incomplete: read 200 of 280"); on the first page it silently produced an empty
 * snapshot. endCursor is deliberately not part of the match: an empty page reporting
 * totalCount 0 is suspect whatever cursor it carries, and a re-read is harmless.
 */
export function isPhantomProjectItemsPage(connection) {
  return Array.isArray(connection?.nodes)
    && connection.nodes.length === 0
    && connection.totalCount === 0
    && connection.pageInfo?.hasNextPage === false;
}

function projectReadError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * One budget for a whole Project read through `client`: `spent()` is the time since now without the client's own losses.
 * Options: { deadlineMs = PROJECT_READ_DEADLINE_MS, now = Date.now }.
 */
export function projectReadBudget(client, { deadlineMs = PROJECT_READ_DEADLINE_MS, now = Date.now } = {}) {
  const clock = () => now() - (client.lostMs ?? 0);
  const started = clock();
  return { deadlineMs, spent: () => clock() - started };
}

function assertWithinBudget(budget, extraMs = 0) {
  if (budget && budget.spent() + extraMs > budget.deadlineMs) {
    throw projectReadError("PROJECT_READ_DEADLINE", `Project read exceeded its ${budget.deadlineMs} ms budget`);
  }
}

/**
 * Reads one Project items page and re-reads the same page while the answer is phantom.
 * Retries are bounded by retryDelaysMs and by the read's budget. A page still phantom after
 * every retry throws PROJECT_ITEMS_PHANTOM: never a short read, never an empty Project. Only a
 * caller that passes allowEmptyProject: true accepts a persistent empty first page (no
 * production caller does; Project #5 is never empty).
 * `after` is the page's cursor (null for the first page); `skip` disables the check when the
 * caller ignores the items connection on this request.
 */
export async function readProjectItemsPage(client, query, variables, {
  select, after = null, skip = false, allowEmptyProject = false, budget = null,
  retryDelaysMs = PROJECT_PAGE_RETRY_DELAYS_MS, wait = delay,
} = {}) {
  for (let attempt = 0; ; attempt += 1) {
    assertWithinBudget(budget);
    const data = await client.graphql(query, variables);
    if (skip || !isPhantomProjectItemsPage(select(data))) return data;
    if (attempt >= retryDelaysMs.length) {
      if (after == null && allowEmptyProject) return data;
      throw projectReadError("PROJECT_ITEMS_PHANTOM", after == null
        ? `Project items first page stayed empty (totalCount 0) after ${retryDelaysMs.length} retries; refusing to treat the Project as empty`
        : `Project items page stayed empty after ${retryDelaysMs.length} retries (totalCount 0 after cursor ${after})`);
    }
    assertWithinBudget(budget, retryDelaysMs[attempt]);
    await wait(retryDelaysMs[attempt]);
  }
}

export async function readProjectSnapshot(client, config, options = {}) {
  const budget = projectReadBudget(client, options);
  return rereadGrownList(() => readProjectSnapshotOnce(client, config, { ...options, budget }));
}

async function readProjectSnapshotOnce(client, config, options) {
  const items = [];
  const fields = [];
  let itemsAfter = null;
  let fieldsAfter = null;
  let itemsDone = false;
  let fieldsDone = false;
  let totalCount = null;
  let fieldTotalCount = null;
  let projectId = null;

  do {
    const data = await readProjectItemsPage(client, PROJECT_QUERY, {
      org: config.organization,
      number: config.project.number,
      itemsAfter,
      fieldsAfter,
    }, { ...options, after: itemsAfter, skip: itemsDone, select: (page) => page?.organization?.projectV2?.items });
    const project = data.organization?.projectV2;
    if (!project) throw new Error(`Project #${config.project.number} is unavailable`);
    if (projectId !== null && project?.id && projectId !== project.id) {
      throw new Error(`Project #${config.project.number} identity changed during pagination`);
    }
    projectId ??= project?.id ?? null;
    if (!project.fields?.pageInfo || !Array.isArray(project.fields.nodes)) {
      throw new Error("Project fields pagination is unreadable");
    }
    if (!project.items?.pageInfo || !Array.isArray(project.items.nodes)) {
      throw new Error("Project items pagination is unreadable");
    }

    if (!fieldsDone) {
      fieldTotalCount ??= project.fields.totalCount;
      fields.push(...project.fields.nodes.filter(Boolean));
      if (project.fields.pageInfo.hasNextPage && !project.fields.pageInfo.endCursor) {
        throw new Error("Project fields pagination cursor is missing");
      }
      fieldsAfter = project.fields.pageInfo.endCursor;
      fieldsDone = !project.fields.pageInfo.hasNextPage;
    }

    if (!itemsDone) {
      totalCount ??= project.items.totalCount;
      items.push(...project.items.nodes.filter(Boolean));
      if (project.items.pageInfo.hasNextPage && !project.items.pageInfo.endCursor) {
        throw new Error("Project items pagination cursor is missing");
      }
      itemsAfter = project.items.pageInfo.endCursor;
      itemsDone = !project.items.pageInfo.hasNextPage;
    }
  } while (!fieldsDone || !itemsDone);

  if (Number.isInteger(fieldTotalCount) && fields.length !== fieldTotalCount) {
    throw new Error(`Project fields pagination is incomplete: read ${fields.length} of ${fieldTotalCount}`);
  }
  if (Number.isInteger(totalCount) && items.length > totalCount) {
    const error = new Error(`Project items grew during pagination: read ${items.length} of ${totalCount}`);
    error.code = "PROJECT_ITEMS_GREW";
    throw error;
  }
  if (Number.isInteger(totalCount) && items.length !== totalCount) {
    throw new Error(`Project items pagination is incomplete: read ${items.length} of ${totalCount}`);
  }

  return {
    id: projectId,
    totalCount,
    fields,
    items: items.map((item) => ({
      id: item.id,
      repository: item.content?.repository?.nameWithOwner ?? null,
      number: item.content?.number ?? null,
      status: item.fieldValueByName?.name ?? null,
    })),
  };
}

/**
 * Schema-only Project read (.github#381): `{ id, fields }`, all that verifyProjectSnapshot and the Status
 * mutation coordinates need. It never requests Project items, so its cost does not depend on their number and
 * an item added meanwhile cannot fail it. Membership and Status come from readIssueProjectItems.
 * Fails closed: a missing or inaccessible Project, an unreadable identity, a Project that is closed or whose
 * closed state is unreadable, and an empty, incomplete or inconsistent field list all throw.
 * Options: { deadlineMs, now } of projectReadBudget.
 */
export async function readProjectSchema(client, config, options = {}) {
  const budget = projectReadBudget(client, options);
  const name = `Project #${config.project.number}`;
  const fields = [];
  let projectId = null;
  let fieldsAfter = null;
  for (;;) {
    assertWithinBudget(budget);
    const data = await client.graphql(PROJECT_SCHEMA_QUERY, { org: config.organization, number: config.project.number, fieldsAfter });
    const project = data?.organization?.projectV2;
    if (!project) throw new Error(`${name} is unavailable`);
    if (!project.id || project.number !== config.project.number) throw new Error(`${name} identity is unreadable`);
    if (projectId !== null && project.id !== projectId) throw new Error(`${name} identity changed during pagination`);
    projectId = project.id;
    if (project.closed !== false) throw new Error(`${name} ${project.closed === true ? "is closed" : "closed state is unreadable"}`);
    const { totalCount, pageInfo, nodes } = project.fields ?? {};
    if (!Number.isInteger(totalCount) || typeof pageInfo?.hasNextPage !== "boolean" || !Array.isArray(nodes)) {
      throw new Error("Project fields pagination is unreadable");
    }
    fields.push(...nodes.filter(Boolean));
    if (!pageInfo.hasNextPage) {
      if (fields.length !== totalCount) throw new Error(`Project fields pagination is incomplete: read ${fields.length} of ${totalCount}`);
      if (!fields.length) throw new Error("Project fields are empty");
      return { id: projectId, fields };
    }
    if (!pageInfo.endCursor || pageInfo.endCursor === fieldsAfter) throw new Error("Project fields pagination cursor is missing or repeated");
    fieldsAfter = pageInfo.endCursor;
  }
}

function compactIssue(issue) {
  if (!issue) return null;
  return { repository: issue.repository_url?.split("/repos/")[1] ?? null, number: issue.number, state: issue.state };
}

// .github#307: one GraphQL read of every blocker's Project items (bounded: 50 blockers x 20 items),
// issued only when the Issue has an open native blocker; never one request per blocker.
// includeArchived: false, like readProjectSnapshot: an archived item counts as no item.
const BLOCKER_PROJECT_ITEMS_QUERY = `
query MetadataBlockerProjectItems($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      number
      blockedBy(first: 50) {
        totalCount
        nodes {
          number
          repository { nameWithOwner }
          projectItems(first: 20, includeArchived: false) {
            totalCount
            nodes {
              id
              project { number owner { __typename ... on Organization { login } } }
              fieldValueByName(name: "Status") {
                __typename
                ... on ProjectV2ItemFieldSingleSelectValue { name }
              }
            }
          }
        }
      }
    }
  }
}`;

/**
 * Project #`projectNumber` Status of one blocker node from BLOCKER_PROJECT_ITEMS_QUERY, as
 * { projectStatus, projectStatusError }. Exactly one item of `organization`'s Project with a
 * single-select Status yields projectStatus; anything else (no item, several items, empty Status,
 * truncated or unreadable connection, unreadable owner) yields projectStatus null and a short,
 * stable reason, which the dependency gate treats as blocking. Same owner rule as
 * readIssueProjectItems (.github#218): another owner's same-numbered Project never counts.
 */
export function blockerProjectStatus(node, projectNumber, organization) {
  const unreadable = (reason) => ({ projectStatus: null, projectStatusError: `unreadable: ${reason}` });
  const connection = node?.projectItems;
  if (!Number.isInteger(connection?.totalCount) || !Array.isArray(connection.nodes)) return unreadable("projectItems missing");
  if (connection.nodes.length !== connection.totalCount) return unreadable(`projectItems incomplete: read ${connection.nodes.length} of ${connection.totalCount}`);
  const sameNumber = connection.nodes.filter((item) => item?.project?.number === projectNumber);
  if (sameNumber.some((item) => !item.project.owner?.__typename)) return unreadable(`Project #${projectNumber} owner is unreadable`);
  const ours = sameNumber.filter((item) => item.project.owner.__typename === "Organization" && item.project.owner.login === organization);
  if (ours.length === 0) return { projectStatus: null, projectStatusError: `no Project #${projectNumber} item` };
  if (ours.length > 1) return { projectStatus: null, projectStatusError: `${ours.length} Project #${projectNumber} items` };
  const value = ours[0].fieldValueByName;
  if (value == null) return { projectStatus: null, projectStatusError: `Project #${projectNumber} Status is empty` };
  if (value.__typename !== "ProjectV2ItemFieldSingleSelectValue" || typeof value.name !== "string" || !value.name) return unreadable("Status value is not a single-select option");
  return { projectStatus: value.name, projectStatusError: null };
}

// Transient failures (5xx, 408/429, rate limits, network) are rethrown so admission reports
// "Native Issue unreadable" and the bounded retry of the preflight applies; they never become a
// dependency blocker. Returns a short stable reason for every other failure.
function blockerReadFailure(error) {
  const message = String(error?.message ?? "");
  const code = error?.code ?? error?.cause?.code;
  const status = Number(/-> (\d{3})(?::|$|\s)/.exec(message)?.[1] ?? NaN);
  const transient = error?.transient === true || code === "TRANSPORT_ERROR" || status === 408 || status === 429 || (status >= 500 && status <= 599) ||
    error?.name === "AbortError" || error?.name === "TimeoutError" || message === "fetch failed" ||
    ["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(code) || String(code ?? "").startsWith("UND_ERR_") ||
    /secondary rate limit|\bRATE_LIMITED\b|Something went wrong while executing your query/i.test(message);
  if (transient) throw error;
  if (code === "PERMISSION_DENIED" || status === 401 || status === 403 ||
      /not accessible|forbidden|INSUFFICIENT_SCOPES|read:project/i.test(message)) return "Projects read denied";
  return "blocker Project read failed";
}

async function readBlockerProjectStatuses(client, repository, number, blockers, projectNumber, organization) {
  // Closed blockers pass on native state alone; their Status stays out of the snapshot (and the
  // admission revision) so the release sweep moving them to Done does not churn dependents.
  const closed = (blocker) => blocker?.state === "closed";
  const settle = (status) => blockers.map((blocker) => (closed(blocker)
    ? { ...blocker, projectStatus: null, projectStatusError: null }
    : { ...blocker, ...status(blocker) }));
  if (blockers.every(closed)) return settle(() => ({}));
  const failOpen = (reason) => settle(() => ({ projectStatus: null, projectStatusError: `unreadable: ${reason}` }));
  const [owner, repo] = repository.split("/");
  let data;
  try {
    data = await client.graphql(BLOCKER_PROJECT_ITEMS_QUERY, { owner, repo, number });
  } catch (error) {
    return failOpen(blockerReadFailure(error));
  }
  if (data?.repository?.issue?.number !== number) return failOpen("Issue identity mismatch in blocker Project read");
  const connection = data.repository.issue.blockedBy;
  if (!Number.isInteger(connection?.totalCount) || !Array.isArray(connection.nodes)) return failOpen("blockedBy missing in blocker Project read");
  if (connection.totalCount !== blockers.length || connection.nodes.length !== connection.totalCount) {
    return failOpen(`blockedBy count mismatch: GraphQL ${connection.nodes.length} of ${connection.totalCount}, REST ${blockers.length}`);
  }
  const named = (value) => typeof value === "string" && value.length > 0;
  const byRef = new Map(connection.nodes
    .filter((node) => named(node?.repository?.nameWithOwner) && Number.isInteger(node.number))
    .map((node) => [`${node.repository.nameWithOwner}#${node.number}`, node]));
  return settle((blocker) => {
    const node = named(blocker?.repository) && Number.isInteger(blocker.number) ? byRef.get(`${blocker.repository}#${blocker.number}`) : null;
    if (!node) return { projectStatus: null, projectStatusError: "unreadable: blocker missing from GraphQL blockedBy read" };
    return blockerProjectStatus(node, projectNumber, organization);
  });
}

export async function readIssueSnapshot(client, repository, number, { projectNumber = 5, organization = "ChipIn-one" } = {}) {
  const [owner, repo] = repository.split("/");
  const root = `/repos/${owner}/${repo}/issues/${number}`;
  const [issue, issueFieldValues, blockedBy, blocking, parent, subIssues] = await Promise.all([
    client.request(root),
    client.listAll(`${root}/issue-field-values`),
    client.listAll(`${root}/dependencies/blocked_by`),
    client.listAll(`${root}/dependencies/blocking`),
    client.request(`${root}/parent`, { allow404: true }),
    client.listAll(`${root}/sub_issues`),
  ]);
  return {
    issue,
    issueFieldValues,
    // Each open blocker carries its Project Status (.github#307) so the dependency gate can pass
    // it in Awaiting release/Done; a failed read marks open blockers unreadable, and only a
    // transient failure throws ("Native Issue unreadable").
    blockedBy: blockedBy.length
      ? await readBlockerProjectStatuses(client, repository, number, blockedBy.map(compactIssue), projectNumber, organization)
      : [],
    blocking: blocking.map(compactIssue),
    parent: compactIssue(parent),
    subIssues: subIssues.map(compactIssue),
    relationsReadable: true,
  };
}
