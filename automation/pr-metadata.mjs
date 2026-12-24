import process from "node:process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { GitHubClient } from "./github-metadata.mjs";
import { preflightPr } from "./issue-admission-pr.mjs";
import { readAdmission, assertFreshReceipt } from "./issue-admission.mjs";
import { reconcileDevelopmentLink, readTaskIdentityMarker, REFERENCE_LIMIT_SKIPPED } from "./development-link.mjs";
import { loadRegistry, requireRepositoryProfile } from "./registry.mjs";

const REPO = "ChipIn-one/chipin-frontend";
const ROOT = "/repos/" + REPO;
// Project number and the PR routes come from workflow-registry.yaml: implementation -> branches.integration,
// release integration -> promotion only while the record has a promotion branch (none on master, .github#216).
// `branches` options below exist for tests of another registry layout (the dev/main rollback profile).
const PROJECT = loadRegistry().project.number;
const FE_BRANCHES = Object.freeze({ ...requireRepositoryProfile(REPO).branches });
const CATEGORIES = { implementation: "pr:implementation", release: "pr:release" };
const FULL_REF = /^ChipIn-one\/chipin-frontend#([1-9]\d*)$/u;
const PR_NATIVE_QUERY = 'query PRNativeIdentity($number:Int!,$after:String){repository(owner:"ChipIn-one",name:"chipin-frontend"){nameWithOwner pullRequest(number:$number){number closingIssuesReferences(first:100,after:$after,userLinkedOnly:true){totalCount pageInfo{hasNextPage endCursor} nodes{id number repository{nameWithOwner}}}}}}';
// Issue #138: automated dependency PRs carry no Task identity by design. They are
// an explicit SKIP (successful run, nothing reconciled), never a BLOCK. The skip
// grants nothing: no pr:* label is written, and human-only merge policy is unchanged.
const DEPENDABOT_LOGIN = "dependabot[bot]";
const DEPENDABOT_BRANCH = /^dependabot\//u;
export function isDependabotPR(pr) {
  return pr?.user?.login === DEPENDABOT_LOGIN || DEPENDABOT_BRANCH.test(pr?.head?.ref ?? "");
}

export function classifyPR(pr, {integration, promotion}=FE_BRANCHES) {
  if (pr.base?.repo?.full_name !== REPO || pr.head?.repo?.full_name !== REPO) throw new Error("SCOPE: same-repo frontend PR only");
  if (pr.base.ref === integration && ![promotion, integration].includes(pr.head.ref)) return "implementation";
  if (promotion && pr.base.ref === promotion && pr.head.ref === integration) return "release";
  throw new Error("ROUTE: only implementation→"+integration+(promotion ? " and "+integration+"→"+promotion : ""));
}
export function implementationIdentity(body) {
  const identity = readTaskIdentityMarker(body);
  if (!identity || identity.repository !== REPO) throw new Error("IDENTITY: exactly one canonical frontend Task identity line required");
  return identity;
}
export function releaseReferences(body) {
  if (readTaskIdentityMarker(body)) throw new Error("RELEASE: release is not a single Task identity");
  const lines = String(body ?? "").split(/\r?\n/u);
  function field(name) {
    const hit = lines.filter(line => line.startsWith(name + ":"));
    if (hit.length !== 1) throw new Error("RELEASE: exactly one " + name + ": line required");
    const refs = hit[0].slice(name.length + 1).split(",").map(x=>x.trim());
    if (!refs.length || refs.some(x=>!FULL_REF.test(x)) || new Set(refs).size !== refs.length)
      throw new Error("RELEASE: invalid, ambiguous or duplicate " + name + " references");
    return refs.map(x=>Number(FULL_REF.exec(x)[1]));
  }
  return { prs:field("Included implementation PRs"), issues:field("Included Issues") };
}
export function bodyGaps(body) {
  return ["Summary","Tests","Version impact","Dependencies"].filter(
    key=>!new RegExp("^## "+key+"\\s*$","miu").test(String(body??""))
  ).map(key=>"BODY: missing ## "+key+" (preserve human edits; add manually)");
}
// chipin-frontend#635 / .github#268: the release QA Issue takes its steps from merged PR bodies, so an
// implementation PR that changes what a tester sees must carry QA steps. The UI-affecting path policy
// mirrors chipin-frontend scripts/release-qa/ui-paths.mjs and lives in pr-metadata.config.json.
const QA_SECTION = /^QA(?:\s*\([^)]*\))?$/iu;
const QA_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/u;
const NO_QA_STEP = /^(?:none|n\/a|no qa(?: needed)?)(?:\s*[.!]?|\s*(?:[(\u2014\u2013,:;-]|=>).*)$/iu;
const THEMATIC_BREAK = /^\s*(?:[-*_]\s*){3,}$/u;
const TEST_FILE = /\.test\.[^/]+$/u;
export function isUiAffectingPath(path, qa) {
  if (typeof path !== "string" || !path) return false;
  if (qa.files.includes(path)) return true;
  if (!qa.prefixes.some(prefix => path.startsWith(prefix))) return false;
  if (qa.excludePrefixes.some(prefix => path.startsWith(prefix))) return false;
  return !(qa.testFilePrefixes.some(prefix => path.startsWith(prefix)) && TEST_FILE.test(path));
}
const qaText = value => String(value).replace(/[<>]/gu, "").replace(/\s+/gu, " ").trim();
const itemText = text => text.replace(/^\[[ xX]\](?:\s+|$)/u, "").replace(/^QA:\s*/iu, "").trim();
// Body lines outside fenced code and HTML comments. An opening fence is reported as null: it ends a list item.
function* visibleLines(body) {
  let fence = null, comment = false;
  for (const raw of String(body ?? "").split("\n")) {
    const line = raw.replace(/\r$/u, "");
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/u.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    if (comment) { if (line.includes("-->")) comment = false; continue; }
    const open = /^\s*(`{3,}(?=[^`]*$)|~{3,})/u.exec(line)?.[1];
    if (open) { fence = open; yield null; continue; }
    if (/^\s*<!--/u.test(line)) { comment = !line.includes("-->"); continue; }
    yield line;
  }
}
// The QA steps the release QA Issue would list for this body. Same parse as chipin-frontend
// scripts/release-qa/core.mjs prQaSteps (without its display limits and dedupe, which never empty the
// list); keep the two in step.
export function qaSteps(body) {
  const items = [];
  let inSection = false, parent = null;
  for (const line of visibleLines(body)) {
    if (line === null) { parent = null; continue; }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/u.exec(line);
    if (heading) { if (heading[1].length <= 2) inSection = QA_SECTION.test(heading[2]); parent = null; continue; }
    if (!line.trim() || THEMATIC_BREAK.test(line)) { parent = null; continue; }
    const listed = QA_ITEM.exec(line);
    if (inSection) {
      if (listed && (!parent || listed[1].length <= parent.indent)) {
        parent = { indent: listed[1].length, text: itemText(listed[2]) };
        items.push(parent);
      } else if (parent) {
        const extra = itemText(listed ? listed[2] : line.trim());
        if (extra) parent.text = parent.text ? parent.text + "; " + extra : extra;
      }
      continue;
    }
    const qaLine = /^\s*-\s*\[[ xX]\]\s*QA:\s*(.+?)\s*$/u.exec(line);
    if (qaLine) items.push({ text: qaLine[1] });
  }
  const steps = [];
  for (const { text } of items) {
    if (!text || NO_QA_STEP.test(text)) continue;
    const at = text.indexOf("=>");
    const step = qaText(at < 0 ? text : text.slice(0, at));
    if (step) steps.push(step);
  }
  return steps;
}
export const hasQaSteps = body => qaSteps(body).length > 0;
export function qaGap(files, body, qa) {
  const ui = files.filter(path => isUiAffectingPath(path, qa));
  if (ui.length === 0 || hasQaSteps(body)) return null;
  const shown = ui.slice(0, 3).join(", ") + (ui.length > 3 ? ", +" + (ui.length - 3) + " more" : "");
  return "QA: PR changes UI-affecting paths (" + shown + ") but its body has no QA steps; add a ## QA"
    + " section with checklist steps a tester can follow (or - [ ] QA: <step> => <expected> lines)";
}
// Renamed files count under both names: moving a file out of apps/app/src/ still changes the shipped UI.
export async function prQaBlocker(client, pullUrl, body, qa) {
  const changed = await client.listAll(pullUrl + "/files");
  if (!Array.isArray(changed) || changed.length === 0 || changed.length >= 3000)
    throw new Error("QA: PR changed files are unreadable");
  const paths = changed.flatMap(file => [file?.filename, file?.previous_filename]).filter(path => typeof path === "string");
  return qaGap(paths, body, qa);
}
function assertQaPolicy(qa) {
  const strings = value => Array.isArray(value) && value.every(item => typeof item === "string" && item);
  if (!strings(qa?.prefixes) || !strings(qa.files) || !strings(qa.excludePrefixes) || !strings(qa.testFilePrefixes))
    throw new Error("CONFIG: qaPolicy needs prefixes, files, excludePrefixes and testFilePrefixes");
}
// .github#390: every implementation PR states its knowledge-base decision in one line
// (docs/workflow/roles/core.md, "Knowledge-base sync"). Only the form is checked, not the linked item.
const KB_MARKER = "Knowledge base:";
const KB_LINE = /^Knowledge base: (?:ChipIn-one\/chipin-knowledge-base#[1-9]\d*|not needed [\u2014-] (?<reason>\S.*))$/u;
const KB_FORMS = "use `Knowledge base: ChipIn-one/chipin-knowledge-base#<n>` or `Knowledge base: not needed \u2014 <reason>`";
const NO_REASON = /^(?:reason|none|n\/?a|tbd|todo|not needed)[\s.!]*$/iu;
const isReason = text => {
  const plain = text.replace(/<!--.*?(?:-->|$)|<[^>]*>/gu, "").trim();
  return /\p{L}/u.test(plain) && !NO_REASON.test(plain);
};
export function knowledgeBaseGap(body) {
  const lines = [...visibleLines(body)].map(line => line?.trim()).filter(line => line?.startsWith(KB_MARKER));
  if (lines.length === 0) return "BODY: missing " + KB_MARKER + " line on its own; " + KB_FORMS;
  if (lines.length > 1) return "BODY: " + lines.length + " " + KB_MARKER + " lines, exactly one is allowed; " + KB_FORMS;
  const match = KB_LINE.exec(lines[0]);
  if (match && (match.groups.reason === undefined || isReason(match.groups.reason))) return null;
  return "BODY: invalid " + KB_MARKER + " line; " + KB_FORMS + " with a real reason";
}
export function chooseOwner({manual=[],issue=[],approved=null,author=null,allowAuthor=false}) {
  if (manual.length) return null;
  // Multiple native Issue assignees are valid under #53. Use the explicitly
  // approved owner only if they really are among those assignees; never drop
  // or silently choose among other human owners.
  if (issue.length>1 && !(approved && issue.includes(approved)))
    throw new Error("OWNER_POLICY: multiple Issue assignees without a matching approved owner");
  const owner = issue.length>1 ? approved : (issue[0] ?? approved ?? (allowAuthor ? author : null));
  if (!owner) throw new Error("OWNER_POLICY: no Issue owner or approved repository/release owner; assign Issue or configure explicit owner");
  return owner;
}
export function chooseReviewer({manual=[],approved=[],author}) {
  if (manual.length) return null;
  // Single-maintainer policy: no fabricated reviewer or self-review. Human merges and
  // independent external code reviews remain separate from native GitHub approvals.
  if (approved.length===0) return null;
  if (approved.length!==1) throw new Error("REVIEWER_POLICY: configure at most one approved reviewer; no inference");
  if (approved[0]===author || !approved[0]) throw new Error("REVIEWER_POLICY: no self-review");
  return approved[0];
}
// A single-Issue implementation identity also forbids stale manual Development links
// to any other Issue (for example after a PR body edit).
export async function assertSingleNativeIssue(client,number,issueNumber,requireLinked=false) {
  let cursor=null,total=null;
  const seen=new Set();const nodes=[];
  do {
    const data=await client.graphql(PR_NATIVE_QUERY,{number,after:cursor});
    const root=data?.repository,pr=root?.pullRequest,refs=pr?.closingIssuesReferences;
    if (root?.nameWithOwner!==REPO || pr?.number!==number ||
        !Number.isInteger(refs?.totalCount) || !refs?.pageInfo || !Array.isArray(refs.nodes))
      throw new Error("NATIVE_IDENTITY: PR linked-Issue read is unavailable");
    if (total!==null && total!==refs.totalCount) throw new Error("NATIVE_IDENTITY: linked-Issue count changed during read");
    total=refs.totalCount;
    for (const node of refs.nodes) {
      if (!node?.id || !Number.isInteger(node.number) || node.repository?.nameWithOwner!==REPO || seen.has(node.id))
        throw new Error("NATIVE_IDENTITY: unreadable/duplicate linked Issue");
      seen.add(node.id);nodes.push(node);
    }
    if (refs.pageInfo.hasNextPage && (!refs.pageInfo.endCursor || cursor===refs.pageInfo.endCursor))
      throw new Error("NATIVE_IDENTITY: invalid linked-Issue pagination");
    cursor=refs.pageInfo.hasNextPage?refs.pageInfo.endCursor:null;
  } while(cursor);
  if (nodes.length!==total) throw new Error("NATIVE_IDENTITY: incomplete linked-Issue read-back");
  if (nodes.some(x=>x.number!==issueNumber) || nodes.length>1)
    throw new Error("NATIVE_IDENTITY: PR has a conflicting native linked Issue; single-Issue contract blocks reassignment");
  if (requireLinked && nodes.length!==1)
    throw new Error("NATIVE_IDENTITY: expected one native linked Issue on read-back");
  return nodes.length===1;
}

export async function verifyRelease(client,refs,{integration}=FE_BRANCHES) {
  const issues=[];
  for (const num of refs.prs) {
    const impl=await client.request(ROOT+"/pulls/"+num);
    if (!impl?.merged_at || impl.base?.ref!==integration) throw new Error("RELEASE: PR #"+num+" not merged into "+integration);
    const task=implementationIdentity(impl.body);
    // Release verification is read-only. It may NEVER add a missing native link
    // to an already-merged implementation PR (especially a terminal Issue).
    await assertSingleNativeIssue(client,num,task.issueNumber,true);
    issues.push(task.issueNumber);
  }
  if ([...new Set(issues)].sort((a,b)=>a-b).join(",")!==[...refs.issues].sort((a,b)=>a-b).join(","))
    throw new Error("RELEASE: listed Issue set does not match included PR identities");
}
export async function ensureCategory(client,prNumber,kind) {
  const label=CATEGORIES[kind];
  // Fetch every labels page: a conflicting category may be beyond GitHub's default 30.
  const current=await client.listAll(ROOT+"/issues/"+prNumber+"/labels");
  if (!Array.isArray(current)) throw new Error("LABEL: unreadable existing labels");
  const conflicting=CATEGORIES[kind==="release"?"implementation":"release"];
  if (current.some(x=>x.name===conflicting))
    throw new Error("LABEL_CONFLICT: existing manual PR category "+conflicting+" conflicts with "+label+"; no overwrite");
  if (!await client.request(ROOT+"/labels/"+encodeURIComponent(label),{allow404:true})) {
    await client.request(ROOT+"/labels",{method:"POST",body:{name:label,color:kind==="release"?"0366d6":"0e8a16",description:"ChipIn PR category"}});
  }
  if (!current.some(x=>x.name===label)) await client.request(ROOT+"/issues/"+prNumber+"/labels",{method:"POST",body:{labels:[label]}});
  const final=await client.listAll(ROOT+"/issues/"+prNumber+"/labels");
  if (!Array.isArray(final)||!final.some(x=>x.name===label)) throw new Error("LABEL: failed read-back");
  if (final.some(x=>x.name===conflicting)) throw new Error("LABEL_CONFLICT: contradictory category appeared during read-back");
}
async function assignable(client,login) {
  if (!/^[a-z\d][a-z\d-]{0,38}$/iu.test(login)) throw new Error("OWNER_POLICY: invalid login");
  await client.request(ROOT+"/assignees/"+login);
}
async function eligibleReviewer(client,login) {
  if (!/^[a-z\d][a-z\d-]{0,38}$/iu.test(login)) throw new Error("REVIEWER_POLICY: invalid login");
  const p=await client.request(ROOT+"/collaborators/"+login+"/permission");
  if (!["write","maintain","admin"].includes(p?.permission)) throw new Error("REVIEWER_POLICY: reviewer lacks write-or-higher collaborator eligibility");
}
// GitHub branch policy is the live authority for required checks, not a
// frontend-ci success discovered anywhere on the SHA. The producer must also
// be the expected GitHub Actions workflow, for this PR and this base revision.
// dev/main stay trusted until the rollback window of chipin-frontend#497 ends;
// canonical master trusts frontend-ci (.github#214).
const TRUSTED_CI = Object.freeze({
  dev: Object.freeze({ "frontend-ci": ".github/workflows/frontend-ci.yml" }),
  main: Object.freeze({ "main-ci": ".github/workflows/main-ci.yml" }),
  master: Object.freeze({ "frontend-ci": ".github/workflows/frontend-ci.yml" }),
});
const ACTIONS_APP_ID = 15368;
const RULES_PAGE = 100;

// Classic branch protection, as exposed by GET /branches/{branch} (readable
// without the admin-only /protection endpoint). A ruleset-only branch reports
// protected=true with empty checks/contexts here, so an empty classic list is
// valid; the combined list is checked for emptiness below.
async function classicRequiredChecks(client, branch) {
  const base = await client.request(ROOT + "/branches/" + encodeURIComponent(branch));
  const protection = base?.protection?.required_status_checks;
  const checks = protection?.checks;
  const contexts = protection?.contexts;
  // name guards a renamed-branch redirect (GET /branches/master answers for main).
  if (base?.name !== branch || base.protected !== true || !Array.isArray(checks) || !Array.isArray(contexts))
    throw new Error("REVIEW_CI: target-branch required status-check policy unreadable");
  if (contexts.length !== checks.length ||
      contexts.some(name => !checks.some(item => item.context === name)))
    throw new Error("REVIEW_CI: inconsistent target-branch check policy");
  return checks.map(x => ({context: x?.context, app_id: x?.app_id}));
}

// Active repository/org rulesets, as GET /rules/branches/{branch} returns them:
// [{type:"required_status_checks",parameters:{required_status_checks:
//   [{context,integration_id}],...},ruleset_id,...}, ...].
// Only required_status_checks rules are verified here. Rule types that also gate
// a merge on CI results but are not verified by this gate (required workflows,
// code scanning) fail closed; other rule types (deletion, pull_request, ...) are
// not CI results and are ignored.
const UNVERIFIED_CI_RULES = new Set(["workflows", "code_scanning"]);
async function rulesetRequiredChecks(client, branch) {
  const rules = await client.request(ROOT + "/rules/branches/" + encodeURIComponent(branch) + "?per_page=" + RULES_PAGE);
  if (!Array.isArray(rules) || rules.length >= RULES_PAGE || rules.some(rule => typeof rule?.type !== "string"))
    throw new Error("REVIEW_CI: target-branch ruleset policy unreadable or incomplete");
  const unverified = rules.find(rule => UNVERIFIED_CI_RULES.has(rule.type));
  if (unverified)
    throw new Error("REVIEW_CI: target-branch ruleset rule '" + unverified.type + "' gates merge but is not verified by this gate");
  const checks = [];
  for (const rule of rules.filter(rule => rule.type === "required_status_checks")) {
    const listed = rule.parameters?.required_status_checks;
    if (!Array.isArray(listed) || listed.length === 0 ||
        listed.some(item => typeof item?.context !== "string" || item.context === ""))
      throw new Error("REVIEW_CI: target-branch ruleset required checks unreadable");
    for (const item of listed) checks.push({context: item.context, app_id: item.integration_id});
  }
  return checks;
}

export async function requiredShaCIGreen(client, pr) {
  const sha = pr?.head?.sha;
  const branch = pr?.base?.ref;
  const workflows = Object.hasOwn(TRUSTED_CI, branch ?? "") ? TRUSTED_CI[branch] : null;
  if (!/^[0-9a-f]{40}$/iu.test(sha || "") || !workflows)
    throw new Error("REVIEW_CI: unsupported target branch or invalid current head SHA");

  // GitHub enforces classic protection and rulesets together: read both.
  // Identical {context, app_id} pairs from several sources are one requirement;
  // the same context with a different producer is ambiguous.
  const checks = [];
  for (const item of [
    ...await classicRequiredChecks(client, branch),
    ...await rulesetRequiredChecks(client, branch),
  ]) {
    const same = checks.find(x => x.context === item.context);
    if (!same) checks.push(item);
    else if (same.app_id !== item.app_id)
      throw new Error("REVIEW_CI: ambiguous target-branch required checks");
  }
  if (checks.length === 0)
    throw new Error("REVIEW_CI: target-branch required status-check policy unreadable");
  if (checks.some(x => !Object.hasOwn(workflows, x.context) || x.app_id !== ACTIONS_APP_ID))
    throw new Error("REVIEW_CI: unapproved required check or producer for " + branch);

  const found = await client.request(ROOT + "/commits/" + sha + "/check-runs?per_page=100&filter=latest");
  if (!Number.isInteger(found?.total_count) || !Array.isArray(found.check_runs) ||
      found.total_count !== found.check_runs.length || found.check_runs.length > 100)
    throw new Error("REVIEW_CI: current-SHA latest check runs unreadable or incomplete");

  const blockers = [];
  for (const {context, app_id} of checks) {
    const matching = found.check_runs.filter(x => x.name === context && x.app?.id === app_id);
    if (matching.length !== 1) {
      blockers.push(context + ": missing or ambiguous trusted latest check");
      continue;
    }
    const check = matching[0];
    if (check.head_sha !== sha || check.status !== "completed" || check.conclusion !== "success") {
      blockers.push(context + ": current-head check is not successful");
      continue;
    }
    if (check.app?.slug !== "github-actions" || !Number.isSafeInteger(check.id)) {
      blockers.push(context + ": untrusted check-run producer");
      continue;
    }
    const match = /^https:\/\/github\.com\/ChipIn-one\/chipin-frontend\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)$/u.exec(check.details_url || "");
    if (!match || Number(match[2]) !== check.id) {
      blockers.push(context + ": untrusted workflow job URL");
      continue;
    }
    const run = await client.request(ROOT + "/actions/runs/" + match[1]);
    const linked = run?.pull_requests?.some(p =>
      p.number === pr.number && p.head?.sha === sha && p.head?.ref === pr.head.ref &&
      p.base?.ref === branch && (!pr.base.sha || p.base?.sha === pr.base.sha));
    if (run?.id !== Number(match[1]) || run?.repository?.full_name !== REPO ||
        run?.path !== workflows[context] || run?.event !== "pull_request" ||
        run?.head_sha !== sha || run?.head_branch !== pr.head.ref ||
        run?.status !== "completed" || run?.conclusion !== "success" || !linked)
      blockers.push(context + ": stale, untrusted or wrong-PR workflow run");
  }
  return {ok: blockers.length === 0, blockers, branch, headSha: sha,
    required: checks.map(x => x.context)};
}
// Nothing is written once the PR is seen closed: checked on the first and last PR read and before owner and
// reviewer writes. The PR_DRIFT check, admission and the Development linker check the state themselves.
const assertNotClosed=pr=>{if (pr?.state==="closed") throw new Error("PR: not open");};
export async function reconcilePR(client,policy,number,expectedSha,{admissionClient,admissionConfig,admit=preflightPr,branches=FE_BRANCHES,readAdmission:readLiveAdmission,developmentLinkNotices=[]}={}) {
  if (policy?.repository!==REPO || policy.project!==PROJECT || policy.ownerPolicy?.allowIssueOwner!==true
      || !Array.isArray(policy.reviewerPolicy?.implementation) || !Array.isArray(policy.reviewerPolicy?.release))
    throw new Error("CONFIG: explicit FE Project #5, owner and reviewer policy required");
  if (policy.qaPolicy!==undefined) assertQaPolicy(policy.qaPolicy);
  const n=Number(number);
  if (!Number.isSafeInteger(n)||n<=0) throw new Error("PR: invalid PR number");
  const url=ROOT+"/pulls/"+n;
  const pr=await client.request(url);
  if (pr?.number!==n) throw new Error("PR: unreadable");
  // Before the SHA gate: a rebased dependabot PR must not turn into a SHA failure either.
  if (isDependabotPR(pr)) {
    return {number:n,kind:"dependabot",status:"SKIPPED",headSha:pr.head?.sha??null,
      reason:"dependabot PR (author "+(pr.user?.login??"?")+", head "+(pr.head?.ref??"?")+
        "): no Task identity contract; admission, Development link, labels, owner, reviewer and Project untouched",
      taskIdentity:null,project:null,blockers:[],issueStateUnchanged:true};
  }
  assertNotClosed(pr);
  if (pr.state!=="open" || !pr.node_id || !pr.head?.sha) throw new Error("PR: unreadable");
  if (!expectedSha || pr.head.sha!==expectedSha) throw new Error("SHA: event head no longer matches PR");
  const kind=classifyPR(pr,branches);
  // Org #53 is the canonical authority; PR metadata is never an alternative
  // intake writer, and must not mutate Development/PR metadata without admission.
  if (!admissionClient || !admissionConfig) throw new Error("ADMISSION: read-only org credential and canonical config required");
  const admitted=await admit({
    client:admissionClient,config:admissionConfig,repository:REPO,
    number:n,expectedHeadSha:expectedSha
  });
  const blockers=bodyGaps(pr.body);
  let issue=null,taskIdentity=null,developmentLink=null;
  if (kind==="implementation") {
    const identity=implementationIdentity(pr.body);
    await assertSingleNativeIssue(client,n,identity.issueNumber);
    const receipt=admitted.receipts[0];
    const native=await reconcileDevelopmentLink(client,{
      repository:REPO,pullRequestNumber:n,expectedHeadSha:expectedSha,
      admission:{client:admissionClient,config:admissionConfig,
        expectedRevision:receipt.revision,selectedOwner:"syllik",
        ...(readLiveAdmission?{read:readLiveAdmission}:{})}
    });
    // GitHub's per-Issue manual reference limit is the only accepted reason for a missing link:
    // the PR still must carry no conflicting native link, and its Task identity line stays the
    // PR -> Issue mapping (release notes read it; completion does not, see pr-metadata.md).
    const limitSkipped=native.result===REFERENCE_LIMIT_SKIPPED && native.issueNumber===identity.issueNumber;
    await assertSingleNativeIssue(client,n,identity.issueNumber,!limitSkipped);
    developmentLinkNotices.length=0; // the caller keeps the list across attempts: only the newest link result counts
    if (limitSkipped) {
      developmentLink={status:REFERENCE_LIMIT_SKIPPED,issue:identity.canonical};
      developmentLinkNotices.push("Native Development link skipped: GitHub's manual reference limit is reached on "+identity.canonical+
        "; PR #"+n+" maps to it through its Task identity line only. "+native.detail);
    } else if (!native.readBackConfirmed || native.issueNumber!==identity.issueNumber) throw new Error("NATIVE_LINK: missing exact userLinkedOnly read-back");
    else developmentLink={status:native.result,issue:identity.canonical};
    issue=await client.request(ROOT+"/issues/"+identity.issueNumber);
    if (issue?.number!==identity.issueNumber || issue.pull_request) throw new Error("IDENTITY: target is not an Issue");
    taskIdentity=identity.canonical;
    const kbGap=knowledgeBaseGap(pr.body);
    if (kbGap) blockers.push(kbGap);
    if (policy.qaPolicy) {
      const gap=await prQaBlocker(client,url,pr.body,policy.qaPolicy);
      if (gap) blockers.push(gap);
    }
  } else {
    await verifyRelease(client,releaseReferences(pr.body),branches);
  }
  const fresh=await client.request(url);
  if (fresh.head?.sha!==pr.head.sha || fresh.head?.ref!==pr.head.ref ||
      fresh.base?.sha!==pr.base?.sha || fresh.base?.ref!==pr.base.ref ||
      fresh.body!==pr.body || fresh.state!=="open") throw new Error("PR_DRIFT: metadata changed mid-run");
  // Native linking may update the Issue revision. Before PR metadata mutation,
  // require a NEW current Issue/Project admission and PR identity read-back.
  await admit({client:admissionClient,config:admissionConfig,
    repository:REPO,number:n,expectedHeadSha:expectedSha});
  await ensureCategory(client,n,kind);
  // Project #5 holds Issues only (.github#157): a PR is never added as a Project item.
  // The PR shows in its Issue's Development section; FE GITHUB_TOKEN has no Project credential.
  const project={status:"issues-only",number:5};
  const prIssue=await client.request(ROOT+"/issues/"+n);
  assertNotClosed(prIssue);
  const currentOwners=(prIssue.assignees??[]).map(x=>x.login);
  const issueOwners=issue?(issue.assignees??[]).map(x=>x.login):[];
  try {
    const selected=chooseOwner({manual:currentOwners,issue:issueOwners,
      approved:kind==="release"?policy.ownerPolicy.releaseOwner:policy.ownerPolicy.implementationOwner,
      author:pr.user?.login,allowAuthor:policy.ownerPolicy.allowAuthorFallback===true});
    if (selected) {
      await assignable(client,selected);
      await client.request(ROOT+"/issues/"+n+"/assignees",{method:"POST",body:{assignees:[selected]}});
      if (!(await client.request(ROOT+"/issues/"+n)).assignees?.some(x=>x.login===selected)) throw new Error("OWNER_READ_BACK: missing");
    }
  } catch (e) {blockers.push(e.message);}
  const live=await client.request(url);
  assertNotClosed(live);
  const reviewers=live.requested_reviewers??[],teams=live.requested_teams??[];
  try {
    const selected=chooseReviewer({manual:[...reviewers.map(x=>x.login),...teams.map(x=>x.slug)],
      approved:policy.reviewerPolicy[kind],author:pr.user?.login});
    if (selected) {
      const ci=await requiredShaCIGreen(client,pr);
      if (!ci.ok) {
        blockers.push("REVIEW_CI: required target-branch checks not green on current head " +
          pr.head.sha + ": " + ci.blockers.join("; ") + "; request deferred");
      } else {
        const prior=await client.listAll(ROOT+"/pulls/"+n+"/reviews");
        if (!Array.isArray(prior)) throw new Error("REVIEW_POLICY: review history unreadable");
        const alreadyReviewed=prior.some(x=>x.user?.login===selected && x.commit_id===pr.head.sha
          && ["APPROVED","CHANGES_REQUESTED","COMMENTED"].includes(x.state));
        if (!alreadyReviewed) {
          await eligibleReviewer(client,selected);
          await client.request(ROOT+"/pulls/"+n+"/requested_reviewers",{method:"POST",body:{reviewers:[selected]}});
          if (!(await client.request(url)).requested_reviewers?.some(x=>x.login===selected)) throw new Error("REVIEW_READ_BACK: missing");
        }
      }
    }
  } catch(e) {blockers.push(e.message);}
  const last=await client.request(url);
  assertNotClosed(last);
  if (last.head?.sha!==pr.head.sha) throw new Error("SHA: PR changed before receipt");
  // No Project GraphQL calls: PRs are not Project #5 items.
  if (issue) {
    const afterIssue=await client.request(ROOT+"/issues/"+issue.number);
    if (afterIssue.state!==issue.state || afterIssue.state_reason!==issue.state_reason)
      throw new Error("ISSUE_STATE: changed during reconciliation; task completion is exclusively Issue-owned");
  }
  return {number:n,kind,headSha:pr.head.sha,taskIdentity,project,blockers,issueStateUnchanged:true,
    ...(developmentLink?{developmentLink}:{}),...(developmentLinkNotices.length?{developmentLinkNotices}:{})};
}
// .github#278: bounded retry of the whole reconcilePR call, and runs overtaken by a newer head or a closed PR.
// reconcilePR re-reads everything on each call and its writes are idempotent (link guarded by
// read-back, labels/assignees/reviewers are additive and skipped once present), so a retry
// is a fresh run. Only races and transient transport failures are retried; real blockers,
// policy, identity and permission errors fail on the first attempt.
export const RETRY_DELAYS_MS=Object.freeze([2000,5000]);
export const MAX_ATTEMPTS=RETRY_DELAYS_MS.length+1;
export const RETRY_AFTER_CAP_MS=30_000;
export const REQUEST_TIMEOUT_MS=30_000;
// No new attempt starts when elapsed time plus its wait would pass this budget (job timeout: 10 min).
export const RETRY_BUDGET_MS=6*60_000;
const HEX_SHA=/^[0-9a-f]{40}$/u;
// Never retried, even when a wrapped cause looks transient: the reconciler's own fail-closed codes.
const HARD_PREFIX=/^(?:CONFIG|IDENTITY|NATIVE_LINK|NATIVE_IDENTITY|ISSUE_STATE|SCOPE|ROUTE|RELEASE|LABEL_CONFLICT|OWNER_POLICY|REVIEWER_POLICY|PR|SHA|ADMISSION|QA):/u;
// GitHubClient errors: REST "METHOD path -> STATUS: body", GraphQL HTTP "GraphQL -> STATUS: body",
// GraphQL payload errors as their joined messages only (no type field survives).
const TRANSIENT_TEXT=/\bfetch failed\b|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|UND_ERR_[A-Z_]+)\b|\b(?:AbortError|TimeoutError)\b|\bsocket hang up\b|operation was aborted due to timeout|-> (?:500|502|503|504|429)(?::|$|\s)|-> 403: [^\n]*secondary rate limit|Something went wrong while executing your query|\bRATE_LIMITED\b/iu;
const RATE_LIMIT_TEXT=/-> 429(?::|$|\s)|-> 403: [^\n]*secondary rate limit|\bRATE_LIMITED\b|secondary rate limit/iu;
// A GraphQL payload rate-limit error carries no HTTP status; a REST 403 primary limit does and stays non-retryable.
const graphqlRateLimited=text=>/API rate limit (?:already )?exceeded/iu.test(text) && !/-> \d{3}\b/u.test(text);
const transientText=text=>TRANSIENT_TEXT.test(text) || graphqlRateLimited(text);
const TRANSIENT_CODES=new Set(["ECONNRESET","ETIMEDOUT","EAI_AGAIN","ECONNREFUSED","TRANSPORT_ERROR"]);
// Admission blockers surface as "<owner/repo#n> BLOCKED: a; b; c" (issue-admission-pr.mjs preflightPr).
const ADMISSION_BLOCKED=/^[\w.-]+\/[\w.-]+#\d+ BLOCKED: (.*)$/su;
function transientError(error) {
  const code=error?.code??error?.cause?.code;
  if (typeof code==="string" && (TRANSIENT_CODES.has(code) || code.startsWith("UND_ERR_"))) return true;
  if (error?.name==="AbortError" || error?.name==="TimeoutError") return true;
  return transientText(String(error?.message??""));
}
export function isRetryableError(error) {
  const message=String(error?.message??"");
  if (HARD_PREFIX.test(message)) return false;
  if (/^(?:STALE\b|PR_DRIFT:)/u.test(message)) return true;
  const admission=ADMISSION_BLOCKED.exec(message);
  if (admission) {
    const parts=admission[1].split("; ");
    // A changed canonical read-back is the sole top-level blocker (later parts are its own detail).
    if (parts[0].startsWith("STALE: canonical state changed during admission read-back")) return true;
    // A transient read failure explains the blockers that follow from the missing data.
    if (parts.some(transientText)) return true;
    return parts.every(part=>part.startsWith("STALE"));
  }
  return transientError(error);
}
const isRateLimited=error=>{
  const message=String(error?.message??"");
  return RATE_LIMIT_TEXT.test(message) || graphqlRateLimited(message);
};
// One fresh read of the PR tells whether this event run still matters. Closed or merged: nothing is
// left to reconcile, whatever the event SHA or the current head. Superseded: the PR is open and
// provably has a newer valid head. Anything else, a failed read included, is null: the result stands.
export async function overtakenRun(client,number,expectedSha) {
  const n=Number(number);
  if (!Number.isSafeInteger(n) || n<=0) return null;
  let pr;
  try { pr=await client.request(ROOT+"/pulls/"+n); } catch { return null; }
  if (pr?.number!==n) return null;
  if (pr.state==="closed") return {outcome:"closed",merged:Boolean(pr.merged||pr.merged_at)};
  const current=pr.head?.sha;
  if (pr.state!=="open" || !HEX_SHA.test(expectedSha??"") || !HEX_SHA.test(current??"") || current===expectedSha) return null;
  return {outcome:"superseded",eventSha:expectedSha,currentSha:current};
}
// fetch for GitHubClient in this CLI only: a per-request timeout (TimeoutError is transient) and the
// Retry-After hint of a 429/403 response, handed to onRetryAfter in milliseconds.
export function githubFetch({fetchImpl=fetch,timeoutMs=REQUEST_TIMEOUT_MS,onRetryAfter=null,timeoutSignal=ms=>AbortSignal.timeout(ms)}={}) {
  return async (url,init={})=>{
    const response=await fetchImpl(url,init.signal?init:{...init,signal:timeoutSignal(timeoutMs)});
    if (onRetryAfter && (response?.status===429 || response?.status===403)) {
      const raw=response.headers?.get?.("retry-after");
      const seconds=raw==null||String(raw).trim()==="" ? NaN : Number(raw);
      if (Number.isFinite(seconds) && seconds>=0) onRetryAfter(seconds*1000);
    }
    return response;
  };
}
const sleepMs=ms=>new Promise(done=>setTimeout(done,ms));
// Workflow commands are line-based: escape so no interpolated text can start its own `::command::` line.
export const escapeCommand=value=>String(value).replace(/%/gu,"%25").replace(/\r/gu,"%0D").replace(/\n/gu,"%0A");
export async function runReconcile(client,policy,number,expectedSha,{sleep=sleepMs,random=Math.random,
    log=console.log,delays=RETRY_DELAYS_MS,reconcile=reconcilePR,retryAfter=()=>null,eventName=null,now=Date.now,budgetMs=RETRY_BUDGET_MS,...options}={}) {
  const maxAttempts=delays.length+1;
  const started=now();
  // Filled by reconcilePR, kept here: a run that ends on a thrown error has no receipt to carry them.
  const developmentLinkNotices=[];
  // workflow_dispatch names its PR and SHA by hand: a closed PR or a wrong SHA must fail, never end as a notice.
  const eventRun=eventName!=="workflow_dispatch";
  for (let attempt=1;;attempt++) {
    let receipt;
    retryAfter(); // drop a hint left from an earlier attempt
    try {
      receipt=await reconcile(client,policy,number,expectedSha,{...options,developmentLinkNotices});
    } catch (error) {
      const hint=retryAfter();
      const overtaken=eventRun ? await overtakenRun(client,number,expectedSha) : null;
      if (overtaken) return {number:Number(number),attempts:attempt,...overtaken,developmentLinkNotices,error};
      const retryable=isRetryableError(error);
      if (!retryable || attempt>=maxAttempts)
        return {outcome:"blocked",number:Number(number),attempts:attempt,retryable,error};
      let wait=delays[attempt-1]+Math.floor(random()*500);
      if (hint!=null && isRateLimited(error)) wait=Math.max(wait,Math.min(hint,RETRY_AFTER_CAP_MS));
      if (now()-started+wait>budgetMs)
        return {outcome:"blocked",number:Number(number),attempts:attempt,retryable,budgetExhausted:true,error};
      log("::warning title=PR metadata retry::"+escapeCommand("attempt "+attempt+" of "+maxAttempts+
        " failed with a retryable error, retrying the whole reconciliation in "+wait+" ms: "+error.message));
      await sleep(wait);
      continue;
    }
    if (receipt.status==="SKIPPED") return {outcome:"ok",number:receipt.number,attempts:attempt,receipt};
    // Body/link/owner/review blockers are a returned receipt, not a race: never retried. A failed owner or
    // review write is one of them, so a PR closed meanwhile is looked for here too.
    if (receipt.blockers.length && eventRun) {
      const overtaken=await overtakenRun(client,number,expectedSha);
      if (overtaken?.outcome==="closed") return {number:receipt.number,attempts:attempt,...overtaken,developmentLinkNotices,receipt};
    }
    return {outcome:receipt.blockers.length?"blocked":"ok",number:receipt.number,attempts:attempt,receipt};
  }
}
// Prints the result and returns the process exit code. Every human-readable line is escaped; the
// receipt is printed only through JSON.stringify.
export function reportOutcome(result,{log=console.log,error=console.error}={}) {
  const linkWarnings=notices=>{for (const notice of notices??[])
    log("::warning title=Development link skipped (GitHub limit)::"+escapeCommand(notice));};
  if (result.outcome==="closed") {
    log("::notice title=PR metadata not needed::"+escapeCommand("PR METADATA CLOSED: PR #"+result.number+
      " is "+(result.merged?"merged":"closed without a merge")+"; this check no longer applies (this run stopped on: "+
      (result.error?.message??result.receipt.blockers.join("; "))+")"));
    linkWarnings(result.developmentLinkNotices); // completion does not see a merged PR without a native link
    return 0;
  }
  if (result.outcome==="superseded") {
    log("::notice title=PR metadata superseded::"+escapeCommand("PR METADATA SUPERSEDED: PR #"+result.number+
      " event head "+result.eventSha+" is no longer the PR head; current head is "+result.currentSha+
      ". The PR metadata run for the current head decides (this run stopped on: "+result.error.message+")"));
    return 0;
  }
  const tries=result.attempts+" attempt"+(result.attempts===1?"":"s");
  if (result.error) {
    error(escapeCommand("PR METADATA BLOCKED: "+result.error.message+" (after "+tries+
      (result.budgetExhausted?"; retry budget exhausted":result.retryable?"; retries exhausted":"; not retryable")+")"));
    return 1;
  }
  log(JSON.stringify(result.receipt,null,2));
  linkWarnings(result.receipt.developmentLinkNotices);
  if (result.receipt.status==="SKIPPED") {
    const line=escapeCommand("PR METADATA SKIPPED: PR #"+result.receipt.number+" is a "+result.receipt.reason);
    log(line);
    log("::notice title=PR metadata skipped::"+line);
    return 0;
  }
  if (result.receipt.blockers.length) {
    error(escapeCommand("PR METADATA BLOCKED: receipt blockers (after "+tries+"; not retryable): "+result.receipt.blockers.join("; ")));
    return 1;
  }
  return 0;
}
async function main(){
  const {readFile}=await import("node:fs/promises");
  const config=JSON.parse(await readFile(new URL("./pr-metadata.config.json",import.meta.url),"utf8"));
  // Repository owner comes from the registry; the config keeps only PR-metadata-specific policy.
  const profile=requireRepositoryProfile(config.repository);
  if (profile.capabilities.prMetadata==="off") throw new Error("CONFIG: prMetadata is off for "+config.repository+" in workflow-registry.yaml");
  const policy={...config,ownerPolicy:{...config.ownerPolicy,implementationOwner:profile.owner,releaseOwner:profile.owner}};
  const admissionConfig=JSON.parse(await readFile(new URL("./metadata-migration.config.json",import.meta.url),"utf8"));
  let hint=null;
  const fetchImpl=githubFetch({onRetryAfter:ms=>{hint=ms;}});
  const client=new GitHubClient(process.env.CHIPIN_PR_METADATA_TOKEN,fetchImpl);
  const admissionClient=new GitHubClient(process.env.CHIPIN_ADMISSION_READ_TOKEN,fetchImpl);
  const result=await runReconcile(client,policy,process.env.CHIPIN_PR_NUMBER,process.env.CHIPIN_PR_SHA,{
    admissionClient,admissionConfig,eventName:process.env.GITHUB_EVENT_NAME??null,
    retryAfter:()=>{const value=hint;hint=null;return value;}});
  process.exitCode=reportOutcome(result);
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)
  main().catch(e=>{console.error(escapeCommand("PR METADATA BLOCKED: "+e.message));process.exitCode=1;});
