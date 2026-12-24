// The shared client under failures (.github#396): injected fetch, clock and wait, so nothing here sleeps.
import assert from "node:assert/strict";
import test from "node:test";
import { readOpenFrontendIssues } from "./frontend-production-completion.mjs";
import { readInProgressOptIn } from "./development-link.mjs";
import { GitHubClient, READ_GAVE_UP, READ_RETRY_BUDGET_MS, REQUEST_TIMEOUT_MS, isGraphqlRead, readProjectSnapshot } from "./github-metadata.mjs";
import { main as conformance } from "./conformance.mjs";
import { main as relationships } from "./relationships.mjs";
import { OwnError, WITHHELD, visibleErrorText } from "./public-output.mjs";

const NOW = Date.parse("2026-12-24T05:00:00Z");
const QUERY = "query Q($a: String) { viewer { login } }";
const MUTATION = "mutation M($a: ID!) { addX(input: { id: $a }) { id } }";
const coded = (code, message = "inner") => Object.assign(new Error(message), { code });
const reset = () => new TypeError("fetch failed", { cause: coded("ECONNRESET") });
const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const answer = (status, body = "{}", headers = {}) => () => new Response(status === 304 ? null : body, { status, headers });
const ok = (value = { v: 1 }, headers) => answer(200, JSON.stringify(value), headers);
const brokenBody = (status = 200, headers = {}) => () => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode('{"v":')); controller.error(new TypeError("terminated", { cause: coded("UND_ERR_SOCKET") })); },
}), { status, headers });

/** `steps`: one per request; a function gives a Response or throws, an Error is thrown, { after, step } takes time first. */
function setup(steps, options = {}) {
  const calls = [];
  const waits = [];
  const signals = [];
  let clock = NOW;
  const client = new GitHubClient("t", async (url, init) => {
    calls.push({ url: url.replace("https://api.github.com", ""), ...init });
    let step = steps.length > 1 ? steps.shift() : steps[0];
    if (step.after !== undefined) { clock += step.after; step = step.step; }
    if (step instanceof Error) throw step;
    return step();
  }, {
    now: () => clock, wait: async (ms) => { waits.push(ms); clock += ms; },
    timeoutSignal: (ms) => { const { signal } = new AbortController(); signals.push([ms, signal]); return signal; }, ...options,
  });
  return { client, calls, waits, signals };
}
const caught = async (promise) => { try { await promise; } catch (error) { return error; } throw new Error("expected a failure"); };

const READS = {
  "GET": [(client) => client.request("/x"), { v: 1 }],
  "GET text": [(client) => client.requestText("/x"), '{"v":1}'],
  "GraphQL query": [(client) => client.graphql(QUERY, {}), { v: 1 }],
};
const okFor = (name) => ok(name === "GraphQL query" ? { data: { v: 1 } } : { v: 1 });

test("a read is repeated after every kind of temporary failure and then succeeds", async () => {
  const failures = {
    "connection reset": reset(), "connect timeout": new TypeError("fetch failed", { cause: coded("UND_ERR_CONNECT_TIMEOUT") }),
    "no cause": new TypeError("fetch failed"), "bare terminated": new TypeError("terminated"), "timeout": timeout(), "abort": new DOMException("aborted", "AbortError"),
    "body breaks off": brokenBody(), "error body breaks off": brokenBody(500),
    502: answer(502, "<html>"), 503: answer(503), 504: answer(504), 429: answer(429, "slow", { "retry-after": "2" }),
    "403 secondary": answer(403, '{"message":"You have exceeded a secondary rate limit"}'),
    "403 with Retry-After": answer(403, "{}", { "retry-after": "2" }),
    "403 primary": answer(403, '{"message":"API rate limit exceeded for user"}', { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 5) }),
  };
  for (const [kind, failure] of Object.entries(failures)) for (const [name, [read, value]] of Object.entries(READS)) {
    const { client, calls, waits } = setup([failure, okFor(name)]);
    assert.deepEqual(await read(client), value, `${kind}, ${name}`);
    assert.deepEqual([calls.length, waits.length], [2, 1], `${kind}, ${name}`);
  }
});

test("a read stops after three attempts and names the cause and the attempts", async () => {
  for (const [name, [read]] of Object.entries(READS)) {
    const { client, calls, waits } = setup([reset()]);
    const error = await caught(read(client));
    const label = name === "GraphQL query" ? "GraphQL" : "GET /x";
    assert.equal(error.message, `${label}: fetch failed (ECONNRESET) (read failed after 3 attempts)`);
    assert.equal(error.cause.cause.code, "ECONNRESET", "the original is the cause");
    assert.match(error.message, READ_GAVE_UP);
    assert.deepEqual([calls.length, waits], [3, [1000, 3000]], name);
  }
  const { client } = setup([answer(502, "<html>; bad")]);
  assert.equal((await caught(client.request("/x"))).message, "GET /x -> 502: (read failed after 3 attempts) <html>; bad");
});

test("one success costs one request without a wait", async () => {
  for (const [name, [read]] of Object.entries(READS)) {
    const { client, calls, waits } = setup([okFor(name)]);
    await read(client);
    assert.deepEqual([calls.length, waits], [1, []]);
  }
});

test("every other answer fails at once with the known message", async () => {
  for (const [status, body] of [[400, "bad"], [401, "no"], [403, '{"message":"Resource not accessible by integration"}'], [404, "Not Found"], [422, "x"], [500, "oops"]]) {
    for (const [name, [read]] of Object.entries(READS)) {
      const { client, calls } = setup([answer(status, body, { "x-ratelimit-remaining": "17", "x-ratelimit-reset": String(NOW / 1000 + 5) })]);
      const error = await caught(read(client));
      assert.equal(error.message, `${name === "GraphQL query" ? "GraphQL" : "GET /x"} -> ${status}: ${body}`);
      assert.equal(calls.length, 1, `${status} ${name}`);
    }
  }
  const missing = setup([answer(404)]);
  assert.equal(await missing.client.request("/x", { allow404: true }), null);
  const notJson = setup([answer(200, "<html>")]);
  await assert.rejects(notJson.client.request("/x"), SyntaxError);
  assert.equal(notJson.calls.length, 1, "a complete answer that is not JSON");
  const own = setup([Object.assign(new Error("a bug"), { code: "ERR_ASSERTION" })]);
  await assert.rejects(own.client.request("/x"), /^Error: a bug$/);
  assert.equal(own.calls.length, 1, "an error that is not a network error");
});

test("a write is sent once, whatever fails", async () => {
  const failures = [reset(), timeout(), brokenBody(), answer(502), answer(503), answer(504), answer(429, "", { "retry-after": "1" }), answer(403, "", { "retry-after": "1" })];
  const writes = [...["POST", "PATCH", "PUT", "DELETE"].map((method) => (client) => client.request("/x", { method, body: { a: 1 } })),
    (client) => client.request("/x", { method: "DELETE" }), (client) => client.graphql(MUTATION, {})];
  for (const failure of failures) for (const write of writes) {
    const { client, calls, waits } = setup([failure]);
    const error = await caught(write(client));
    assert.deepEqual([calls.length, waits], [1, []]);
    assert.equal(error.transient, true, "the caller may read the state again and decide");
    assert.doesNotMatch(error.message, READ_GAVE_UP);
  }
  const limited = setup([answer(429, "slow", { "retry-after": "7" })]);
  const error = await caught(limited.client.request("/x", { method: "POST", body: {} }));
  assert.deepEqual([error.message, error.retryAfterMs], ["POST /x -> 429: slow", 7000]);
});

test("only a document that is clearly a query is a read", () => {
  for (const text of [QUERY, `\n  ${QUERY}`, "query { x }", "{ viewer { login } }", `${QUERY}\nfragment F on User { id }`]) assert.equal(isGraphqlRead(text), true, text);
  for (const text of [MUTATION, `\n${MUTATION}`, `${QUERY}\n${MUTATION}`, "subscription S { x }", "fragment F on User { id }\nquery { x }", "# query\nmutation { x }", "queryX { x }", ""]) {
    assert.equal(isGraphqlRead(text), false, text);
  }
});

test("GraphQL errors with HTTP 200: a rate limit and a GitHub timeout are repeated for a query only", async () => {
  const errors = (...list) => ok({ data: null, errors: list });
  const limited = errors({ type: "RATE_LIMITED", message: "API rate limit exceeded" });
  const busy = errors({ message: "Something went wrong while executing your query. This may be the result of a timeout." });
  for (const failure of [limited, busy]) {
    const query = setup([failure, ok({ data: { v: 1 } })]);
    assert.deepEqual(await query.client.graphql(QUERY, {}), { v: 1 });
    const mutation = setup([failure]);
    await caught(mutation.client.graphql(MUTATION, {}));
    assert.equal(mutation.calls.length, 1);
  }
  const mixed = setup([errors({ message: "Something went wrong while executing your query" }, { message: "Field 'x' doesn't exist" })]);
  assert.equal((await caught(mixed.client.graphql(QUERY, {}))).message, "Something went wrong while executing your query; Field 'x' doesn't exist");
  assert.equal(mixed.calls.length, 1);
});

test("the wait follows GitHub: Retry-After, the reset time, else a minute for a rate limit", async () => {
  const at = (seconds) => String(NOW / 1000 + seconds);
  for (const [failure, wait] of [
    [answer(429, "", { "retry-after": "20" }), 20_000],
    [answer(429, "", { "retry-after": "0" }), 1000],
    [answer(503, "", { "retry-after": "20" }), 20_000],
    [answer(429, "", { "retry-after": new Date(NOW + 30_000).toUTCString() }), 30_000],
    [answer(403, "", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": at(40) }), 41_000],
    [answer(403, "", { "retry-after": "5", "x-ratelimit-remaining": "0", "x-ratelimit-reset": at(40) }), 5000],
    [answer(403, "secondary rate limit", { "x-ratelimit-remaining": "9", "x-ratelimit-reset": at(40) }), 60_000],
    [answer(429), 60_000],
  ]) {
    const { client, waits } = setup([failure, ok()]);
    await client.request("/x");
    assert.deepEqual(waits, [wait]);
  }
});

test("a wait past the budget fails at once and says so", async () => {
  const { client, calls, waits } = setup([answer(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 1800) })]);
  const error = await caught(client.request("/x"));
  assert.equal(error.message, "GET /x -> 403: (read failed after 1 attempt: the next needs a wait of 1801 s, past the retry budget of 90 s) API rate limit exceeded");
  assert.deepEqual([calls.length, waits], [1, []]);
});

test("the budget belongs to the client: later reads do not add up to an endless job, and parallel reads share a wait", async () => {
  const hang = { after: REQUEST_TIMEOUT_MS, step: timeout() };
  const slow = setup([hang]);
  await caught(slow.client.request("/a"));
  assert.equal(slow.calls.length, 3, "one read has room for three timeouts");
  assert.match((await caught(slow.client.request("/b"))).message, /after 1 attempt: .*past the retry budget of 90 s/);
  assert.equal(slow.calls.length, 4);

  const limited = setup([answer(429, "", { "retry-after": "60" }), ok()]);
  await limited.client.request("/a");
  assert.ok(limited.waits[0] <= READ_RETRY_BUDGET_MS);
  const twice = setup([answer(429, "", { "retry-after": "60" }), ok(), answer(429, "", { "retry-after": "60" })]);
  await twice.client.request("/a");
  assert.match((await caught(twice.client.request("/b"))).message, /after 1 attempt: the next needs a wait of 60 s, past the retry budget/);
  assert.deepEqual([twice.calls.length, twice.waits, twice.client.lostMs], [3, [60_000], 60_000], "the first wait counts");
  // parallel: both are refused at the same moment and wait the same minute
  let requests = 0;
  const parallel = setup([() => { requests += 1; return requests <= 2 ? answer(429, "", { "retry-after": "60" })() : ok()(); }], { now: () => NOW });
  await Promise.all([parallel.client.request("/a"), parallel.client.request("/b")]);
  assert.deepEqual(parallel.waits, [60_000, 60_000]);
});

test("a rate limit wait inside a Project read does not use up the time of that read, a slow Project still does", async () => {
  const page = (number, last) => ({ data: { organization: { projectV2: { id: "P", fields: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
    items: { totalCount: 2, pageInfo: { hasNextPage: !last, endCursor: "c" }, nodes: [{ id: "I" + number }] } } } } });
  const config = { organization: "ChipIn-one", project: { number: 5 } };
  const run = (steps) => {
    let clock = NOW;
    const now = () => clock;
    const { client, waits } = setup(steps.map(([ms, step]) => () => { clock += ms; return step(); }), { now, wait: async (ms) => { waits.push(ms); clock += ms; } });
    return readProjectSnapshot(client, config, { now }).then((project) => [project.items.length, waits], (error) => error.code);
  };
  const limited = answer(429, "", { "retry-after": "60" });
  assert.deepEqual(await run([[1000, ok(page(1))], [1000, limited], [1000, ok(page(2, true))]]), [2, [60_000]]);
  assert.deepEqual(await run([[1000, limited], [1000, ok(page(1))], [1000, ok(page(2, true))]]), [2, [60_000]]);
  assert.equal(await run([[61_000, ok(page(1))], [1000, ok(page(2, true))]]), "PROJECT_READ_DEADLINE");
});

test("the budgets of the scripts: 45 s for each development-link client, 5 minutes for the scans", async (t) => {
  t.mock.method(globalThis, "fetch", async () => answer(429, "", { "retry-after": "400" })());
  const { client } = readInProgressOptIn({ CHIPIN_SET_IN_PROGRESS: "true", CHIPIN_PROJECT_STATUS_TOKEN: "t" }, {});
  assert.match((await caught(client.graphql(QUERY, {}))).message, /past the retry budget of 45 s/);
  const env = { GITHUB_TOKEN: "t" };
  const scan = await caught(relationships(["declare", "--issue", "ChipIn-one/.github#1", "--blocked-by", "ChipIn-one/.github#2"], env));
  assert.match(scan.message, /past the retry budget of 300 s/);
  // the audit reports an unreadable repository instead of throwing, so its client is seen through the report
  let report;
  await conformance(["audit", "--repository", "ChipIn-one/.github", "--output", "r"], env, { writeFile: async (_, text) => { report = text; } })
    .catch((error) => { report = error.message; }).finally(() => { process.exitCode = undefined; });
  assert.match(report, /past the retry budget of 300 s/);
});

test("every attempt of every request has its own timeout signal", async () => {
  const { client, calls, signals } = setup([reset(), ok()]);
  await client.request("/x");
  await client.requestText("/x");
  await client.request("/x", { method: "POST", body: {} });
  await client.graphql(QUERY, {});
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map(({ signal }) => signal), signals.map(([, signal]) => signal));
  assert.equal(new Set(calls.map(({ signal }) => signal)).size, 5);
  assert.ok(signals.every(([ms]) => ms === REQUEST_TIMEOUT_MS));
  // the default signal really ends a request that never answers
  const real = new GitHubClient("t", (url, { signal }) => new Promise((_, reject) => {
    const keepAlive = setTimeout(() => reject(new Error("no timeout")), 2000);
    signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(signal.reason); });
  }), { timeoutMs: 5, attempts: 1 });
  const error = await caught(real.request("/x"));
  assert.deepEqual([error.message, error.name], ["GET /x: fetch failed (REQUEST_TIMEOUT)", "TimeoutError"]);
});

test("a repeated conditional read keeps its ETag, and 304 still answers from the store", async () => {
  const { client, calls } = setup([ok({ v: 1 }, { etag: '"a"' }), answer(503), answer(304), answer(304)]);
  await client.request("/x");
  assert.deepEqual(await client.request("/x"), { v: 1 });
  assert.deepEqual(await client.request("/x"), { v: 1 });
  assert.deepEqual(calls.map(({ headers }) => headers["If-None-Match"]), [undefined, '"a"', '"a"', '"a"']);
});

test("attempts: 1 leaves the retry to the caller and does not mark the error", async () => {
  const { client, calls } = setup([answer(502, "bad")], { attempts: 1 });
  assert.equal((await caught(client.request("/x"))).message, "GET /x -> 502: bad");
  assert.equal(calls.length, 1);
});

test("a public log shows the constant of the cause and nothing else", async () => {
  const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "ChipIn-one/.github" };
  const shown = (error) => visibleErrorText(error, "ChipIn-one/.github", { env });
  const failed = async (step) => caught(setup([step]).client.request("/private-name"));
  assert.equal(shown(await failed(reset())), `ECONNRESET: ${WITHHELD}`);
  assert.equal(shown(await failed(timeout())), `REQUEST_TIMEOUT: ${WITHHELD}`);
  assert.equal(shown(await failed(brokenBody())), `UND_ERR_SOCKET: ${WITHHELD}`);
  assert.equal(shown(await failed(answer(502, "quoted"))), `ERROR: ${WITHHELD}, HTTP 502`);
  const cause = await failed(reset());
  assert.equal(shown(new OwnError(`State is unreadable: ${cause.message}`, { cause })), `ERROR ECONNRESET: ${WITHHELD}`, "through a wrapping error");
});

test("the open Issue list that grew under the read is read again, a short one still fails", async () => {
  const page = (count, totalCount) => ({ repository: { issues: { totalCount, pageInfo: { hasNextPage: false, endCursor: null },
    nodes: Array.from({ length: count }, (_, index) => ({ number: index + 1, title: "t" })) } } });
  const read = async (pages) => {
    let reads = 0;
    const result = await readOpenFrontendIssues({ graphql: async () => { reads += 1; return pages.length > 1 ? pages.shift() : pages[0]; } }).then((issues) => issues.length, (error) => error.message);
    return [result, reads];
  };
  assert.deepEqual(await read([page(3, 2), page(3, 3)]), [3, 2]);
  assert.deepEqual(await read([page(3, 2)]), ["Frontend open-issue pagination is incomplete: read 3 of 2", 3]);
  assert.deepEqual(await read([page(1, 2)]), ["Frontend open-issue pagination is incomplete: read 1 of 2", 1]);
});
