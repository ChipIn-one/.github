// Names in backquotes in the documents: repository paths, workflow files and `npm run <name>` (.github#401).
// `check` compares them with the tracked files of one checkout, without network or token. `daily` compares the names that
// belong to other repositories with the file trees of those repositories, also for the configs of the `adopters` (.github#463). Rules and config: automation/README.md.
//
// A document is only text here: nothing from it is executed, and a name is looked up in the list of tracked files, never
// opened, so it cannot lead outside the checkout. The output holds the document, line and name, never an API answer.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { GitHubClient } from "./github-metadata.mjs";

export const CONFIG_PATH = ".github/docs-references.json";
const ARCHIVES = ["docs/superpowers/**"];

const EXTENSIONS = "astro|cjs|css|csv|gradle|html|js|json|jsonc|jsx|kt|kts|md|mdx|mjs|mts|png|py|scss|sh|sql|svg|swift|toml|ts|tsx|txt|webp|xml|yaml|yml";
const FILE = new RegExp(`[^/]\\.(?:${EXTENSIONS}|\\{[a-z,]+\\})$`);
// A name without a folder is checked for these only: `robots.txt`, `index.html` or `Next.js` rarely mean a tracked file.
const BARE_FILE = /[^/]\.(?:cjs|kts|md|mjs|py|sh|sql|ts|tsx|yaml|yml)$|^package\.json$/;
const ENDING = new RegExp(`^(?:\\.[a-z]+)?\\.(?:${EXTENSIONS})$`); // `.md`, `.test.ts`: a kind of file
const PLACEHOLDER = /[<>$|…]|\.{3}|N{3,}|YYYY|\b[vV]?[XN]\.[YN]\b/;
const PATH_TEXT = /^[\p{L}\p{N}\p{M}_@.()[\]{},+~/*?-]+$/u;
const MEMBER = new RegExp(`^([^:]*[^/:]\\.(?:${EXTENSIONS})):.+$`); // `x.mjs:main`, `x.test.mjs::name`
const REPOSITORY = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

/** A problem of the config, the checkout or an API read, worded here: safe for a public log. */
export class DocsReferencesError extends Error {
  constructor(message) { super(message); this.name = "DocsReferencesError"; }
}

const MAX_EXPANDED = 100;

/** `a/{b,c}.md` as `a/b.md`, `a/c.md`; other braces stay and make the name a placeholder. */
function expandBraces(text) {
  const open = [text];
  const done = [];
  while (open.length > 0) {
    const next = open.shift();
    const match = /\{([^{}]*,[^{}]*)\}/.exec(next);
    if (!match) done.push(next);
    else open.unshift(...match[1].split(",").map((part) => next.slice(0, match.index) + part.trim() + next.slice(match.index + match[0].length)));
    if (open.length + done.length > MAX_EXPANDED) throw new DocsReferencesError(`braces stand for more than ${MAX_EXPANDED} names`);
  }
  return done;
}

/** Does `pattern` match all of `items`? `isStar`: stands for any number of items. Goes back to the last star only, so it stays fast. */
function matches(pattern, items, isStar, same) {
  let at = 0;
  let item = 0;
  let star = -1;
  let from = 0;
  while (item < items.length) {
    if (at < pattern.length && isStar(pattern[at])) { star = at; from = item; at += 1; }
    else if (at < pattern.length && same(pattern[at], items[item])) { at += 1; item += 1; }
    else if (star !== -1) { at = star + 1; from += 1; item = from; }
    else return false;
  }
  while (at < pattern.length && isStar(pattern[at])) at += 1;
  return at === pattern.length;
}
const matchesSegment = (pattern, text) => matches(pattern, text, (part) => part === "*", (part, char) => part === "?" || part === char);

/** A path with `*`, `?`, `{a,b}` and the folder `**` (any number of them); brackets are literal, as in route files (`[id].tsx`). */
function globPattern(glob) {
  const patterns = expandBraces(glob).map((path) => {
    const segments = path.split("/").map((segment) => (segment === "**" ? segment : segment.replace(/\*+/g, "*")));
    return segments.at(-1) === "**" ? [...segments, "*"] : segments; // `docs/**`: what is below, not the folder itself
  });
  return {
    test(path) {
      const segments = path.split("/");
      return patterns.some((pattern) => matches(pattern, segments, (part) => part === "**", matchesSegment));
    },
  };
}
const isGlob = (name) => /[*?]/.test(name);

/** The files and folders of one repository. */
export class Tree {
  constructor(files) {
    this.files = files;
    this.paths = new Set(files);
    this.top = new Set(files.filter((file) => file.includes("/")).map((file) => file.split("/")[0]));
    for (const file of files) for (let at = file.lastIndexOf("/"); at > 0; at = file.lastIndexOf("/", at - 1)) this.paths.add(file.slice(0, at));
    this.names = new Set(files.map((file) => posix.basename(file)));
    // every path without its first folders: documents shorten `apps/app/src/basics/Card.tsx` to `basics/Card.tsx`
    this.ends = new Set();
    for (const path of this.paths) for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) this.ends.add(path.slice(at + 1));
  }

  /** Is `name`, written in a document of the folder `from`, a file or folder here? */
  has(name, from = ".") {
    const bare = !name.includes("/");
    const shortened = !this.top.has(name.split("/")[0]) && !/^\.{1,2}\//.test(name);
    const candidates = [posix.normalize(name), posix.join(from, name)];
    if (!isGlob(name)) return candidates.some((path) => this.paths.has(path)) || (bare ? this.names.has(name) : shortened && this.ends.has(name));
    const some = (paths, glob) => { const pattern = globPattern(glob); return [...paths].some((path) => pattern.test(path)); };
    return candidates.some((path) => some(this.paths, path)) || (bare ? some(this.names, name) : shortened && some(this.ends, name));
  }
}

const indentOf = (text) => text.replaceAll("\t", "    ").search(/\S/);

/** The text with fenced blocks and comment blocks as empty lines, and the block that never ends. */
function withoutBlocks(markdown) {
  let block = null; // { line, what, mark, quotes, indent } of a fence, { line, what } of a comment
  let items = []; // where the text of the open list items starts
  let blank = true;
  const lines = markdown.split("\n").map((line, index) => {
    if (block?.what === "comment") {
      const end = line.indexOf("-->");
      if (end === -1) return "";
      block = null;
      return line.slice(end + 3);
    }
    const prefix = /^(?:\s{0,3}> ?)*/.exec(line)[0];
    const quotes = prefix.split(">").length - 1;
    const text = line.slice(prefix.length);
    const indent = indentOf(text);
    if (block) {
      // the end of the quote or of the list item ends a fence in it
      if (quotes >= block.quotes && (indent === -1 || indent >= block.indent)) {
        const mark = /^\s*(`{3,}|~{3,})\s*$/.exec(text)?.[1];
        if (mark?.[0] === block.mark[0] && mark.length >= block.mark.length) block = null;
        return "";
      }
      block = null;
    }
    if (indent === -1) { blank = true; return line; }
    if (blank) items = items.filter((start) => start <= indent);
    blank = false;
    const marker = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)+/.exec(text)?.[0] ?? "";
    if (marker) items = [...items.filter((start) => start <= indent), indentOf(`${marker.replace(/[^\t]/g, " ")}x`)];
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(text.slice(marker.length));
    if (mark && !(mark[1][0] === "`" && mark[2].includes("`"))) {
      const start = marker ? items.at(-1) : Math.max(0, ...items.filter((item) => item <= indent));
      block = { line: index + 1, what: "code block", mark: mark[1], quotes, indent: start };
      return "";
    }
    if (/^\s*<!--/.test(text) && !text.includes("-->")) { block = { line: index + 1, what: "comment" }; return ""; }
    return line;
  });
  return { text: lines.join("\n"), unclosed: block && { line: block.line, what: block.what } };
}

/**
 * The inline code of a document, `{ line, text, link }`, where `link` is the target when the code is a link label, and
 * `unclosed`, the code block or comment that hides the rest of the document.
 */
export function readDocument(markdown) {
  const { text, unclosed } = withoutBlocks(markdown);
  const links = [...text.matchAll(/\[((?:[^\[\]\n`]|`[^`\n]*`)*)\]\(<?([^)\s>]+)/g)].map((match) => ({ start: match.index, end: match.index + match[1].length + 1, target: match[2] }));
  const codes = [];
  let index = 0;
  let line = 1;
  const next = (pattern) => {
    let found = -1;
    return (from) => {
      if (found < from) { pattern.lastIndex = from; found = pattern.exec(text)?.index ?? Infinity; }
      return found;
    };
  };
  const commentEnd = next(/-->/g);
  const paragraphEnd = next(/\n[^\S\n]*\n/g);
  // whichever starts first: a comment, or code that may hold `<!--`
  const token = /<!--|(?<![`\\])(`+)(?!`)((?:(?!\n[\s>]*\n)[\s\S])*?[^`])\1(?!`)/g;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    if (!match[1]) {
      const end = commentEnd(token.lastIndex);
      if (end < paragraphEnd(match.index)) token.lastIndex = end + 3;
      continue;
    }
    for (; index < match.index; index += 1) if (text[index] === "\n") line += 1;
    codes.push({ line, text: match[2].replace(/\n[\s>]*/g, " ").trim(), link: links.find(({ start, end }) => start < match.index && match.index < end)?.target });
  }
  return { codes, unclosed };
}

/** The script names of `npm run <name>` in a command: `{ script, workspace }`. */
function npmScripts(text) {
  const found = [];
  const words = text.split(/\s+/);
  const isEnd = (word) => /^(?:&&|\|\|?|;|--)$/.test(word);
  for (let at = 0; at < words.length; at += 1) {
    if (!/^["'(]*npm$/.test(words[at])) continue;
    let workspace;
    let command;
    for (at += 1; at < words.length && !isEnd(words[at]); at += 1) {
      const option = /^(?:-w|--workspace|-C|--prefix)(?:=(.+))?$/.exec(words[at]);
      if (option) {
        const value = option[1] ?? words[at += 1];
        if (/^-(?:w|-w)/.test(option[0])) workspace = value;
      } else if (!words[at].startsWith("-")) {
        if (command === undefined) command = words[at];
        else if (/^run(?:-script)?$/.test(command)) { found.push(words[at].replace(/["'),;.]+$/, "")); command = ""; }
      }
    }
    if (command === "" && workspace) found.push({ script: found.pop(), workspace: workspace.replace(/["'),;.]+$/, "") });
  }
  return found.map((entry) => (typeof entry === "string" ? { script: entry } : entry)).filter(({ script }) => /^[\w:.*-]+$/.test(script));
}

/** The repository of a name that says it: `Org/repo/path`, `repo/path` or, next to the checkout, `../repo/path`. */
function qualified(name, from, tree, config) {
  const own = config.repository;
  const [org] = own.split("/");
  const known = [own, ...config.otherRepositories.map(({ repository }) => repository)];
  let rest = name;
  if (rest.startsWith("../")) {
    if (tree.has(rest, from)) return null;
    rest = rest.replace(/^(?:\.\.\/)+/, "");
  }
  const parts = rest.split("/");
  if (parts[0].toLowerCase() === org.toLowerCase() && parts.length > 1) return { repository: `${org}/${parts[1].replace(/@.*$/, "")}`, path: parts.slice(2).join("/") };
  const repository = known.find((entry) => entry.split("/")[1] === parts[0]);
  if (!repository || tree.top.has(parts[0])) return null;
  return { repository, path: parts.slice(1).join("/") };
}

/** `repo:docs/x.md` of a repository that the config names, or of the organization, as `repo/docs/x.md`; `repo:v1` is an image. */
function withSlash(name, config) {
  const [, org, repository, path] = /^([\w-]+\/)?([\w.-]+)(?:@[^:]*)?:(?!:)(.+)$/.exec(name) ?? [];
  const [own] = config.repository.split("/");
  const known = [config.repository, ...config.otherRepositories.map((entry) => entry.repository)].some((entry) => entry.split("/")[1] === repository);
  const isPath = path && (path.includes("/") || FILE.test(path.replace(MEMBER, "$1")));
  return isPath && (org ? org.toLowerCase() === `${own.toLowerCase()}/` : known) ? `${org ?? ""}${repository}/${path}` : name;
}

/** The names in one piece of inline code that must exist: `{ name, path }`, `{ name, repository, path }` or `{ name, script, workspace }`. */
export function namesIn(text, { from, tree, config }) {
  const found = npmScripts(text).map((entry) => ({ name: `npm run ${entry.script}`, ...entry }));
  for (const word of text.split(/\s+/)) {
    if (expandBraces(word).some((path) => /[{}]/.test(path))) continue;
    // a list of files needs every one of them, a glob needs one match
    for (const part of isGlob(word) ? [word] : expandBraces(word)) {
      if (PLACEHOLDER.test(part) || part.includes("://")) continue;
      let name = part.replace(/^--?[\w-]+=/, "").replace(/^["'(]+/, "").replace(/["',;:]+$/, "").replace(/#.*$/, "").replace(/:\d+(?:[-:,]\d+)*$/, "").replace(/(?<=\w)\.$/, "");
      name = withSlash(name, config).replace(MEMBER, "$1");
      if (!name.includes("(")) name = name.replace(/\)+$/, "");
      if (!PATH_TEXT.test(name) || /^[-~@]/.test(name) || ENDING.test(name)) continue;
      if (name.startsWith("/")) { // `/activity` is a route, `/docs/x.md` a file here
        if (!FILE.test(name) || !tree.top.has(name.split("/")[1])) continue;
        name = name.slice(1);
      }
      name = name.replace(/\/+$/, "");
      if (!name.includes("/")) {
        if (BARE_FILE.test(name)) found.push({ name, path: name });
        continue;
      }
      const other = qualified(name, from, tree, config);
      if (other) {
        if (other.path) found.push({ name, ...(other.repository === config.repository ? {} : { repository: other.repository }), path: other.path });
        continue;
      }
      // without a file ending only a path below a folder that exists here is one: the rest is `origin/master`, `n/a`, an import
      const first = name.replace(/^(?:\.\/)+/, "").split("/")[0];
      if (FILE.test(name) || tree.top.has(first)) found.push({ name, path: name });
    }
  }
  return found;
}

const isText = (value) => typeof value === "string" && value.trim() === value && value !== "" && !/[\u0000-\u001f\u007f]/.test(value);

/** Fails closed: an unknown key, a missing reason or a repeated entry is an error. */
export function validateConfig(config) {
  const fail = (message) => { throw new DocsReferencesError(`${CONFIG_PATH}: ${message}`); };
  const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const keys = (value, allowed, where) => {
    if (!isRecord(value)) fail(`${where} must be an object`);
    for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${where} has the unknown key ${JSON.stringify(key)}`);
  };
  const list = (value, where) => (Array.isArray(value) ? value : fail(`${where} must be a list`));
  const unique = (values, where) => { if (new Set(values).size !== values.length) fail(`${where} repeats an entry`); };
  keys(config, ["repository", "archives", "otherRepositories", "adopters", "exceptions"], "the config");
  if (!isText(config.repository) || !REPOSITORY.test(config.repository)) fail("repository must be owner/name");
  const otherRepository = (value, where) => {
    if (!isText(value) || !REPOSITORY.test(value)) fail(`${where}: repository must be owner/name`);
    // the token of the daily run is never used outside the organization
    if (value.split("/")[0] !== config.repository.split("/")[0]) fail(`${where}: the repository must have the same owner as ${config.repository}`);
    if (value.toLowerCase() === config.repository.toLowerCase()) fail(`${where}: is this repository`);
    return value;
  };
  const archives = list(config.archives ?? [], "archives");
  if (!archives.every(isText)) fail("archives must hold path patterns");
  if (archives.some((glob) => !/[^*?/]/.test(glob.split("/")[0]))) fail("an archive pattern must start with a folder or file name");
  unique(archives, "archives");
  const otherRepositories = list(config.otherRepositories ?? [], "otherRepositories").map((entry, index) => {
    const where = `otherRepositories[${index}]`;
    keys(entry, ["repository", "names"], where);
    otherRepository(entry.repository, where);
    const names = list(entry.names, `${where}.names`);
    if (names.length === 0 || !names.every(isText)) fail(`${where}.names must hold names`);
    if (names.some((name) => name.startsWith("/") || name.split("/").includes(".."))) fail(`${where}.names must be paths inside that repository`);
    unique(names, `${where}.names`);
    return { repository: entry.repository, names: [...names] };
  });
  unique(otherRepositories.map(({ repository }) => repository.toLowerCase()), "otherRepositories");
  const adopters = list(config.adopters ?? [], "adopters").map((name, index) => otherRepository(name, `adopters[${index}]`));
  unique(adopters.map((name) => name.toLowerCase()), "adopters");
  const exceptions = list(config.exceptions ?? [], "exceptions").map((entry, index) => {
    const where = `exceptions[${index}]`;
    keys(entry, ["document", "name", "reason"], where);
    for (const key of ["document", "name", "reason"]) if (!isText(entry[key])) fail(`${where}: ${key} must be a non-empty text`);
    return { ...entry };
  });
  unique(exceptions.map(({ document, name }) => `${document}\n${name}`), "exceptions");
  return { repository: config.repository, archives: [...ARCHIVES, ...archives], otherRepositories, adopters, exceptions };
}

/** The script names of the root package and of its workspaces, by package name and folder. `read` gives a file's text. */
async function packageScripts(tree, read) {
  const packages = [];
  const add = async (file) => {
    let value;
    try { value = JSON.parse(await read(file)); } catch (error) {
      if (error instanceof DocsReferencesError) throw error;
      throw new DocsReferencesError(`${file} is not readable JSON`);
    }
    packages.push({ keys: [value?.name, posix.dirname(file)], scripts: Object.keys(value?.scripts ?? {}) });
    return value;
  };
  if (!tree.paths.has("package.json")) return packages;
  const { workspaces } = await add("package.json") ?? {};
  const patterns = (Array.isArray(workspaces) ? workspaces : workspaces?.packages ?? []).filter((entry) => typeof entry === "string").map((entry) => globPattern(posix.join(entry, "package.json")));
  for (const file of tree.files) if (file !== "package.json" && patterns.some((pattern) => pattern.test(file))) await add(file);
  return packages;
}

function hasScript(packages, script, workspace) {
  const chosen = packages.filter(({ keys }) => keys.includes(workspace?.replace(/^\.\/|\/$/g, "")));
  const names = (chosen.length ? chosen : packages).flatMap(({ scripts }) => scripts);
  return isGlob(script) ? names.some((name) => globPattern(script).test(name)) : names.includes(script);
}

/**
 * Compares the names of all documents with the repository. `documents`: `{ path, text }`; `ignored(paths)`: those of the
 * paths that .gitignore names, i.e. files that a build or a local run creates.
 */
export function findProblems({ tree, documents, packages = [], config, ignored = () => new Set() }) {
  const problems = [];
  const open = [];
  for (const { path: document, text } of documents) {
    const from = posix.dirname(document);
    const { codes, unclosed } = readDocument(text);
    if (unclosed) problems.push({ document, line: unclosed.line, text: `this ${unclosed.what} is not closed, so the rest of the document is not checked` });
    for (const { line, text: code, link } of codes) {
      if (link && /^[a-z][a-z+.-]*:/i.test(link)) continue; // the link says where the file is
      const at = (action) => {
        try { return action(); } catch (error) {
          throw error instanceof DocsReferencesError ? new DocsReferencesError(`${document}:${line}: ${error.message}`) : error;
        }
      };
      for (const reference of at(() => namesIn(code, { from, tree, config }))) {
        if (link && reference.path && posix.basename(link.replace(/[#?].*$/, "")) === posix.basename(reference.path)) continue; // a link check covers it
        const found = at(() => (reference.script ? hasScript(packages, reference.script, reference.workspace) : !reference.repository && tree.has(reference.path, from)));
        if (!found) open.push({ document, line, from, ...reference });
      }
    }
  }
  const inside = ({ path, from }) => [posix.normalize(path), posix.join(from, path)].filter((candidate) => !candidate.startsWith(".."));
  const generated = ignored([...new Set(open.filter(({ path, repository }) => path?.includes("/") && !repository && !isGlob(path)).flatMap(inside))]);
  const used = new Set();
  for (const reference of open) {
    const { document, line, name, path, script, repository } = reference;
    if (path && !repository && inside(reference).some((candidate) => generated.has(candidate))) continue;
    const other = config.otherRepositories.find((entry) => (!repository || entry.repository === repository) && entry.names.includes(script ? name : path));
    const exception = config.exceptions.find((entry) => entry.document === document && entry.name === name);
    if (other) used.add(`${other.repository} ${script ? name : path}`);
    else if (exception) used.add(exception);
    else {
      problems.push({ document, line, name, text: script ? "no such npm script" : repository ? `a file of ${repository} that ${CONFIG_PATH} does not list` : "no such file or folder" });
    }
  }
  for (const { repository, names } of config.otherRepositories) for (const name of names) {
    if (!used.has(`${repository} ${name}`)) problems.push({ document: CONFIG_PATH, name, text: `stale: no document needs this name of ${repository}` });
  }
  for (const exception of config.exceptions) {
    if (!used.has(exception)) problems.push({ document: CONFIG_PATH, name: exception.name, text: `stale: ${exception.document} does not need this exception` });
  }
  return problems;
}

function git(root, args, { input, statuses = [0] } = {}) {
  const { status, stdout } = spawnSync("git", ["-C", root, ...args], { input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (!statuses.includes(status)) throw new DocsReferencesError(`git ${args.find((arg) => /^[a-z-]+$/.test(arg) && !arg.startsWith("-"))} failed in the checkout`);
  return stdout.split("\0");
}

export function readConfig(root) {
  const [entry] = git(root, ["ls-files", "-s", "-z", "--", CONFIG_PATH]);
  if (!entry) throw new DocsReferencesError(`${CONFIG_PATH} is missing or not tracked`);
  if (entry.startsWith("120000")) throw new DocsReferencesError(`${CONFIG_PATH} is a symbolic link`);
  let config;
  try { config = JSON.parse(readFileSync(join(root, CONFIG_PATH), "utf8")); } catch { throw new DocsReferencesError(`${CONFIG_PATH} is not readable JSON`); }
  return validateConfig(config);
}

/** The pull request check of the checkout at `root`: `{ documents, problems }`. */
export async function check(root, config = readConfig(root)) {
  const deleted = new Set(git(root, ["ls-files", "-z", "--deleted"]));
  const entries = git(root, ["ls-files", "-s", "-z"]).filter(Boolean).map((entry) => ({ mode: entry.slice(0, 6), path: entry.slice(entry.indexOf("\t") + 1) })).filter(({ path }) => !deleted.has(path));
  const links = entries.filter(({ mode }) => mode === "120000").map(({ path }) => path);
  const regular = new Set(entries.filter(({ mode }) => mode.startsWith("100")).map(({ path }) => path)); // a link could lead outside the checkout
  const tree = new Tree([...new Set(entries.map(({ path }) => path))]);
  const read = (path) => {
    if (!regular.has(path)) throw new DocsReferencesError(`${path} is not a regular file`);
    return readFileSync(join(root, path), "utf8");
  };
  const archives = config.archives.map(globPattern);
  const documents = [...regular].filter((path) => path.endsWith(".md") && !archives.some((pattern) => pattern.test(path))).map((path) => ({ path, text: read(path) }));
  if (documents.length === 0) throw new DocsReferencesError("no tracked document to check");
  const ignored = (paths) => {
    const input = paths.filter((path) => !links.some((link) => path.startsWith(`${link}/`)));
    if (input.length === 0) return new Set();
    // `path/` as well: a pattern like `dist/` matches folders only, and the folder is usually absent
    // only the .gitignore files of the checkout count, not the settings of this machine
    const fields = git(root, ["-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-v", "-z", "--stdin"], { input: input.flatMap((path) => [path, `${path}/`]).join("\0"), statuses: [0, 1] });
    const found = new Set();
    for (let at = 0; at + 3 < fields.length; at += 4) if (posix.basename(fields[at]) === ".gitignore" && !fields[at + 2].startsWith("!")) found.add(fields[at + 3].replace(/\/$/, ""));
    return found;
  };
  return { documents: documents.length, problems: findProblems({ tree, documents, packages: await packageScripts(tree, read), config, ignored }) };
}

/** What a failed read may say in a public log: the status or the network error code. */
function readFailure(error) {
  const message = String(error?.message);
  return / -> (\d{3})\b/.exec(message)?.[1].replace(/^/, "HTTP ") ?? /fetch failed \([A-Z_]+\)/.exec(message)?.[0] ?? "unreadable answer";
}

/** Reads one repository on its default branch; a failure names the repository and `what`, never the answer. */
function remote(client, repository) {
  const get = async (what, path) => {
    try { return await client.request(`/repos/${repository}/${path}`); } catch (error) {
      throw new DocsReferencesError(`${repository}: cannot read the ${what} (${readFailure(error)})`);
    }
  };
  const file = async (what, path) => {
    const content = (await get(what, `contents/${path.split("/").map(encodeURIComponent).join("/")}`))?.content;
    if (typeof content !== "string") throw new DocsReferencesError(`${repository}: ${path} is unreadable`);
    return Buffer.from(content, "base64").toString("utf8");
  };
  return { get, file };
}

async function remoteTree({ get }, repository) {
  const answer = await get("file tree", "git/trees/HEAD?recursive=1");
  if (answer?.truncated !== false) throw new DocsReferencesError(`${repository}: the file tree is truncated or incomplete, nothing was compared`);
  if (!Array.isArray(answer.tree) || answer.tree.length === 0 || !answer.tree.every((item) => typeof item?.path === "string")) throw new DocsReferencesError(`${repository}: the file tree is unreadable`);
  return new Tree(answer.tree.filter(({ type }) => type !== "tree").map(({ path }) => path));
}

/** The config of an adopter. It may be private, so an error does not say what is wrong in it: `check` there does. */
async function adopterConfig(client, adopter) {
  const text = await remote(client, adopter).file("config", CONFIG_PATH);
  const fail = (message) => { throw new DocsReferencesError(`${adopter}: ${CONFIG_PATH} ${message}`); };
  let config;
  try { config = JSON.parse(text); } catch { fail("is not readable JSON"); }
  try { config = validateConfig(config); } catch { fail("is invalid"); }
  if (config.repository !== adopter) fail("is the config of another repository");
  return config;
}

/** The daily check: every name that this config or one of an adopter lists for another repository still exists on its default branch. */
export async function daily(config, client, log = () => {}) {
  if (config.otherRepositories.length === 0) throw new DocsReferencesError(`${CONFIG_PATH} lists no name of another repository, nothing was compared`);
  const problems = [];
  const read = new Map(); // each repository is read once
  let names = 0;
  const compare = async ({ otherRepositories }, document) => {
    for (const entry of otherRepositories) {
      const key = entry.repository.toLowerCase();
      const source = remote(client, entry.repository);
      let repository;
      try {
        if (!read.has(key)) read.set(key, { tree: await remoteTree(source, entry.repository) });
        repository = read.get(key);
        if (entry.names.some((name) => name.startsWith("npm run "))) repository.packages ??= await packageScripts(repository.tree, (file) => source.file("package.json", file));
      } catch (error) {
        if (!(error instanceof DocsReferencesError)) throw error;
        const named = error.message.startsWith(`${entry.repository}: `) ? error.message : `${entry.repository}: ${error.message}`;
        throw new DocsReferencesError(`${named}, listed by ${document}`);
      }
      for (const name of entry.names) {
        names += 1;
        const script = /^npm run (.+)$/.exec(name)?.[1];
        if (!(script ? hasScript(repository.packages, script) : repository.tree.has(name))) problems.push({ document, name, text: `gone from ${entry.repository}` });
      }
    }
  };
  await compare(config, CONFIG_PATH);
  for (const adopter of config.adopters) {
    const before = names;
    await compare(await adopterConfig(client, adopter), `${adopter}/${CONFIG_PATH}`);
    log(`Document references: ${adopter} lists ${names - before} names of other repositories.`);
  }
  return { names, repositories: read.size, problems };
}

// A runner reads `::error::` at the start of a line and `##[error]` as commands; a document name may hold both.
const oneLine = (text) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?").replaceAll("##[", "##?[");
export const problemLine = ({ document, line, name, text }) => oneLine(`problem: ${document}${line ? `:${line}` : ""}: ${name ? `\`${name}\`: ` : ""}${text}`);

export async function main(argv = process.argv.slice(2), { env = process.env, log = console.log, client } = {}) {
  let parsed;
  try { parsed = parseArgs({ args: argv, allowPositionals: true, options: { root: { type: "string", default: "." } } }); } catch { /* usage below */ }
  const mode = parsed?.positionals.length === 1 && parsed.positionals[0];
  try {
    if (mode !== "check" && mode !== "daily") throw new DocsReferencesError("usage: docs-references.mjs check|daily [--root <checkout>]");
    const root = resolve(parsed.values.root);
    const config = readConfig(root);
    let result;
    if (mode === "check") result = await check(root, config);
    else {
      if (!client && !env.GITHUB_TOKEN) throw new DocsReferencesError("GITHUB_TOKEN is missing: the names of other repositories were not compared");
      result = await daily(config, client ?? new GitHubClient(env.GITHUB_TOKEN), log);
    }
    for (const problem of result.problems) log(problemLine(problem));
    const scope = mode === "check" ? `${result.documents} documents` : `${result.names} names of ${result.repositories} other repositories`;
    log(`Document references: ${scope}, ${result.problems.length} problem(s).`);
    return result.problems.length === 0 ? 0 : 1;
  } catch (error) {
    // an unexpected error may quote a file or an answer
    log(`Document references: not checked: ${error instanceof DocsReferencesError ? oneLine(error.message) : `unexpected ${error?.name ?? "error"}`}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main();
