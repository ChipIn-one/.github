import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CONFIG_PATH, Tree, check, daily, main, namesIn, problemLine, readConfig, readDocument, validateConfig } from "./docs-references.mjs";
import { GitHubClient } from "./github-metadata.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONFIG = { repository: "Org/app" };
const FILES = {
  "package.json": JSON.stringify({ name: "root", workspaces: ["apps/*"], scripts: { verify: "x", "verify:full": "x" } }),
  "apps/web/package.json": JSON.stringify({ name: "@org/web", scripts: { build: "x" } }),
  "other/package.json": JSON.stringify({ scripts: { hidden: "x" } }),
  "apps/web/src/basics/Card.tsx": "",
  "apps/web/src/routes/[id].tsx": "",
  ".github/workflows/release.yml": "",
  ".gitignore": "dist/\n",
  "docs/guide.md": "",
};

/** Runs `use` with the root of a git repository that holds the files. */
async function checkout(files, use) {
  const root = mkdtempSync(join(tmpdir(), "chipin-401-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const git = (...args) => assert.equal(spawnSync("git", ["-C", root, ...args]).status, 0);
    git("init", "-q");
    git("add", "-A", "-f");
    return await use(root, git);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const problemsOf = (text, { config = CONFIG, files = {}, document = "docs/page.md" } = {}) => checkout(
  { ...FILES, ...files, [document]: text, [CONFIG_PATH]: JSON.stringify(config) },
  async (root) => (await check(root)).problems.map(problemLine),
);

test("the documents of this repository name only what exists", async () => {
  assert.deepEqual((await check(ROOT)).problems.map(problemLine), []);
});

test("a wrong path, workflow name and npm script are each an error with document and line", async () => {
  const wrong = {
    "docs/gone.md": "no such file or folder",
    "./gone.md": "no such file or folder",
    "../apps/gone.ts": "no such file or folder",
    "apps/gone/": "no such file or folder",
    "templates/caller.yml": "no such file or folder",
    ".github/workflows/gone.yml": "no such file or folder",
    "gone.yml": "no such file or folder",
    "gone.mjs": "no such file or folder",
    "docs/*.txt": "no such file or folder",
    "node apps/gone.mjs --all": "no such file or folder",
    "Org/app/docs/gone.md": "no such file or folder",
    "docs/gone.md:12": "no such file or folder",
    "docs/gone.md#part": "no such file or folder",
    "apps/gone.mjs:main": "no such file or folder",
    "apps/gone.mjs::x": "no such file or folder",
    "app:docs/gone.md": "no such file or folder",
    "Org/app@main:docs/gone.md": "no such file or folder",
    "npm run gone": "no such npm script",
    "npm run gone:*": "no such npm script",
    "npm ci && npm run gone": "no such npm script",
    "npm run hidden": "no such npm script", // a package that is no workspace
    "npm run verify -w @org/web": "no such npm script",
  };
  for (const [code, text] of Object.entries(wrong)) {
    const problems = await problemsOf(`# Title\n\nSee \`${code}\`.\n`);
    assert.equal(problems.length, 1, `${code}: ${problems}`);
    assert.ok(problems[0].startsWith("problem: docs/page.md:3: `") && problems[0].endsWith(text), problems[0]);
  }
  assert.deepEqual(await problemsOf("`docs/{guide,gone}.md`"), ["problem: docs/page.md:1: `docs/gone.md`: no such file or folder"]);
});

test("existing names, shortened paths, globs, placeholders and other code pass", async () => {
  const right = [
    "docs/guide.md", "guide.md", "./guide.md", "../apps/web/", "apps/web", "/docs/guide.md", "release.yml", ".github/workflows/release.yml",
    "docs/guide.md:12", "docs/guide.md:12-14", "docs/guide.md#part", "docs/guide.md:part", "app:docs/guide.md", "node:fs", "basics/Card.tsx", "routes/[id].tsx", "apps/*/src/**/*.{ts,tsx}", "**/*.md", "*.yml",
    "docs/{guide,page}.md", "docs/<name>.md", "docs/$NAME.md", "docs/{name}.md", "docs/NNNN-slug.md", "docs/YYYY-MM-DD.md", "docs/….md", "Org/app", "Org/app/docs/guide.md",
    "npm run verify", "npm run verify:*", "npm run verify:full -- --all", "npm run build -w @org/web", "npm run -w apps/web build", "npm run <name>", "npm run", "npm ci",
    "dist/out.js", "apps/web/dist", // .gitignore
    "origin/master", "feat/x", "n/a", "application/json", "/activity/:id", "/index.html", "https://example.com/a/b.md", "@org/web", "./Card", "Node.js", ".md", ".test.ts", "a.b", "vX.Y.Z", "github.token",
  ];
  assert.deepEqual(await problemsOf(right.map((code) => `- \`${code}\``).join("\n")), []);
});

test("only inline code counts: not fences, comments or the label of a link", async () => {
  assert.deepEqual(readDocument("a `b`\n\n```sh\n`c`\n```\n\n- ~~~\n  `d`\n  ~~~\n<!-- `e` -->\n``f ` g`` and `h\ni` \\`j\\`").codes, [
    { line: 1, text: "b", link: undefined }, { line: 11, text: "f ` g", link: undefined }, { line: 11, text: "h i", link: undefined },
  ]);
  assert.deepEqual(await problemsOf("[`gone.yml`](https://example.com/gone.yml) and [`docs/gone.md`](gone.md#x)"), [], "a link check covers it");
  assert.deepEqual(await problemsOf("[`docs/old.md`](guide.md)"), ["problem: docs/page.md:1: `docs/old.md`: no such file or folder"]);
});

test("a comment mark in code hides nothing, and a comment hides only itself", async () => {
  const texts = (markdown) => readDocument(markdown).codes.map(({ text }) => text);
  assert.deepEqual(texts("`<!--` `a` `-->`"), ["<!--", "a", "-->"]);
  assert.deepEqual(texts("x <!-- `a`\n`b` --> `c`"), ["c"]);
  assert.deepEqual(texts("<!-- `a`\n\n```\n\n`b` --> `c`\n\n`d`"), ["c", "d"]);
});

test("a fence ends with its quote or list item, and one that never ends is a problem", async () => {
  const read = (markdown) => { const { codes, unclosed } = readDocument(markdown); return [codes.map(({ text }) => text), unclosed]; };
  assert.deepEqual(read("> ```\n> `a`\n\n`b`"), [["b"], null]);
  assert.deepEqual(read("- ```\n  `a`\n\n  `a`\n\n`b`"), [["b"], null]);
  assert.deepEqual(read("1. x\n\n   ```\n   `a`\n2. `b`"), [["b"], null]);
  assert.deepEqual(read("- x\n  - y\n    ```\n    `a`\n  `b`"), [["b"], null]);
  assert.deepEqual(read("- x\n\ny\n\n  ```\n`a`\n  ```\n`b`"), [["b"], null], "no list item is open here");
  assert.deepEqual(read("````\n```\n- ````\n`a`\n````\n`b`"), [["b"], null]);
  assert.deepEqual(await problemsOf("`docs/guide.md`\n\n```sh\n`docs/gone.md`\n"), ["problem: docs/page.md:3: this code block is not closed, so the rest of the document is not checked"]);
  assert.deepEqual(await problemsOf("<!-- x\n\n`docs/gone.md`\n"), ["problem: docs/page.md:1: this comment is not closed, so the rest of the document is not checked"]);
});

test("a glob: `*` stays in its folder, `**` is any number of folders", async () => {
  const right = ["docs/*", "docs/**", "**/guide.md", "docs/**/guide.md", "apps/**/Card.tsx", "apps/**/src/**/*.tsx", "apps/*/src/basics/C?rd.*", "docs/***.md", "**/[id].tsx", "{docs,gone}/g*.md"];
  assert.deepEqual(await problemsOf(right.map((glob) => `\`${glob}\``).join(" ")), []);
  const wrong = ["apps/*.tsx", "apps/*/Card.tsx", "docs/guide.md/**", "docs/?.md", "**/gone.md", "docs/**/web/*.md"];
  assert.equal((await problemsOf(wrong.map((glob) => `\`${glob}\``).join(" "))).length, wrong.length);
});

test("an image tag is not a file", async () => {
  assert.deepEqual(await problemsOf("`app:latest` `Org/app:v1` `Org/api:v1.2.3`"), []);
  assert.equal((await problemsOf("`app:gone.md` `Org/app:docs/gone`")).length, 2);
});

test("hostile text ends quickly", { timeout: 5_000 }, async () => {
  const started = performance.now();
  assert.equal(readDocument(`[ ${"`a` ".repeat(40)}`).codes.length, 40);
  assert.ok(performance.now() - started < 1_000);
  await assert.rejects(problemsOf(`x\n\`docs/${"{a,b}".repeat(40)}.md\``), { name: "DocsReferencesError", message: "docs/page.md:2: braces stand for more than 100 names" });
  assert.deepEqual(readDocument("<!--".repeat(100_000)).codes, []);
  assert.equal(readDocument(`${"<!--".repeat(100_000)}\n\n--> \`a\``).codes.length, 1);
  // names on which a pattern that tries every split takes minutes
  const files = { [`automation/${"x".repeat(200)}.md`]: "", [`apps/${"a".repeat(200)}.tsx`]: "" };
  for (const glob of [`automation/${"*".repeat(16)}x.zz.md`, `apps/${"**a".repeat(8)}zz.tsx`, `apps/${"**/".repeat(20)}zz.tsx`, `apps/${"*a".repeat(60)}zz.tsx`]) {
    assert.deepEqual(await problemsOf(`\`${glob}\``, { files }), [`problem: docs/page.md:1: \`${glob}\`: no such file or folder`]);
  }
});

test("a path may drop its first folders unless it then starts with a folder of the root", async () => {
  const files = { "apps/web/docs/inner.md": "" };
  assert.deepEqual(await problemsOf("`web/docs/inner.md`", { files }), []);
  assert.deepEqual(await problemsOf("`docs/inner.md`", { files }), ["problem: docs/page.md:1: `docs/inner.md`: no such file or folder"]);
  assert.deepEqual(await problemsOf("`./web/docs/inner.md`", { files }), ["problem: docs/page.md:1: `./web/docs/inner.md`: no such file or folder"]);
});

test("a name that .gitignore includes again is not a generated file", async () => {
  const files = { ".gitignore": "gen/*\n!gen/keep.md\n" };
  assert.deepEqual(await problemsOf("`gen/any.md` `gen/keep.md`", { files }), ["problem: docs/page.md:1: `gen/keep.md`: no such file or folder"]);
});

test("the command returns 0 for a clean tree, 1 for a wrong name and 2 when it could not check", async () => {
  const run = (files, change = () => {}) => checkout({ ...files, [CONFIG_PATH]: JSON.stringify(CONFIG) }, async (root, git) => {
    change(root, git);
    const lines = [];
    return [await main(["check", "--root", root], { env: {}, log: (line) => lines.push(line) }), ...lines];
  });
  assert.deepEqual(await run(FILES), [0, "Document references: 1 documents, 0 problem(s)."]);
  assert.deepEqual(await run({ ...FILES, "docs/guide.md": "`gone.yml`" }), [1, "problem: docs/guide.md:1: `gone.yml`: no such file or folder", "Document references: 1 documents, 1 problem(s)."]);
  assert.deepEqual(await run({ "a.txt": "" }), [2, "Document references: not checked: no tracked document to check"]);
  assert.deepEqual(await run(FILES, (root, git) => {
    rmSync(join(root, CONFIG_PATH));
    symlinkSync("../package.json", join(root, CONFIG_PATH));
    git("add", CONFIG_PATH);
  }), [2, `Document references: not checked: ${CONFIG_PATH} is a symbolic link`]);
});

test("archives, deleted files and symbolic links are not read", async () => {
  const bad = "`docs/gone.md`";
  assert.deepEqual(await problemsOf("", { files: { "docs/superpowers/plans/a.md": bad, "docs/old/b.md": bad }, config: { ...CONFIG, archives: ["docs/old/**"] } }), []);
  await checkout({ ...FILES, "docs/gone-soon.md": bad, [CONFIG_PATH]: JSON.stringify(CONFIG) }, async (root, git) => {
    rmSync(join(root, "docs/gone-soon.md"));
    symlinkSync("/etc/hosts", join(root, "docs/link.md"));
    git("add", "docs/link.md");
    assert.deepEqual((await check(root)).problems, []);
  });
});

test("names of another repository and exceptions are accepted, and a stale entry is an error", async () => {
  const config = {
    ...CONFIG,
    otherRepositories: [{ repository: "Org/api", names: ["deploy.yml", "docs/api.md", "npm run seed"] }],
    exceptions: [{ document: "docs/page.md", name: "docs/planned.md", reason: "planned in #1" }],
  };
  const text = "`deploy.yml` `api/docs/api.md` `Org/api@main/docs/api.md` `npm run seed` `docs/planned.md`";
  assert.deepEqual(await problemsOf(text, { config }), []);
  assert.deepEqual(await problemsOf("`api/docs/api.md`", { config }), [
    `problem: ${CONFIG_PATH}: \`deploy.yml\`: stale: no document needs this name of Org/api`,
    `problem: ${CONFIG_PATH}: \`npm run seed\`: stale: no document needs this name of Org/api`,
    `problem: ${CONFIG_PATH}: \`docs/planned.md\`: stale: docs/page.md does not need this exception`,
  ]);
  // an entry for a file that exists here hides nothing and is stale too
  assert.equal((await problemsOf("`release.yml`", { config: { ...CONFIG, otherRepositories: [{ repository: "Org/api", names: ["release.yml"] }] } })).length, 1);
  // a file of this repository does not answer for a name that says another one
  assert.deepEqual(await problemsOf("`Org/api/docs/guide.md`"), [`problem: docs/page.md:1: \`Org/api/docs/guide.md\`: a file of Org/api that ${CONFIG_PATH} does not list`]);
  // the exception belongs to one document
  assert.equal((await problemsOf(text, { config, document: "docs/second.md" })).length, 2);
});

test("an invalid config fails closed", async () => {
  const other = { repository: "Org/api", names: ["a.yml"] };
  const exception = { document: "a.md", name: "b.md", reason: "why" };
  const invalid = [
    null, [], {}, { repository: "app" }, { ...CONFIG, extra: 1 }, { ...CONFIG, archives: "docs/**" }, { ...CONFIG, archives: ["**"] }, { ...CONFIG, archives: ["*/a.md"] },
    { ...CONFIG, otherRepositories: {} }, { ...CONFIG, otherRepositories: [{ ...other, names: [] }] }, { ...CONFIG, otherRepositories: [{ ...other, names: ["a.yml", "a.yml"] }] },
    { ...CONFIG, otherRepositories: [{ ...other, names: ["../a.yml"] }] }, { ...CONFIG, otherRepositories: [other, other] }, { ...CONFIG, otherRepositories: [{ ...other, reason: "x" }] },
    { ...CONFIG, otherRepositories: [{ ...other, repository: "Else/api" }] }, { ...CONFIG, otherRepositories: [{ ...other, repository: "Org/.." }] }, { ...CONFIG, otherRepositories: [{ ...other, repository: "Org/App" }] },
    { ...CONFIG, adopters: "Org/kb" }, { ...CONFIG, adopters: ["kb"] }, { ...CONFIG, adopters: [1] }, { ...CONFIG, adopters: ["Else/kb"] }, { ...CONFIG, adopters: ["Org/App"] }, { ...CONFIG, adopters: ["Org/kb", "Org/KB"] },
    { ...CONFIG, exceptions: [{ ...exception, reason: "" }] }, { ...CONFIG, exceptions: [{ ...exception, reason: "  " }] }, { ...CONFIG, exceptions: [{ document: "a.md", name: "b.md" }] }, { ...CONFIG, exceptions: [exception, exception] },
  ];
  for (const config of invalid) assert.throws(() => validateConfig(config), { name: "DocsReferencesError" }, JSON.stringify(config));
  assert.doesNotThrow(() => validateConfig({ ...CONFIG, otherRepositories: [other], adopters: ["Org/kb"], exceptions: [exception] }));
  const run = async (files) => {
    const lines = [];
    return checkout({ ...FILES, ...files }, async (root) => ({ status: await main(["check", "--root", root], { env: {}, log: (line) => lines.push(line) }), lines }));
  };
  for (const files of [{}, { [CONFIG_PATH]: "{ private" }]) {
    const { status, lines } = await run(files);
    assert.equal(status, 2);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /not checked: \.github\/docs-references\.json is (?:missing|not readable JSON)/);
  }
});

const OTHER = validateConfig({ ...CONFIG, otherRepositories: [{ repository: "Org/api", names: ["deploy.yml", "docs/api.md", "npm run seed"] }] });
const blobs = (...paths) => paths.map((path) => ({ path, type: "blob" }));
/** A client with the real error texts; `answers` by path. */
const clientOf = (answers) => new GitHubClient("secret-token", async (url) => {
  const [status, body] = answers[url.replace("https://api.github.com/repos/Org/api/", "")] ?? [404, { message: "private text" }];
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}, { attempts: 1 });
const TREE = "git/trees/HEAD?recursive=1";
const PACKAGE = [200, { content: Buffer.from(JSON.stringify({ scripts: { seed: "x" } })).toString("base64") }];

test("daily: every listed name is compared with the tree of its repository", async () => {
  const all = blobs(".github/workflows/deploy.yml", "docs/api.md", "package.json");
  const run = (tree, more = {}) => daily(OTHER, clientOf({ [TREE]: [200, { truncated: false, tree }], "contents/package.json": PACKAGE, ...more }));
  assert.deepEqual(await run(all), { names: 3, repositories: 1, problems: [] });
  await assert.rejects(daily(validateConfig(CONFIG), clientOf({})), { name: "DocsReferencesError", message: /nothing was compared/ });
  assert.deepEqual((await run(blobs("docs/api.md"))).problems.map(problemLine), [
    `problem: ${CONFIG_PATH}: \`deploy.yml\`: gone from Org/api`, `problem: ${CONFIG_PATH}: \`npm run seed\`: gone from Org/api`,
  ]);
});

test("daily: a truncated or unreadable tree, an API error and a missing token fail without the answer body", async () => {
  const failures = [
    [{ [TREE]: [200, { truncated: true, tree: blobs("deploy.yml") }] }, /truncated or incomplete/],
    [{ [TREE]: [200, { tree: blobs("deploy.yml") }] }, /truncated or incomplete/],
    [{ [TREE]: [200, { truncated: false, tree: [] }] }, /unreadable/],
    [{ [TREE]: [200, "<html>private text"] }, /unreadable answer/],
    [{ [TREE]: [403, { message: "private text" }] }, /HTTP 403/],
    [{}, /HTTP 404/],
    [{ [TREE]: [200, { truncated: false, tree: blobs("deploy.yml", "docs/api.md", "package.json") }] }, /package\.json \(HTTP 404\)/],
  ];
  await checkout({ [CONFIG_PATH]: JSON.stringify({ repository: "Org/app", otherRepositories: OTHER.otherRepositories }) }, async (root) => {
    const run = async (client) => {
      const lines = [];
      return { status: await main(["daily", "--root", root], { env: {}, log: (line) => lines.push(line), client }), text: lines.join("\n") };
    };
    for (const [answers, expected] of failures) {
      const { status, text } = await run(clientOf(answers));
      assert.equal(status, 2, text);
      assert.match(text, expected);
      assert.doesNotMatch(text, /private text|secret-token/);
    }
    const missing = await run();
    assert.equal(missing.status, 2);
    assert.match(missing.text, /GITHUB_TOKEN is missing/);
  });
});

/** Runs `daily` for a config with the adopters; `configs` by adopter, `answers` by API path. Gives status, lines and API paths. */
const dailyWith = (configs, answers = {}) => checkout({ [CONFIG_PATH]: JSON.stringify({ ...CONFIG, otherRepositories: OTHER.otherRepositories, adopters: Object.keys(configs) }) }, async (root) => {
  const content = (value) => [200, { content: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64") }];
  const all = {
    [`Org/api/${TREE}`]: [200, { truncated: false, tree: blobs("deploy.yml", "docs/api.md", "package.json") }],
    "Org/api/contents/package.json": PACKAGE,
    ...Object.fromEntries(Object.entries(configs).filter(([, value]) => value !== undefined).map(([name, value]) => [`${name}/contents/${CONFIG_PATH}`, content(value)])),
    ...answers,
  };
  const calls = [];
  const client = new GitHubClient("secret-token", async (url) => {
    calls.push(url.replace("https://api.github.com/repos/", ""));
    const [status, body] = all[calls.at(-1)] ?? [404, { message: "private text" }];
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }, { attempts: 1 });
  const lines = [];
  return { status: await main(["daily", "--root", root], { env: {}, log: (line) => lines.push(line), client }), lines, calls };
});
const listing = (repository, ...names) => ({ repository, otherRepositories: [{ repository: "Org/api", names }] });

test("daily: the names of an adopter are compared too, and a problem says which repository lists the name", async () => {
  assert.deepEqual((await dailyWith({ "Org/kb": listing("Org/kb", "docs/api.md", "npm run seed") })), {
    status: 0,
    lines: ["Document references: Org/kb lists 2 names of other repositories.", "Document references: 5 names of 1 other repositories, 0 problem(s)."],
    calls: [`Org/api/${TREE}`, "Org/api/contents/package.json", `Org/kb/contents/${CONFIG_PATH}`],
  });
  const { status, lines } = await dailyWith({ "Org/kb": listing("Org/kb", "docs/gone.md", "npm run gone") });
  assert.equal(status, 1);
  assert.deepEqual(lines.slice(1, 3), [
    `problem: Org/kb/${CONFIG_PATH}: \`docs/gone.md\`: gone from Org/api`, `problem: Org/kb/${CONFIG_PATH}: \`npm run gone\`: gone from Org/api`,
  ]);
});

test("daily: each repository is read once, however many configs name it", async () => {
  const { status, calls } = await dailyWith({ "Org/kb": listing("Org/kb", "npm run seed"), "Org/web": { repository: "Org/web", otherRepositories: [{ repository: "Org/API", names: ["npm run seed"] }] } });
  assert.equal(status, 0);
  assert.deepEqual(calls.filter((path) => /^Org\/api\//i.test(path)), [`Org/api/${TREE}`, "Org/api/contents/package.json"]);
});

test("daily: an adopter that lists no name is valid, and the run says so", async () => {
  const { status, lines } = await dailyWith({ "Org/kb": { repository: "Org/kb", adopters: ["Org/unread"] } });
  assert.equal(status, 0, "the adopters of an adopter are not read");
  assert.equal(lines[0], "Document references: Org/kb lists 0 names of other repositories.");
});

test("daily: a missing, unreadable or invalid config of an adopter fails without its text", async () => {
  const path = `Org/kb/contents/${CONFIG_PATH}`;
  const valid = listing("Org/kb", "docs/api.md");
  const failures = [
    [undefined, {}, /cannot read the config \(HTTP 404\)/],
    [undefined, { [path]: [403, { message: "private text" }] }, /cannot read the config \(HTTP 403\)/],
    [undefined, { [path]: [200, "<html>private text"] }, /cannot read the config \(unreadable answer\)/],
    [undefined, { [path]: [200, [{ name: "private text" }]] }, /is unreadable/],
    ["private text {", {}, /is not readable JSON/],
    [{ ...valid, "private text": 1 }, {}, /is invalid/],
    [{ ...valid, exceptions: [{ document: "private text", name: "private text", reason: "" }] }, {}, /is invalid/],
    [{ ...valid, otherRepositories: [{ repository: "Else/api", names: ["a.md"] }] }, {}, /is invalid/],
    [{ repository: "Org/private-text" }, {}, /is the config of another repository/],
  ];
  for (const [config, answers, expected] of failures) {
    const { status, lines } = await dailyWith({ "Org/kb": config }, answers);
    assert.equal(status, 2, lines.join("\n"));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^Document references: not checked: Org\/kb: /);
    assert.match(lines[0], expected);
    assert.doesNotMatch(lines[0], /private.text|secret-token|Else/);
  }
});

test("daily: a repository that cannot be compared is named with the config that lists it", async () => {
  const other = { "Org/kb": { repository: "Org/kb", otherRepositories: [{ repository: "Org/typo", names: ["a.md"] }] } };
  assert.deepEqual((await dailyWith(other)).lines, [`Document references: not checked: Org/typo: cannot read the file tree (HTTP 404), listed by Org/kb/${CONFIG_PATH}`]);
  const broken = [200, { content: Buffer.from("private text {").toString("base64") }];
  const { status, lines } = await dailyWith({}, { "Org/api/contents/package.json": broken });
  assert.equal(status, 2);
  assert.match(lines[0], /not checked: Org\/api: .*package\.json.*, listed by \.github\/docs-references\.json$/);
  assert.doesNotMatch(lines[0], /private text/);
});

test("daily: the reason of an exception of an adopter is not in the output", async () => {
  const config = { ...listing("Org/kb", "docs/gone.md"), exceptions: [{ document: "a.md", name: "b.md", reason: "private text" }] };
  const { status, lines } = await dailyWith({ "Org/kb": config });
  assert.equal(status, 1);
  assert.doesNotMatch(lines.join("\n"), /private text|a\.md|b\.md/);
});

test("check does not read the adopters", async () => {
  assert.deepEqual(await problemsOf("`docs/guide.md`", { config: { ...CONFIG, adopters: ["Org/kb"] } }), []);
});

test("a problem is one line that no runner reads as a command", () => {
  assert.equal(problemLine({ document: "a\n::error::.md", line: 1, name: "b\r\u2028", text: "t" }), "problem: a?::error::.md:1: `b??`: t");
  assert.equal(problemLine({ document: "::error::x.md", line: 1, name: "##[error]", text: "t" }), "problem: ::error::x.md:1: `##?[error]`: t");
});

test("a name that leaves the checkout is only looked up in the list of files", () => {
  const config = validateConfig(CONFIG);
  const tree = new Tree(["docs/a.md"]);
  for (const name of ["../../../etc/passwd.txt", "docs/../../x.md"]) {
    const [reference] = namesIn(name, { from: "docs", tree, config });
    assert.equal(tree.has(reference.path, "docs"), false, name);
  }
});

test("the workflow gives the token only to the daily job, which runs only the code of master", () => {
  const text = readFileSync(join(ROOT, ".github/workflows/docs-references.yml"), "utf8");
  const [, check, other] = /^ {2}check:\n([\s\S]*)^ {2}other-repositories:\n([\s\S]*)/m.exec(text);
  assert.match(text, /^permissions:\n {2}contents: read\n\n/m);
  assert.doesNotMatch(text, /pull_request_target|continue-on-error|: write/);
  assert.doesNotMatch(check, /secrets\.|TOKEN/);
  assert.match(check, /^ {4}if: github\.event_name == 'pull_request' \|\| github\.event_name == 'push'$/m);
  assert.match(other, /^ {4}if: \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\) && github\.ref == 'refs\/heads\/master'$/m);
  assert.deepEqual([...text.matchAll(/secrets\.(\w+)/g)].map(([, name]) => name), ["CHIPIN_DEV_READ_TOKEN"]);
  assert.equal([...text.matchAll(/persist-credentials: false/g)].length, 2);
  const action = readFileSync(join(ROOT, "automation/docs-references-action/action.yml"), "utf8");
  assert.doesNotMatch(action, /token:|TOKEN/);
  assert.equal(readConfig(ROOT).repository, "ChipIn-one/.github");
});
