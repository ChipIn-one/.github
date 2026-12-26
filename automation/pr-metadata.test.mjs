import assert from "node:assert/strict";
import test from "node:test";
import {GitHubClient} from "./github-metadata.mjs";
import {classifyPR,implementationIdentity,releaseReferences,bodyGaps,chooseOwner,chooseReviewer,ensureCategory,reconcilePR,assertSingleNativeIssue,requiredShaCIGreen} from "./pr-metadata.mjs";
const repo="ChipIn-one/chipin-frontend";
const pr=(base,head)=>({base:{ref:base,repo:{full_name:repo}},head:{ref:head,repo:{full_name:repo}}});
// the frontend dev/main layout before the canonical-master cutover (.github#216): rollback target of chipin-frontend#497
const LEGACY_BRANCHES=Object.freeze({default:"main",integration:"dev",promotion:"main"});
test("routes from the registry: frontend on canonical master has implementation → master only",()=>{
  assert.equal(classifyPR(pr("master","feat/issue-381-pr-metadata")),"implementation");
  for (const [base,head] of [["dev","feat/x"],["main","feat/x"],["main","dev"],["master","master"]])
    assert.throws(()=>classifyPR(pr(base,head)),/^Error: ROUTE: only implementation→master$/u,base+" <- "+head);
  assert.throws(()=>classifyPR({...pr("master","feat/task"),head:{ref:"x",repo:{full_name:"fork/repo"}}}),/SCOPE/);
});
test("routes implementation and release exactly on the dev/main rollback layout",()=>{
  assert.equal(classifyPR(pr("dev","feat/issue-381-pr-metadata"),LEGACY_BRANCHES),"implementation");
  assert.equal(classifyPR(pr("main","dev"),LEGACY_BRANCHES),"release");
  assert.throws(()=>classifyPR(pr("main","feature"),LEGACY_BRANCHES),/ROUTE: only implementation→dev and dev→main/u);
  assert.throws(()=>classifyPR(pr("master","feature"),LEGACY_BRANCHES),/ROUTE/);
  assert.throws(()=>classifyPR({...pr("dev","feat/task"),head:{ref:"x",repo:{full_name:"fork/repo"}}},LEGACY_BRANCHES),/SCOPE/);
});
test("identity must be single and explicit; never inferred",()=>{
  assert.equal(implementationIdentity("Task identity: ChipIn-one/chipin-frontend#381").issueNumber,381);
  assert.throws(()=>implementationIdentity("Relates to #381"),/IDENTITY/);
  assert.throws(()=>implementationIdentity("Task identity: ChipIn-one/chipin-backend#381"),/IDENTITY/);
  assert.throws(()=>implementationIdentity("Task identity: ChipIn-one/chipin-frontend#381\nTask identity: ChipIn-one/chipin-frontend#382"),/ambiguous/);
});
test("release contract requires verifiable unique PRs and Issues",()=>{
  const body="Included implementation PRs: "+repo+"#1, "+repo+"#2\nIncluded Issues: "+repo+"#5, "+repo+"#6";
  assert.deepEqual(releaseReferences(body),{prs:[1,2],issues:[5,6]});
  assert.throws(()=>releaseReferences("Included Issues: "+repo+"#5"),/RELEASE/);
  assert.throws(()=>releaseReferences(body+"\nIncluded Issues: "+repo+"#7"),/RELEASE/);
  assert.throws(()=>releaseReferences(body.replace(repo+"#2",repo+"#1")) ,/RELEASE/);
  assert.throws(()=>releaseReferences(body+"\nTask identity: "+repo+"#5"),/RELEASE/);
});
test("body headings only check, never overwrite human text",()=>{
  assert.deepEqual(bodyGaps("## Summary\nok\n## Tests\nok\n## Version impact\nnone\n## Dependencies\nnone"),[]);
  assert.equal(bodyGaps("manual prose").length,4);
});
test("owner policy preserves manual and blocks ambiguity",()=>{
  assert.equal(chooseOwner({manual:["human"],issue:["approved"]}),null);
  assert.equal(chooseOwner({issue:["approved"],approved:"other"}),"approved");
  assert.throws(()=>chooseOwner({issue:["a","b"]}),/OWNER_POLICY/);
  assert.equal(chooseOwner({issue:["syllik","other-human"],approved:"syllik"}),"syllik");
  assert.throws(()=>chooseOwner({issue:["other1","other2"],approved:"syllik"}),/OWNER_POLICY/);
  assert.throws(()=>chooseOwner({author:"author"}),/OWNER_POLICY/);
  assert.equal(chooseOwner({author:"author",allowAuthor:true}),"author");
});
test("reviewer policy differs from assignment and forbids self-review",()=>{
  assert.equal(chooseReviewer({manual:["human"],approved:[],author:"owner"}),null);
  assert.equal(chooseReviewer({manual:["approved-review-team"],approved:[],author:"owner"}),null);
  assert.equal(chooseReviewer({approved:[],author:"owner"}),null);
  assert.throws(()=>chooseReviewer({approved:["owner"],author:"owner"}),/REVIEWER_POLICY/);
  assert.throws(()=>chooseReviewer({approved:["a","b"],author:"owner"}),/REVIEWER_POLICY/);
  assert.equal(chooseReviewer({approved:["reviewer"],author:"owner"}),"reviewer");
});
test("PR metadata never adds pull requests to Project #5 (.github#157)",async()=>{
  const mod=await import("./pr-metadata.mjs");
  for (const name of ["ensureProjectPR","readProject","uniqueProjectItem"]) assert.equal(mod[name],undefined,name);
  const {readFile}=await import("node:fs/promises");
  const source=await readFile(new URL("./pr-metadata.mjs",import.meta.url),"utf8");
  assert.doesNotMatch(source,/addProjectV2ItemById|projectV2\(/u);
});
test("manual category conflicts block instead of adding competing labels",async()=>{
  let writes=0;
  const client={
    async listAll(path){assert.equal(path,"/repos/"+repo+"/issues/42/labels");return[{name:"pr:release"}];},
    async request(path,opts={}){if(opts.method)writes++;throw new Error("unexpected "+path);}
  };
  await assert.rejects(ensureCategory(client,42,"implementation"),/LABEL_CONFLICT/u);
  assert.equal(writes,0);
});
test("release retries preserve manual values, never add a Project item and never change Issues",async()=>{
  const SHA="a".repeat(40), PATH="/repos/ChipIn-one/chipin-frontend";
  const body="Included implementation PRs: "+repo+"#10\nIncluded Issues: "+repo+"#5\n"
    +"## Summary\nrelease\n## Tests\nCI pending\n## Version impact\nnone\n## Dependencies\nnone";
  const release={number:20,node_id:"PR_20",state:"open",body,user:{login:"pr-author"},
    head:{ref:"dev",sha:SHA,repo:{full_name:repo}},base:{ref:"main",repo:{full_name:repo}},
    requested_reviewers:[]};
  const impl={number:10,merged_at:"2026-10-08T12:00:00Z",base:{ref:"dev"},
    body:"Task identity: "+repo+"#5"};
  const labels=[{name:"manual-label"}],items=[];
  let projectAdds=0,labelAdds=0,issueWrites=0,nativeReads=0;
  const client={
    async graphql(query) {
      if (query.includes("query PRNativeIdentity")) {
        nativeReads++;
        return {repository:{nameWithOwner:repo,pullRequest:{number:10,
          closingIssuesReferences:{totalCount:1,pageInfo:{hasNextPage:false,endCursor:null},
            nodes:[{id:"ISSUE_5",number:5,repository:{nameWithOwner:repo}}]}}}};
      }
      if (query.includes("query DevelopmentLinkPullRequest")) {
        nativeReads++;
        return {repository:{nameWithOwner:repo,pullRequest:{
          id:"PR_10",number:10,body:impl.body,repository:{nameWithOwner:repo}}}};
      }
      if (query.includes("query DevelopmentLinkTarget")) {
        nativeReads++;
        return {repository:{nameWithOwner:repo,taskIssue:{
          id:"ISSUE_5",number:5,url:"https://github.com/"+repo+"/issues/5",
          repository:{nameWithOwner:repo},closedByPullRequestsReferences:{
            totalCount:1,pageInfo:{hasNextPage:false,endCursor:null},nodes:[{
              id:"PR_10",number:10,url:"https://github.com/"+repo+"/pull/10",
              repository:{nameWithOwner:repo}}]}},
          implementationPr:{id:"PR_10",number:10,body:impl.body,repository:{nameWithOwner:repo}}}};
      }
      if(query.startsWith("query"))return {organization:{projectV2:{id:"PROJECT_5",
        items:{totalCount:items.length,pageInfo:{hasNextPage:false,endCursor:null},nodes:items}}}};
      projectAdds++;items.push({id:"ITEM_20",content:{__typename:"PullRequest",id:"PR_20"}});
      return{addProjectV2ItemById:{item:{id:"ITEM_20"}}};
    },
    async listAll(path){
      assert.equal(path,PATH+"/issues/20/labels");return [...labels];
    },
    async request(path,opts={}) {
      if (opts.method && path.includes("/issues/"))issueWrites++;
      if(path===PATH+"/pulls/20")return release;
      if(path===PATH+"/pulls/10")return impl;
      if(path===PATH+"/issues/20")return{number:20,assignees:[{login:"human-owner"}]};
      if(path===PATH+"/issues/20/labels" && opts.method==="POST"){
        labelAdds++;labels.push({name:"pr:release"});return labels;
      }
      if(path===PATH+"/labels/pr%3Arelease")return{name:"pr:release"};
      throw new Error("unexpected REST request "+path);
    }
  };
  const policy={repository:repo,project:5,ownerPolicy:{allowIssueOwner:true,allowAuthorFallback:false,
    implementationOwner:null,releaseOwner:null},reviewerPolicy:{implementation:[],release:[]}};
  await assert.rejects(reconcilePR(client,policy,20,"b".repeat(40)),/SHA/u);
  await assert.rejects(reconcilePR(client,policy,20,SHA,{admissionClient:client,admissionConfig:{},
    admit:async()=>({status:"INTAKE_COMPLETE",receipts:[]})}),/ROUTE: only implementation→master/u,
    "no release route on canonical master");
  const options={admissionClient:client,admissionConfig:{},branches:LEGACY_BRANCHES,
    admit:async()=>({status:"INTAKE_COMPLETE",receipts:[]})};
  const one=await reconcilePR(client,policy,20,SHA,options);
  const two=await reconcilePR(client,policy,20,SHA,options);
  assert.equal(one.kind,"release");assert.equal(one.project.status,"issues-only");
  assert.equal(two.project.status,"issues-only");
  assert.equal(projectAdds,0);assert.equal(labelAdds,1);assert.equal(issueWrites,1); // no FE Project write
  assert.ok(nativeReads>=2); // read-only native link verification on both retries
  assert.ok(!two.blockers.some(x=>x.includes("REVIEWER_POLICY")));
  assert.equal(items.length,0);
  assert.deepEqual(labels.map(x=>x.name),["manual-label","pr:release"]);
});

test("native single-Issue contract detects stale identity and missing read-back",async()=>{
  let size=2;
  const client={async graphql(){
    const nodes=Array.from({length:size},(_,i)=>({id:"ISSUE_"+(i+5),number:i+5,
      repository:{nameWithOwner:repo}}));
    return {repository:{nameWithOwner:repo,pullRequest:{number:10,closingIssuesReferences:{
      totalCount:nodes.length,pageInfo:{hasNextPage:false,endCursor:null},nodes}}}};
  }};
  await assert.rejects(assertSingleNativeIssue(client,10,5),/NATIVE_IDENTITY: PR has a conflicting/u);
  size=0;
  assert.equal(await assertSingleNativeIssue(client,10,5),false);
  await assert.rejects(assertSingleNativeIssue(client,10,5,true),/expected one native/u);
  size=1;
  assert.equal(await assertSingleNativeIssue(client,10,5,true),true);
});

// Keep the audited failure reproduction in the default org test suite.
import "../evidence/pr54-ci-gate-reproduction.test.mjs";

test("single-maintainer reviewer policy does not invent a second person",()=>{
  assert.equal(chooseReviewer({approved:[],author:"syllik"}),null);
  assert.throws(()=>chooseReviewer({approved:["syllik"],author:"syllik"}),/self-review/);
});

test("adapter rejects a contradictory category beyond the first 100 labels",async()=>{
  const labels=Array.from({length:100},(_,i)=>({name:"manual-"+i}));
  labels.push({name:"pr:implementation"},{name:"pr:release"});
  let mutations=0;
  const client={
    async listAll(path){
      assert.equal(path,"/repos/"+repo+"/issues/381/labels");return labels;
    },
    async request(path,opts={}){if(opts.method)mutations++;throw Error("unexpected "+path);}
  };
  await assert.rejects(ensureCategory(client,381,"implementation"),/LABEL_CONFLICT/);
  assert.equal(mutations,0);
});

test("adapter read-back rejects a conflicting label added after write",async()=>{
  const labels=[{name:"manual"}];let reads=0,adds=0;
  const client={
    async listAll(){reads++;return reads===1?[...labels]:[...labels,{name:"pr:release"}];},
    async request(path,opts={}){
      if(path.endsWith("/labels/pr%3Aimplementation"))return{name:"pr:implementation"};
      if(path.endsWith("/issues/42/labels") && opts.method==="POST"){
        adds++;labels.push({name:"pr:implementation"});return labels;
      }
      throw Error("unexpected "+path);
    }
  };
  await assert.rejects(ensureCategory(client,42,"implementation"),/LABEL_CONFLICT/);
  assert.equal(adds,1);assert.equal(reads,2);
});

// Issue #138: dependabot PRs are an explicit SKIP, never a BLOCK; everything
// else without a single Task identity keeps failing closed.
import {isDependabotPR} from "./pr-metadata.mjs";
import {taskIdentitiesForPr} from "./issue-admission-pr.mjs";
const feOnlyPolicy={repository:repo,project:5,ownerPolicy:{allowIssueOwner:true,allowAuthorFallback:false,
  implementationOwner:"syllik",releaseOwner:"syllik"},reviewerPolicy:{implementation:[],release:[]}};
function dependencyPR({login="dependabot[bot]",ref="dependabot/npm_and_yarn/dev/vitest-5.0.4",sha="c".repeat(40)}={}){
  return {number:463,node_id:"PR_463",state:"open",body:"Bumps vitest from 4 to 5.",
    user:{login,type:login.endsWith("[bot]")?"Bot":"User"},
    head:{ref,sha,repo:{full_name:repo}},base:{ref:"master",sha:"d".repeat(40),repo:{full_name:repo}},
    requested_reviewers:[]};
}
function recordingClient(pr){
  const calls=[];
  return {calls,
    async request(path,opts={}){calls.push({path,method:opts.method??"GET"});
      if(path==="/repos/"+repo+"/pulls/"+pr.number)return pr;
      throw new Error("unexpected REST request "+path);},
    async listAll(path){calls.push({path,method:"LIST"});throw new Error("unexpected list "+path);},
    async graphql(){calls.push({path:"graphql"});throw new Error("unexpected graphql");}};
}
test("isDependabotPR matches the bot author or a dependabot/** head branch only",()=>{
  assert.equal(isDependabotPR(dependencyPR()),true);
  assert.equal(isDependabotPR(dependencyPR({login:"human",ref:"dependabot/github_actions/dev/x"})),true);
  assert.equal(isDependabotPR(dependencyPR({login:"dependabot[bot]",ref:"feat/issue-1-x"})),true);
  assert.equal(isDependabotPR(dependencyPR({login:"human",ref:"feat/issue-1-x"})),false);
  assert.equal(isDependabotPR(dependencyPR({login:"dependabot",ref:"feat/issue-1-x"})),false);
  assert.equal(isDependabotPR(dependencyPR({login:"human",ref:"dependabot-fix/x"})),false);
  assert.equal(isDependabotPR(dependencyPR({login:"human",ref:"feat/dependabot/x"})),false);
  assert.equal(isDependabotPR(null),false);
});
test("dependabot PR is SKIPPED before admission, SHA check and any write",async()=>{
  const pr=dependencyPR();
  const client=recordingClient(pr);
  let admissions=0;
  const receipt=await reconcilePR(client,feOnlyPolicy,463,"e".repeat(40),{
    admissionClient:client,admissionConfig:{},admit:async()=>{admissions++;throw new Error("must not admit");}});
  assert.equal(receipt.status,"SKIPPED");
  assert.equal(receipt.kind,"dependabot");
  assert.equal(receipt.number,463);
  assert.equal(receipt.headSha,pr.head.sha);
  assert.match(receipt.reason,/dependabot/u);
  assert.deepEqual(receipt.blockers,[]);
  assert.equal(receipt.taskIdentity,null);
  assert.equal(admissions,0);
  assert.deepEqual(client.calls,[{path:"/repos/"+repo+"/pulls/463",method:"GET"}]);
});
test("a dependabot/** head branch with a non-bot author is also SKIPPED",async()=>{
  const pr=dependencyPR({login:"human-rebaser",ref:"dependabot/npm_and_yarn/dev/x"});
  const client=recordingClient(pr);
  const receipt=await reconcilePR(client,feOnlyPolicy,463,pr.head.sha,{
    admissionClient:client,admissionConfig:{},admit:async()=>{throw new Error("must not admit");}});
  assert.equal(receipt.status,"SKIPPED");
  assert.equal(client.calls.filter(x=>x.method!=="GET").length,0);
});
test("non-dependabot PR without a Task identity is still BLOCKED by admission",async()=>{
  const pr=dependencyPR({login:"human",ref:"feat/issue-9-no-marker"});
  const client=recordingClient(pr);
  const admit=async({client:c,repository,number})=>{
    taskIdentitiesForPr(repository,await c.request("/repos/"+repository+"/pulls/"+number));
    return {status:"INTAKE_COMPLETE",receipts:[]};
  };
  await assert.rejects(reconcilePR(client,feOnlyPolicy,463,pr.head.sha,{
    admissionClient:client,admissionConfig:{},admit}),/Missing or mismatched single Task identity in implementation PR/u);
  assert.equal(client.calls.filter(x=>x.method!=="GET").length,0);
  // The reconciler's own identity gate keeps blocking even if admission were stubbed open.
  await assert.rejects(reconcilePR(client,feOnlyPolicy,463,pr.head.sha,{
    admissionClient:client,admissionConfig:{},admit:async()=>({status:"INTAKE_COMPLETE",receipts:[]})}),/IDENTITY/u);
});

// .github#214: canonical master trusts frontend-ci, required via a repository
// ruleset. Response shapes are modelled on live REST reads (2026-10-22):
// the branch/rules shapes of a ruleset-only branch come from ChipIn-one/.github
// master (ruleset 24047968, the only org ruleset with a required_status_checks
// rule): GET /branches/{b} exposes no ruleset checks, GET /rules/branches/{b}
// carries them. The non-CI rule entries (deletion, non_fast_forward) and the
// ruleset_id copy chipin-frontend main (ruleset 24097006); classicBranch copies
// chipin-frontend dev/main classic protection.
const CI_SHA="a".repeat(40), CI_BASE="b".repeat(40);
const rulesetRule=(checks)=>({type:"required_status_checks",parameters:{strict_required_status_checks_policy:true,
  do_not_enforce_on_create:false,required_status_checks:checks},ruleset_source_type:"Repository",
  ruleset_source:repo,ruleset_id:24097006});
const rulesetOnlyBranch=(name)=>({name,protected:true,protection:{enabled:false,
  required_status_checks:{checks:[],contexts:[],enforcement_level:"off"}}});
const classicBranch=(name,context)=>({name,protected:true,protection:{enabled:true,
  required_status_checks:{checks:[{app_id:15368,context}],contexts:[context],enforcement_level:"everyone"}}});
const otherRules=[{type:"deletion",ruleset_source_type:"Repository",ruleset_source:repo,ruleset_id:24097006},
  {type:"non_fast_forward",ruleset_source_type:"Repository",ruleset_source:repo,ruleset_id:24097006}];
function masterClient({name="master",branch=rulesetOnlyBranch(name),rules=[...otherRules,rulesetRule([{context:"frontend-ci",integration_id:15368}])],
                       conclusion="success",path=".github/workflows/frontend-ci.yml"}={}){
  const seen=[];
  return {seen,async request(url){
    seen.push(url);
    if (url.endsWith("/rules/branches/"+name+"?per_page=100")) return rules;
    if (url.endsWith("/branches/"+name)) return branch;
    if (url.endsWith("/commits/"+CI_SHA+"/check-runs?per_page=100&filter=latest"))
      return {total_count:1,check_runs:[{id:200,name:"frontend-ci",head_sha:CI_SHA,status:"completed",conclusion,
        app:{id:15368,slug:"github-actions"},details_url:"https://github.com/"+repo+"/actions/runs/300/job/200"}]};
    if (url.endsWith("/actions/runs/300"))
      return {id:300,path,repository:{full_name:repo},head_sha:CI_SHA,head_branch:"feat/x",status:"completed",
        conclusion:"success",event:"pull_request",pull_requests:[{number:7,head:{ref:"feat/x",sha:CI_SHA},base:{ref:"master",sha:CI_BASE}}]};
    throw new Error("unexpected GET "+url);
  }};
}
const masterPR={number:7,base:{ref:"master",sha:CI_BASE},head:{sha:CI_SHA,ref:"feat/x"}};

test("#214 master: ruleset-required frontend-ci on the current head authorizes review",async()=>{
  const client=masterClient();
  const result=await requiredShaCIGreen(client,masterPR);
  assert.equal(result.ok,true);
  assert.deepEqual(result.required,["frontend-ci"]);
  assert.ok(client.seen.some(u=>u.endsWith("/rules/branches/master?per_page=100")));
});

test("#214 master: failing frontend-ci or a non-frontend-ci workflow blocks",async()=>{
  assert.equal((await requiredShaCIGreen(masterClient({conclusion:"failure"}),masterPR)).ok,false);
  assert.equal((await requiredShaCIGreen(masterClient({path:".github/workflows/main-ci.yml"}),masterPR)).ok,false);
});

test("#248 a workflow run of another repository cannot authorize review",async()=>{
  const client=masterClient(),request=client.request;
  client.request=async url=>url.endsWith("/actions/runs/300")?{...await request(url),repository:{full_name:"ChipIn-one/chipin-backend"}}:request(url);
  assert.deepEqual((await requiredShaCIGreen(client,masterPR)).blockers,["frontend-ci: stale, untrusted or wrong-PR workflow run"]);
});

test("#214 master: classic-protection shape is still read (same strictness)",async()=>{
  const result=await requiredShaCIGreen(masterClient({branch:classicBranch("master","frontend-ci"),rules:otherRules}),masterPR);
  assert.equal(result.ok,true);
  await assert.rejects(requiredShaCIGreen(masterClient({branch:classicBranch("master","main-ci"),rules:otherRules}),masterPR),
    /unapproved required check/u);
});

test("#214 master: ruleset policy unreadable, empty or ambiguous fails closed",async()=>{
  const fc={context:"frontend-ci",integration_id:15368};
  for (const [opts,re] of [
    [{rules:otherRules},/policy unreadable/u],                                    // no required check at all
    [{rules:[]},/policy unreadable/u],
    [{rules:null},/ruleset policy unreadable/u],
    [{rules:{message:"Not Found"}},/ruleset policy unreadable/u],
    [{rules:Array.from({length:100},()=>otherRules[0])},/ruleset policy unreadable or incomplete/u],
    [{rules:[{parameters:{}}]},/ruleset policy unreadable/u],                     // untyped rule
    [{rules:[rulesetRule([])]},/ruleset required checks unreadable/u],
    [{rules:[rulesetRule(null)]},/ruleset required checks unreadable/u],
    [{rules:[rulesetRule([{integration_id:15368}])]},/ruleset required checks unreadable/u],
    [{branch:classicBranch("master","frontend-ci"),rules:[rulesetRule([{context:"frontend-ci",integration_id:999}])]},/ambiguous/u], // same context, other producer
    [{rules:[rulesetRule([fc]),rulesetRule([{context:"frontend-ci",integration_id:999}])]},/ambiguous/u],
    [{rules:[...otherRules,{type:"workflows",parameters:{workflows:[]}},rulesetRule([fc])]},/rule 'workflows' gates merge but is not verified/u],
    [{rules:[{type:"code_scanning",parameters:{code_scanning_tools:[]}},rulesetRule([fc])]},/rule 'code_scanning' gates merge but is not verified/u],
    [{rules:[rulesetRule([{context:"frontend-ci"}])]},/unapproved required check or producer/u], // any source
    [{rules:[rulesetRule([{context:"frontend-ci",integration_id:999}])]},/unapproved/u],
    [{rules:[rulesetRule([fc,{context:"e2e",integration_id:15368}])]},/unapproved/u],
    [{rules:[rulesetRule([{context:"main-ci",integration_id:15368}])]},/unapproved/u],
    [{branch:{...rulesetOnlyBranch("main")}},/policy unreadable/u],               // GET /branches/master redirected to renamed main
    [{branch:{...rulesetOnlyBranch("master"),protected:false}},/policy unreadable/u],
    [{branch:{name:"master",protected:true}},/policy unreadable/u],
  ]) await assert.rejects(requiredShaCIGreen(masterClient(opts),masterPR),re,JSON.stringify(opts).slice(0,120));
});

test("#214 identical required check from classic protection and rulesets counts once",async()=>{
  const fc={context:"frontend-ci",integration_id:15368};
  for (const opts of [
    {branch:classicBranch("master","frontend-ci"),rules:[rulesetRule([fc])]},
    {rules:[rulesetRule([fc,fc])]},
    {rules:[rulesetRule([fc]),rulesetRule([fc])]},
  ]) {
    const result=await requiredShaCIGreen(masterClient(opts),masterPR);
    assert.equal(result.ok,true);
    assert.deepEqual(result.required,["frontend-ci"]);
  }
});

test("#214 dev: an extra ruleset-required check beyond classic frontend-ci is rejected",async()=>{
  const devPR={...masterPR,base:{ref:"dev",sha:CI_BASE}};
  await assert.rejects(requiredShaCIGreen(masterClient({name:"dev",branch:classicBranch("dev","frontend-ci"),
    rules:[rulesetRule([{context:"other-check",integration_id:15368}])]}),devPR),/unapproved required check or producer for dev/u);
});

test("#214 unknown or prototype-named target branches are rejected",async()=>{
  for (const ref of ["release","__proto__","constructor","toString"])
    await assert.rejects(requiredShaCIGreen(masterClient(),{...masterPR,base:{ref,sha:CI_BASE}}),/unsupported target branch/u);
});

// .github#268: UI-affecting frontend PRs must carry QA steps for the release QA Issue (chipin-frontend#635).
import {isUiAffectingPath,hasQaSteps,qaSteps,qaGap,prQaBlocker} from "./pr-metadata.mjs";
const shippedConfig=JSON.parse(await (await import("node:fs/promises")).readFile(new URL("./pr-metadata.config.json",import.meta.url),"utf8"));
const qa=shippedConfig.qaPolicy;
// No copy of the path list here: chipin-frontend scripts/check-qa-policy.mjs compares the config of the commit it pins
// with its scripts/release-qa/ui-paths.mjs. These tests cover what the shipped policy does.
test("the shipped QA policy counts the frontend app, its shared packages and its build inputs",()=>{
  for (const path of ["apps/app/src/App.tsx","apps/app/src/i18n/locales/en/common.json","apps/app/public/robots.txt",
    "packages/i18n-content/common/en.json","packages/tokens/tokens.css","packages/money/src/decimal.ts","apps/app/cloudflare/worker.ts",
    "apps/app/index.html","apps/app/wrangler.jsonc","apps/app/vite.config.ts","apps/app/scripts/private-spa-navigation.ts"])
    assert.equal(isUiAffectingPath(path,qa),true,path);
  for (const path of ["apps/app/src/test/setup.ts","packages/money/src/decimal.test.ts","docs/help.md",".github/workflows/frontend-ci.yml","package.json",
    "apps/app/package.json","apps/site/src/pages/index.astro","scripts/release-qa/core.mjs","apps/app/srcx/a.ts","",null])
    assert.equal(isUiAffectingPath(path,qa),false,String(path));
});
test("a test file does not count under any prefix of the shipped QA policy",()=>{
  for (const prefix of qa.prefixes) {
    assert.equal(isUiAffectingPath(prefix+"x.ts",qa),true,prefix);
    assert.equal(isUiAffectingPath(prefix+"x.test.ts",qa),false,prefix);
  }
});
test("the paths from before the move to apps/app no longer count",()=>{
  for (const path of ["src/App.tsx","public/robots.txt","index.html","app.html","vercel.json","vite.config.ts",
    "pwa-assets.config.ts","scripts/private-spa-navigation.ts"]) assert.equal(isUiAffectingPath(path,qa),false,path);
});
test("QA steps are a QA: line or a real item of a ## QA section, never a placeholder",()=>{
  assert.equal(hasQaSteps("## Summary\nx\n- [ ] QA: Open settings => Settings appear"),true);
  assert.equal(hasQaSteps("## QA (owner)\r\n- [ ] Create an expense: the balance changes\r\n"),true);
  assert.equal(hasQaSteps("## QA\n1. Open the landing"),true);
  assert.equal(hasQaSteps("## QA\n- None of the rows overflow at 320px"),true);
  for (const body of ["","## Summary\n- [ ] Open settings","## QA (owner)\n- [ ]\n- [ ] QA:\n- None\n- n/a (CI only)\n- None, docs only\n- - -",
    "## QA\n```\n- [ ] in a fence\n```","## QA\n<!--\n- [ ] example\n-->","## QA\n## Tests\n- [ ] npm test",
    "### QA\n- [ ] sub-heading is not the section","```\n- [ ] QA: in a fence => x\n```",null])
    assert.equal(hasQaSteps(body),false,JSON.stringify(body));
});
// Step counts chipin-frontend scripts/release-qa/core.mjs prQaSteps returns for the same bodies; a body
// passes this check exactly when the release QA Issue would list a step from it.
const QA_PARITY = [
  ["- [ ] QA: None", 0], ["- [ ] QA: n/a", 0], ["## QA\n- [ ] QA: None — docs", 0], ["- [x] QA: <>", 0],
  ["## QA\n- None\n  - Open settings", 0], ["## QA\n- <>", 0], ["## QA\n- [ ] => shows", 0],
  ["## QA\n- [ ]\n  Open settings => ok", 1], ["## QA\n1. ---", 1], ["## QA\n- a\n  - b\n- c", 2],
  ["## QA\n- a\n    ```\n    - fake\n    ```\n- c\n- - -", 2], ["## QA\n- a\n  ```npm run x``` then check\n- b", 2],
  ["## QA\n````\n```\n- x\n```\n````\n- after", 1], ["## QA\n- a\n```\nx\n```\n  - b", 2], ["## QA\n<!--\n- hidden\n-->\n- real", 1],
  ["## Summary\n- [ ] QA: Open => ok\n## QA (owner)\n- [x] QA: Reload => no flash\n* plain\n### Sub\n- nested section item", 4],
  ["## QA\n- None of the rows overflow", 1], ["## QA\n- None, docs only\n- No QA needed: CI\n- None => x", 0],
];
test("QA step parsing agrees with the frontend release QA parser",()=>{
  for (const [body,count] of QA_PARITY) {
    assert.equal(qaSteps(body).length,count,JSON.stringify(body));
    assert.equal(hasQaSteps(body),count>0,JSON.stringify(body));
  }
});
test("only a UI-affecting PR without QA steps gets a QA blocker",()=>{
  assert.equal(qaGap(["docs/help.md",".github/workflows/x.yml","apps/app/src/App.test.tsx"],"",qa),null);
  assert.match(qaGap(["apps/app/src/App.tsx"],"## Summary\nx",qa),/^QA: .*apps\/app\/src\/App\.tsx/u);
  assert.equal(qaGap(["apps/app/src/App.tsx"],"## Summary\nx\n## QA (owner)\n- [ ] Open the app: it loads",qa),null);
  const gap=qaGap(["apps/app/src/a.ts","apps/app/src/b.ts","apps/app/public/c.svg","apps/app/index.html","docs/d.md"],"## Summary\nx",qa);
  assert.match(gap,/^QA: PR changes UI-affecting paths \(apps\/app\/src\/a\.ts, apps\/app\/src\/b\.ts, apps\/app\/public\/c\.svg, \+1 more\) but its body has no QA steps; add a ## QA section with checklist steps a tester can follow/u);
  assert.doesNotMatch(gap,/owner/u);
});
test("the QA blocker reads every changed file, including the old name of a renamed file, and fails closed",async()=>{
  const client=files=>({calls:[],async listAll(path){this.calls.push(path);return files;}});
  const renamed=client([{filename:"legacy/App.tsx",previous_filename:"apps/app/src/App.tsx"}]);
  assert.match(await prQaBlocker(renamed,"/repos/"+repo+"/pulls/7","",qa),/apps\/app\/src\/App\.tsx/u);
  assert.deepEqual(renamed.calls,["/repos/"+repo+"/pulls/7/files"]);
  assert.equal(await prQaBlocker(client([{filename:"docs/a.md"}]),"/p","",qa),null);
  await assert.rejects(prQaBlocker(client([]),"/p","",qa),/QA: PR changed files are unreadable/u);
  await assert.rejects(prQaBlocker(client(null),"/p","",qa),/unreadable/u);
  await assert.rejects(prQaBlocker(client(Array.from({length:3000},()=>({filename:"docs/a.md"}))),"/p","",qa),/unreadable/u);
  assert.match(await prQaBlocker(client([{filename:"apps/app/src/a.ts",previous_filename:null},{filename:"docs/b.md"}]),"/p","",qa),/apps\/app\/src\/a\.ts/u);
});
test("an invalid QA policy fails closed before any read",async()=>{
  const policy={repository:repo,project:5,ownerPolicy:{allowIssueOwner:true,allowAuthorFallback:false},
    reviewerPolicy:{implementation:[],release:[]},qaPolicy:{prefixes:["src/"]}};
  let reads=0;
  await assert.rejects(reconcilePR({async request(){reads++;}},policy,1,"a".repeat(40)),/CONFIG: qaPolicy/u);
  assert.equal(reads,0);
});
test("reconcilePR runs the QA blocker only for implementation PRs",async()=>{
  const {readFile}=await import("node:fs/promises");
  const source=await readFile(new URL("./pr-metadata.mjs",import.meta.url),"utf8");
  const impl=source.slice(source.indexOf('if (kind==="implementation")'),source.indexOf("await verifyRelease("));
  assert.match(impl,/prQaBlocker\(client,url,pr\.body,policy\.qaPolicy\)/u);
});

// .github#278: bounded retry of the whole reconciliation and superseded-head runs.
import {runReconcile,isRetryableError,overtakenRun,reportOutcome,MAX_ATTEMPTS} from "./pr-metadata.mjs";
const RUN_SHA="a".repeat(40), NEW_SHA="f".repeat(40);
const goodBody="Included implementation PRs: "+repo+"#10\nIncluded Issues: "+repo+"#5\n"
  +"## Summary\nrelease\n## Tests\nCI\n## Version impact\nnone\n## Dependencies\nnone";
// A release PR on the dev/main layout: the smallest full reconcilePR path with real writes.
function releaseRun({body=goodBody,failRequest=null}={}){
  const P="/repos/"+repo;
  const pr={number:20,node_id:"PR_20",state:"open",body,user:{login:"pr-author"},
    head:{ref:"dev",sha:RUN_SHA,repo:{full_name:repo}},base:{ref:"main",repo:{full_name:repo}},requested_reviewers:[]};
  const impl={number:10,merged_at:"2026-10-08T12:00:00Z",base:{ref:"dev"},body:"Task identity: "+repo+"#5"};
  const labels=[];const writes=[];
  const client={pr,writes,
    async graphql(){return {repository:{nameWithOwner:repo,pullRequest:{number:10,closingIssuesReferences:{totalCount:1,
      pageInfo:{hasNextPage:false,endCursor:null},nodes:[{id:"ISSUE_5",number:5,repository:{nameWithOwner:repo}}]}}}};},
    async listAll(){return [...labels];},
    async request(path,opts={}){
      const fail=failRequest?.(path,opts);if(fail)throw fail;
      if(opts.method)writes.push(opts.method+" "+path);
      if(path===P+"/pulls/20")return pr;
      if(path===P+"/pulls/10")return impl;
      if(path===P+"/issues/20")return{number:20,assignees:[{login:"human-owner"}]};
      if(path===P+"/labels/pr%3Arelease")return{name:"pr:release"};
      if(path===P+"/issues/20/labels"&&opts.method==="POST"){if(!labels.length)labels.push({name:"pr:release"});return labels;}
      throw new Error("unexpected REST request "+path);
    }};
  return client;
}
const relPolicy={repository:repo,project:5,ownerPolicy:{allowIssueOwner:true,allowAuthorFallback:false,
  implementationOwner:null,releaseOwner:null},reviewerPolicy:{implementation:[],release:[]}};
function runOpts(client,admit,extra={}){
  const sleeps=[],logs=[];
  return {sleeps,logs,opts:{admissionClient:client,admissionConfig:{},branches:LEGACY_BRANCHES,admit,
    sleep:async ms=>{sleeps.push(ms);},random:()=>0,log:line=>logs.push(line),...extra}};
}
const admitOk=async()=>({status:"INTAKE_COMPLETE",receipts:[]});

test("#278 retry classifier: races and transient transport only",()=>{
  const yes=["STALE: Issue admission changed before Development mutation: STALE: Issue/metadata/ownership/Project revision changed.",
    "STALE: PR identity/body/owner or branch changed during admission.","STALE admission receipt.",
    "PR_DRIFT: metadata changed mid-run",
    repo+"#5 BLOCKED: Second canonical read-back failed: fetch failed",
    repo+"#5 BLOCKED: STALE: canonical state changed during admission read-back: Missing Priority",
    repo+"#5 BLOCKED: STALE: admission read-back outside freshness window.",
    repo+"#5 BLOCKED: Project #5 unreadable: GET /orgs/x -> 502: bad gateway; Issue is not in Project #5",
    "fetch failed","GET /repos/x -> 503: unavailable","GraphQL -> 504: timeout","POST /repos/x -> 429: slow down",
    "GET /repos/x -> 403: {\"message\":\"You have exceeded a secondary rate limit\"}",
    "read ECONNRESET","getaddrinfo EAI_AGAIN api.github.com","connect ETIMEDOUT","UND_ERR_SOCKET other side closed",
    "Native Development link mutation failed for x: fetch failed. Check Issues write permission"];
  for (const message of yes) assert.equal(isRetryableError(new Error(message)),true,message);
  const abort=new Error("This operation was aborted");abort.name="AbortError";
  assert.equal(isRetryableError(abort),true);
  assert.equal(isRetryableError(Object.assign(new TypeError("x"),{cause:{code:"UND_ERR_CONNECT_TIMEOUT"}})),true);
  const no=["IDENTITY: exactly one canonical frontend Task identity line required",
    "CONFIG: explicit FE Project #5, owner and reviewer policy required","NATIVE_LINK: missing exact userLinkedOnly read-back",
    "ISSUE_STATE: changed during reconciliation","ADMISSION: read-only org credential and canonical config required",
    "SHA: event head no longer matches PR","PR: unreadable","PR: not open","NATIVE_IDENTITY: PR linked-Issue read is unavailable",
    repo+"#5 BLOCKED: Missing Priority; STALE: admission read-back outside freshness window.",
    repo+"#5 BLOCKED: Native Issue unreadable: GET /repos/x/issues/5 -> 403: Resource not accessible",
    "GET /repos/x -> 404: Not Found","POST /repos/x -> 422: Validation Failed","GET /repos/x -> 403: Forbidden",
    "GET /rate_limit -> 403: API rate limit exceeded","LABEL: failed read-back"];
  for (const message of no) assert.equal(isRetryableError(new Error(message)),false,message);
});
test("#278 a STALE race is retried and the next attempt succeeds",async()=>{
  const client=releaseRun();let calls=0;
  const {sleeps,logs,opts}=runOpts(client,async()=>{
    if(++calls===1)throw new Error(repo+"#5 BLOCKED: STALE: canonical state changed during admission read-back: x");
    return admitOk();});
  const result=await runReconcile(client,relPolicy,20,RUN_SHA,opts);
  assert.equal(result.outcome,"ok");assert.equal(result.attempts,2);
  assert.deepEqual(result.receipt.blockers,[]);
  assert.deepEqual(sleeps,[2000]);
  assert.equal(logs.length,1);assert.match(logs[0],/^::warning title=PR metadata retry::attempt 1 of 3 failed/u);
  assert.equal(reportOutcome(result,{log:()=>{},error:()=>{}}),0);
});
test("#278 a transient fetch failure is retried and the next attempt succeeds",async()=>{
  let failed=false;
  const client=releaseRun({failRequest:(path,opts)=>{
    if(!failed&&opts.method==="POST"&&path.endsWith("/issues/20/labels")){failed=true;return new TypeError("fetch failed");}
    return null;}});
  const {sleeps,opts}=runOpts(client,admitOk);
  const result=await runReconcile(client,relPolicy,20,RUN_SHA,opts);
  assert.equal(result.outcome,"ok");assert.equal(result.attempts,2);assert.deepEqual(sleeps,[2000]);
  assert.deepEqual(client.writes,["POST /repos/"+repo+"/issues/20/labels"]); // idempotent: one successful add
});
test("#278 retries stop after exactly MAX_ATTEMPTS and still fail with the attempt count",async()=>{
  const client=releaseRun();let calls=0;
  const {sleeps,logs,opts}=runOpts(client,async()=>{calls++;throw new Error("STALE: PR identity/body/owner or branch changed during admission.");});
  const result=await runReconcile(client,relPolicy,20,RUN_SHA,opts);
  assert.equal(MAX_ATTEMPTS,3);
  assert.equal(result.outcome,"blocked");assert.equal(result.attempts,3);assert.equal(calls,3);
  assert.deepEqual(sleeps,[2000,5000]);assert.equal(logs.length,2);
  const errors=[];
  assert.equal(reportOutcome(result,{log:()=>{},error:x=>errors.push(x)}),1);
  assert.match(errors[0],/^PR METADATA BLOCKED: STALE: PR identity.* \(after 3 attempts; retries exhausted\)$/u);
});
test("#278 a receipt with blockers is never retried",async()=>{
  const client=releaseRun({body:goodBody.replace("## Tests\nCI\n","")});
  const {sleeps,opts}=runOpts(client,admitOk);
  const result=await runReconcile(client,relPolicy,20,RUN_SHA,opts);
  assert.equal(result.outcome,"blocked");assert.equal(result.attempts,1);assert.deepEqual(sleeps,[]);
  assert.match(result.receipt.blockers.join("\n"),/BODY: missing ## Tests/u);
  const errors=[];
  assert.equal(reportOutcome(result,{log:()=>{},error:x=>errors.push(x)}),1);
  assert.match(errors[0],/^PR METADATA BLOCKED: receipt blockers \(after 1 attempt; not retryable\)/u);
});
test("#278 a non-retryable IDENTITY error fails on the first attempt",async()=>{
  const pr=dependencyPR({login:"human",ref:"feat/issue-9-no-marker",sha:RUN_SHA});
  const client=recordingClient(pr);
  const {sleeps,opts}=runOpts(client,admitOk,{branches:undefined});
  const result=await runReconcile(client,feOnlyPolicy,463,RUN_SHA,opts);
  assert.equal(result.outcome,"blocked");assert.equal(result.attempts,1);assert.deepEqual(sleeps,[]);
  assert.match(result.error.message,/^IDENTITY:/u);
  const errors=[];reportOutcome(result,{log:()=>{},error:x=>errors.push(x)});
  assert.match(errors[0],/^PR METADATA BLOCKED: IDENTITY: .* \(after 1 attempt; not retryable\)$/u);
});
test("#278 a newer PR head at the early SHA gate ends the run as superseded (exit 0)",async()=>{
  const client=recordingClient(dependencyPR({login:"human",ref:"feat/x",sha:NEW_SHA}));
  const {sleeps,opts}=runOpts(client,async()=>{throw new Error("must not admit");},{branches:undefined});
  const result=await runReconcile(client,feOnlyPolicy,463,RUN_SHA,opts);
  assert.equal(result.outcome,"superseded");assert.equal(result.attempts,1);assert.deepEqual(sleeps,[]);
  assert.equal(result.eventSha,RUN_SHA);assert.equal(result.currentSha,NEW_SHA);
  assert.equal(client.calls.filter(x=>x.method!=="GET").length,0);
  const logs=[];
  assert.equal(reportOutcome(result,{log:x=>logs.push(x),error:()=>assert.fail("no error line")}),0);
  assert.equal(logs.length,1);
  assert.match(logs[0],new RegExp("^::notice title=PR metadata superseded::PR METADATA SUPERSEDED: PR #463 event head "+RUN_SHA+" .*current head is "+NEW_SHA+"\\. The PR metadata run for the current head decides","u"));
});
test("#278 a head change during the run (STALE) is detected as superseded, not retried",async()=>{
  const pr=dependencyPR({login:"human",ref:"feat/x",sha:RUN_SHA});
  const client=recordingClient(pr);
  const {sleeps,opts}=runOpts(client,async()=>{pr.head={...pr.head,sha:NEW_SHA};
    throw new Error("STALE: PR head SHA changed since the invoking workflow event.");},{branches:undefined});
  const result=await runReconcile(client,feOnlyPolicy,463,RUN_SHA,opts);
  assert.equal(result.outcome,"superseded");assert.equal(result.attempts,1);assert.deepEqual(sleeps,[]);
  assert.equal(result.currentSha,NEW_SHA);
});
test("#278 an invalid event SHA of an open PR or an unreadable PR still fails",async()=>{
  for (const expected of ["","not-a-sha","A".repeat(40),undefined]) {
    const client=recordingClient(dependencyPR({login:"human",ref:"feat/x",sha:NEW_SHA}));
    const {opts}=runOpts(client,admitOk,{branches:undefined});
    const result=await runReconcile(client,feOnlyPolicy,463,expected,opts);
    assert.equal(result.outcome,"blocked",String(expected));assert.equal(result.attempts,1);
    assert.match(result.error.message,/^SHA:/u);
  }
  assert.equal(await overtakenRun({async request(){throw new TypeError("fetch failed");}},463,RUN_SHA),null);
  assert.equal(await overtakenRun(recordingClient(dependencyPR({login:"human",ref:"feat/x",sha:"zz"})),463,RUN_SHA),null);
});

// .github#278 review R1.
import {escapeCommand,RETRY_AFTER_CAP_MS} from "./pr-metadata.mjs";
import {ADMISSION_CONTRACT} from "./issue-admission.mjs";
test("#278 output lines cannot inject workflow commands",()=>{
  const lines=[];const out={log:x=>lines.push(...String(x).split("\n")),error:x=>lines.push(...String(x).split("\n"))};
  const evil="QA: PR changes UI-affecting paths (src/a\n::error::x.tsx%0A) but its body has no QA steps";
  reportOutcome({outcome:"blocked",number:20,attempts:1,receipt:{number:20,blockers:[evil,"BODY: x\r\n::warning::y"]}},out);
  reportOutcome({outcome:"blocked",number:20,attempts:3,retryable:true,error:new Error("STALE: a\n::error::x")},out);
  reportOutcome({outcome:"superseded",number:20,attempts:1,eventSha:RUN_SHA,currentSha:NEW_SHA,error:new Error("SHA: x\n::error::x")},out);
  reportOutcome({outcome:"ok",number:463,attempts:1,receipt:{number:463,status:"SKIPPED",blockers:[],
    reason:"dependabot PR (author dependabot[bot], head dependabot/x%0A::error::y\n::error::z)"}},out);
  const commands=lines.filter(line=>line.startsWith("::"));
  assert.ok(commands.length===2,JSON.stringify(commands));
  assert.match(commands[0],/^::notice title=PR metadata superseded::/u);
  assert.match(commands[1],/^::notice title=PR metadata skipped::/u);
  assert.ok(lines.some(line=>line.includes("src/a%0A::error::x.tsx%250A")),"newline and % are escaped");
  assert.equal(escapeCommand("a%b\r\nc"),"a%25b%0D%0Ac");
});
test("#278 workflow_dispatch with a wrong SHA still fails instead of ending as superseded",async()=>{
  const client=recordingClient(dependencyPR({login:"human",ref:"feat/x",sha:NEW_SHA}));
  const {opts}=runOpts(client,admitOk,{branches:undefined,eventName:"workflow_dispatch"});
  const result=await runReconcile(client,feOnlyPolicy,463,RUN_SHA,opts);
  assert.equal(result.outcome,"blocked");assert.equal(result.attempts,1);
  assert.match(result.error.message,/^SHA: event head no longer matches PR/u);
  const pr2=recordingClient(dependencyPR({login:"human",ref:"feat/x",sha:NEW_SHA}));
  const other=await runReconcile(pr2,feOnlyPolicy,463,RUN_SHA,runOpts(pr2,admitOk,{branches:undefined,eventName:"pull_request"}).opts);
  assert.equal(other.outcome,"superseded");
});
test("#278 HTTP 500, GraphQL 'Something went wrong' and GraphQL rate limits are transient",()=>{
  for (const message of ["GET /repos/x -> 500: oops","GraphQL -> 500: oops",
    "Something went wrong while executing your query. Please include `ABC` when reporting this issue.",
    "Native Development relationship state is unreadable: API rate limit already exceeded for user ID 1.",
    "RATE_LIMITED: API rate limit exceeded"])
    assert.equal(isRetryableError(new Error(message)),true,message);
  assert.equal(isRetryableError(new Error("GET /repos/x -> 403: {\"message\":\"API rate limit exceeded for x\"}")),false);
});
test("#278 the wait GitHub asked for is honoured, capped, otherwise the normal backoff",async()=>{
  const asked=(ms,wrap)=>{const e=Object.assign(new Error("POST /repos/x -> 429: slow"),{retryAfterMs:ms});return wrap?new Error("Link mutation failed: "+e.message,{cause:e}):e;};
  for (const [errors,expected] of [
    [[asked(12000)],[12000]],[[asked(12000,true)],[12000]],[[asked(90000)],[RETRY_AFTER_CAP_MS]],[[asked(500)],[2000]],
    [[new Error("POST /repos/x -> 429: slow")],[2000]],
    [[asked(20000),new Error("fetch failed")],[20000,5000]]]) { // never reused by a later attempt
    const sleeps=[];
    await runReconcile({async request(){return null;}},relPolicy,20,RUN_SHA,{sleep:async ms=>{sleeps.push(ms);},random:()=>0,log:()=>{},
      reconcile:async()=>{const e=errors.shift();if(e)throw e;return {number:20,blockers:[]};}});
    assert.deepEqual(sleeps,expected);
  }
});
test("#396 a read the client gave up on is not started over; a lost write is",async()=>{
  const gaveUp=[],lostWrite=[];
  const client=log=>new GitHubClient("t",async(url,{method})=>{log.push(method);throw new TypeError("fetch failed",{cause:Object.assign(new Error("x"),{code:"ECONNRESET"})});},{wait:async()=>{}});
  const run=(log,reconcile)=>runReconcile(client(log),relPolicy,20,RUN_SHA,{sleep:async()=>{},random:()=>0,log:()=>{},eventName:"workflow_dispatch",reconcile});
  const read=await run(gaveUp,c=>c.request("/x"));
  assert.deepEqual([read.outcome,read.attempts,read.retryable,gaveUp.length],["blocked",1,false,3],"3 requests, not 9");
  const write=await run(lostWrite,c=>c.request("/x",{method:"POST",body:{}}));
  assert.deepEqual([write.attempts,write.retryable,lostWrite.length],[3,true,3]);
  // the same inside an admission blocker, whatever the answer body holds
  for (const text of ["GET /x: fetch failed (ECONNRESET) (read failed after 3 attempts)","GET /x -> 503: (read failed after 3 attempts) a; b"])
    assert.equal(isRetryableError(new Error(repo+"#5 BLOCKED: Native Issue unreadable: "+text+"; Missing Priority")),false,text);
});

// The implementation path with the real reconcileDevelopmentLink under retry.
const REVISION="1".repeat(64);
const implBody="Task identity: "+repo+"#5\nKnowledge base: not needed — test-only\n## Summary\nx\n## Tests\nx\n## Version impact\nnone\n## Dependencies\nnone";
function implementationRun({failFirstMutation=false,mutationError=null,body=implBody,target=repo,base="master",
    prAssignees=["syllik"],issueAssignees=["syllik"],files=[]}={}){
  const P="/repos/"+target;
  const pr={number:30,node_id:"PR_30",state:"open",body,user:{login:"syllik"},
    head:{ref:"feat/issue-5-x",sha:RUN_SHA,repo:{full_name:target}},base:{ref:base,sha:"d".repeat(40),repo:{full_name:target}},
    requested_reviewers:[],requested_teams:[]};
  const state={linked:false,mutations:0};const labels=[],assignees=prAssignees.map(login=>({login}));
  const prNode={id:"PR_30",number:30,url:"https://github.com/"+target+"/pull/30",repository:{nameWithOwner:target},body};
  const client={state,queries:[],writes:[],
    async graphql(query,variables){
      client.queries.push({query,variables});
      if (query.includes("mutation AddNativeDevelopmentLink")) {
        state.mutations++;
        if (mutationError) throw mutationError;
        state.linked=true;
        if (failFirstMutation && state.mutations===1) throw new Error("GraphQL -> 502: Bad Gateway");
        return {addCloseIssueReferences:{issue:{id:"ISSUE_5",number:5,url:"u",repository:{nameWithOwner:target}}}};
      }
      const links=state.linked?[prNode]:[];
      if (query.includes("query PRNativeIdentity")) return {repository:{nameWithOwner:target,pullRequest:{number:30,
        closingIssuesReferences:{totalCount:links.length,pageInfo:{hasNextPage:false,endCursor:null},
          nodes:state.linked?[{id:"ISSUE_5",number:5,repository:{nameWithOwner:target}}]:[]}}}};
      if (query.includes("query DevelopmentLinkPullRequest")) return {repository:{nameWithOwner:target,pullRequest:prNode}};
      if (query.includes("query DevelopmentLinkTarget")) return {repository:{nameWithOwner:target,
        taskIssue:{id:"ISSUE_5",number:5,url:"u",repository:{nameWithOwner:target},
          closedByPullRequestsReferences:{totalCount:links.length,pageInfo:{hasNextPage:false,endCursor:null},nodes:links}},
        implementationPr:prNode}};
      throw new Error("unexpected graphql "+query.slice(0,60));
    },
    async listAll(path){
      if(path===P+"/pulls/30/files")return files;
      if(path===P+"/issues/30/labels")return [...labels];
      throw new Error("unexpected list "+path);},
    async request(path,opts={}){
      if(opts.method)client.writes.push(opts.method+" "+path);
      if(path===P+"/pulls/30")return pr;
      if(path===P+"/issues/5")return {number:5,state:"open",state_reason:null,assignees:issueAssignees.map(login=>({login}))};
      if(path===P+"/issues/30")return {number:30,assignees:[...assignees]};
      if(issueAssignees.some(login=>path===P+"/assignees/"+login))return null;
      if(path===P+"/issues/30/assignees"&&opts.method==="POST"){for(const login of opts.body.assignees)assignees.push({login});return {};}
      if(path===P+"/labels/pr%3Aimplementation")return {name:"pr:implementation"};
      if(path===P+"/issues/30/labels"&&opts.method==="POST"){if(!labels.length)labels.push({name:"pr:implementation"});return labels;}
      throw new Error("unexpected REST request "+path);
    }};
  return client;
}
const liveReceipt=()=>({contractVersion:ADMISSION_CONTRACT,status:"INTAKE_COMPLETE",issue:repo+"#5",revision:REVISION,
  checkedAt:new Date().toISOString(),blockers:[]});
const admitImpl=async()=>({status:"INTAKE_COMPLETE",receipts:[liveReceipt()]});
test("#278 implementation: a 502 after the link mutation applied retries into the already-linked path",async()=>{
  const client=implementationRun({failFirstMutation:true});
  const {sleeps,opts}=runOpts(client,admitImpl,{branches:undefined,readAdmission:async()=>({blockers:[],receipt:liveReceipt()})});
  const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,opts);
  assert.equal(result.outcome,"ok",result.error?.message);
  assert.equal(result.attempts,2);assert.deepEqual(sleeps,[2000]);
  assert.equal(client.state.mutations,1,"exactly one addCloseIssueReferences across attempts");
  assert.equal(result.receipt.taskIdentity,repo+"#5");
});
test("#278 implementation: a dev-link STALE with a real admission blocker is retried once, then fails",async()=>{
  const client=implementationRun();let admits=0;
  const {sleeps,opts}=runOpts(client,async()=>{
    if(++admits===1)return admitImpl();
    throw new Error(repo+"#5 BLOCKED: Issue Priority is missing");
  },{branches:undefined,readAdmission:async()=>({blockers:["Issue Priority is missing"],receipt:liveReceipt()})});
  const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,opts);
  assert.equal(result.outcome,"blocked");assert.equal(result.attempts,2);assert.equal(result.retryable,false);
  assert.deepEqual(sleeps,[2000]);
  assert.equal(client.state.mutations,0);
  assert.match(result.error.message,/BLOCKED: Issue Priority is missing$/u);
});
test("#278 reportOutcome prints the SKIPPED receipt and exits 0",async()=>{
  const client=recordingClient(dependencyPR());
  const result=await runReconcile(client,feOnlyPolicy,463,RUN_SHA,runOpts(client,admitOk,{branches:undefined}).opts);
  assert.equal(result.outcome,"ok");
  const logs=[];
  assert.equal(reportOutcome(result,{log:x=>logs.push(x),error:()=>assert.fail("no error")}),0);
  assert.equal(JSON.parse(logs[0]).status,"SKIPPED");
  assert.match(logs[1],/^PR METADATA SKIPPED: PR #463 is a dependabot PR/u);
  assert.match(logs[2],/^::notice title=PR metadata skipped::PR METADATA SKIPPED: /u);
});

test("#278 no new attempt starts past the retry budget",async()=>{
  let clock=0;const sleeps=[];let calls=0;
  const result=await runReconcile({async request(){return null;}},relPolicy,20,RUN_SHA,{sleep:async ms=>{sleeps.push(ms);clock+=ms;},
    random:()=>0,log:()=>{},now:()=>clock,budgetMs:6*60_000,
    reconcile:async()=>{calls++;clock+=6*60_000-1000;throw new Error("fetch failed");}}); // 5:59 elapsed + 2 s wait > 6 min
  assert.equal(calls,1);assert.deepEqual(sleeps,[]);
  assert.equal(result.outcome,"blocked");assert.equal(result.budgetExhausted,true);
  const errors=[];reportOutcome(result,{log:()=>{},error:x=>errors.push(x)});
  assert.match(errors[0],/^PR METADATA BLOCKED: fetch failed \(after 1 attempt; retry budget exhausted\)$/u);
  clock=0;calls=0;
  const within=await runReconcile({async request(){return null;}},relPolicy,20,RUN_SHA,{sleep:async ms=>{clock+=ms;},
    random:()=>0,log:()=>{},now:()=>clock,
    reconcile:async()=>{if(++calls===1){clock+=60_000;throw new Error("fetch failed");}return {number:20,blockers:[]};}});
  assert.equal(within.outcome,"ok");assert.equal(within.attempts,2);
});

// GitHub caps the user-linked Development references of one Issue (chipin-frontend#1215).
const LIMIT_ERROR="Issue exceeds manual reference limit";
const limitOpts=client=>runOpts(client,admitImpl,{branches:undefined,readAdmission:async()=>({blockers:[],receipt:liveReceipt()})});
test("reference limit: the native link is skipped, the check passes with a warning and the rest still runs",async()=>{
  const client=implementationRun({mutationError:new Error(LIMIT_ERROR)});
  const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,limitOpts(client).opts);
  assert.equal(result.outcome,"ok",result.error?.message);
  assert.equal(result.attempts,1);assert.equal(client.state.mutations,1);
  assert.equal(result.receipt.taskIdentity,repo+"#5");
  assert.deepEqual(result.receipt.developmentLink,{status:"skipped-reference-limit",issue:repo+"#5"});
  assert.deepEqual(result.receipt.blockers,[]);
  const logs=[];
  assert.equal(reportOutcome(result,{log:x=>logs.push(x),error:()=>assert.fail("no error")}),0);
  const warning=logs.find(x=>x.startsWith("::warning title=Development link skipped (GitHub limit)::"));
  assert.ok(warning,logs.join("\n"));
  assert.match(warning,/manual reference limit is reached on ChipIn-one\/chipin-frontend#5; PR #30 maps to it through its Task identity line only/u);
});
test("reference limit: also matched from GitHubClient's joined GraphQL error list",async()=>{
  const client=implementationRun({mutationError:new Error(LIMIT_ERROR+".; "+LIMIT_ERROR)});
  const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,limitOpts(client).opts);
  assert.equal(result.outcome,"ok",result.error?.message);
  assert.equal(result.receipt.developmentLink.status,"skipped-reference-limit");
});
test("reference limit: permission, mixed and HTTP mutation errors still block",async()=>{
  for (const message of ["Resource not accessible by integration",LIMIT_ERROR+"; Resource not accessible by integration",
    "GraphQL -> 403: "+LIMIT_ERROR,"FORBIDDEN"]) {
    const client=implementationRun({mutationError:new Error(message)});
    const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,limitOpts(client).opts);
    assert.equal(result.outcome,"blocked",message);
    assert.match(result.error.message,/Native Development link mutation failed .*addCloseIssueReferences capability/u);
    const errors=[];
    assert.equal(reportOutcome(result,{log:()=>{},error:x=>errors.push(x)}),1);
    assert.match(errors[0],/^PR METADATA BLOCKED: Native Development link mutation failed/u);
  }
});
test("reference limit: a normal link is unchanged (linked, no warning)",async()=>{
  const client=implementationRun();
  const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,limitOpts(client).opts);
  assert.equal(result.outcome,"ok",result.error?.message);
  assert.deepEqual(result.receipt.developmentLink,{status:"linked",issue:repo+"#5"});
  assert.equal(result.receipt.developmentLinkNotices,undefined);
  const logs=[];
  assert.equal(reportOutcome(result,{log:x=>logs.push(x),error:()=>assert.fail("no error")}),0);
  assert.equal(logs.some(x=>x.startsWith("::warning")),false);
});
test("reference limit: a conflicting native link on the PR still blocks",async()=>{
  const client=implementationRun({mutationError:new Error(LIMIT_ERROR)});
  const graphql=client.graphql;
  // The conflicting link appears only after the skipped mutation, so the post-skip guard must catch it.
  client.graphql=async(query,vars)=>query.includes("query PRNativeIdentity") && client.state.mutations>=1
    ?{repository:{nameWithOwner:repo,pullRequest:{number:30,closingIssuesReferences:{totalCount:1,
      pageInfo:{hasNextPage:false,endCursor:null},nodes:[{id:"ISSUE_9",number:9,repository:{nameWithOwner:repo}}]}}}}
    :graphql(query,vars);
  const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,limitOpts(client).opts);
  assert.equal(result.outcome,"blocked");
  assert.equal(client.state.mutations,1);
  assert.match(result.error.message,/NATIVE_IDENTITY: PR has a conflicting native linked Issue/u);
});
test("reference limit: a transient failure after the skip retries into the same skip",async()=>{
  const client=implementationRun({mutationError:new Error(LIMIT_ERROR)});
  const request=client.request;let issueReads=0;
  client.request=async(path,opts)=>{
    if(path==="/repos/"+repo+"/issues/5" && ++issueReads===1) throw new Error("GitHub API GET "+path+" -> 502: Bad Gateway");
    return request(path,opts);
  };
  const {sleeps,opts}=limitOpts(client);
  const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,opts);
  assert.equal(result.outcome,"ok",result.error?.message);
  assert.equal(result.attempts,2);assert.deepEqual(sleeps,[2000]);
  assert.equal(client.state.mutations,2);
  assert.equal(result.receipt.developmentLink.status,"skipped-reference-limit");
});

// .github#390: every frontend implementation PR states its knowledge-base decision in one line.
import {knowledgeBaseGap} from "./pr-metadata.mjs";
const KB_LINK="Knowledge base: ChipIn-one/chipin-knowledge-base#61";
test("#390 the two valid knowledge-base forms pass, with either dash",()=>{
  for (const body of [KB_LINK,"## Summary\r\nx\r\n"+KB_LINK+"\r\n","  "+KB_LINK+"  ",
    "Knowledge base: not needed — internal refactor","Knowledge base: not needed - CI only",
    "Knowledge base: not needed — removed the <Avatar> wrapper",
    KB_LINK+"\n```\nKnowledge base: not needed — example\n```\n<!--\nKnowledge base: anything\n-->"])
    assert.equal(knowledgeBaseGap(body),null,JSON.stringify(body));
});
test("#390 a missing, repeated or malformed knowledge-base line is a blocker that names both forms",()=>{
  const forms="use `Knowledge base: ChipIn-one/chipin-knowledge-base#<n>` or `Knowledge base: not needed — <reason>`";
  const blocked=(body,start)=>{
    const gap=knowledgeBaseGap(body);
    assert.ok(gap?.startsWith("BODY: "+start),JSON.stringify(body)+" => "+gap);
    assert.ok(gap.includes(forms),gap);
  };
  for (const body of ["",null,"## Summary\nThe Knowledge base: line is missing","```\n"+KB_LINK+"\n```","<!--\n"+KB_LINK+"\n-->","<!-- "+KB_LINK+" -->"])
    blocked(body,"missing Knowledge base: line");
  for (const body of [KB_LINK+"\n"+KB_LINK,KB_LINK+"\nKnowledge base: not needed — docs-only",KB_LINK+"\nKnowledge base:"])
    blocked(body,"2 Knowledge base: lines");
  for (const value of [""," "," yes"," #61"," ChipIn-one/chipin-knowledge-base#0"," ChipIn-one/chipin-knowledge-base#<n>"," ChipIn-one/chipin-frontend#61",
    " ChipIn-one/chipin-knowledge-base#61, #62"," https://github.com/ChipIn-one/chipin-knowledge-base/pull/61","ChipIn-one/chipin-knowledge-base#61",
    " not needed"," not needed —"," not needed - "," not needed: CI only"," not needed—CI only"," Not needed — CI only",
    " not needed — <reason>"," not needed — reason"," not needed — TBD"," not needed — n/a."," not needed — none"," not needed — ..."," not needed — <!-- why -->"," not needed — <!-- why"])
    blocked("Knowledge base:"+value,"invalid Knowledge base: line");
});
test("#390 reconcilePR blocks an implementation PR without the line; release and Dependabot PRs are not asked for it",async()=>{
  const run=body=>{const client=implementationRun({body});return runReconcile(client,feOnlyPolicy,30,RUN_SHA,limitOpts(client).opts);};
  const ok=await run(implBody);
  assert.equal(ok.outcome,"ok",ok.error?.message);assert.deepEqual(ok.receipt.blockers,[]);
  const missing=await run(implBody.replace(/Knowledge base:.*\n/u,""));
  assert.equal(missing.outcome,"blocked");assert.equal(missing.attempts,1);
  assert.equal(missing.receipt.blockers.length,1);assert.match(missing.receipt.blockers[0],/^BODY: missing Knowledge base: line/u);
  const release=releaseRun();
  assert.equal((await runReconcile(release,relPolicy,20,RUN_SHA,runOpts(release,admitOk).opts)).outcome,"ok");
  const dependabot=recordingClient(dependencyPR());
  assert.equal((await runReconcile(dependabot,feOnlyPolicy,463,RUN_SHA,runOpts(dependabot,admitOk,{branches:undefined}).opts)).receipt.status,"SKIPPED");
});

// .github#393: an event run whose PR is closed or merged ends as a notice, judged by the PR's own state.
const NOT_NEEDED="::notice title=PR metadata not needed::PR METADATA CLOSED: PR #";
function assertClosedNotice(result,text) {
  assert.equal(result.outcome,"closed",result.error?.message);
  const logs=[];
  assert.equal(reportOutcome(result,{log:x=>logs.push(x),error:()=>assert.fail("no error line")}),0);
  assert.equal(logs.length,1);
  assert.ok(logs[0].startsWith(NOT_NEEDED+result.number+" is "+text),logs[0]);
}
function assertRed(result,pattern) {
  assert.equal(result.outcome,"blocked");
  const errors=[];
  assert.equal(reportOutcome(result,{log:()=>{},error:x=>errors.push(x)}),1);
  assert.match(errors[0],pattern);
}
const merge=pr=>Object.assign(pr,{state:"closed",merged:true,merged_at:"2026-12-22T12:00:00Z"});
test("#393 a PR closed or merged before the start is a notice, also with a changed head or no event SHA",async()=>{
  const human=dependencyPR({login:"human",ref:"feat/x",sha:RUN_SHA});
  for (const [fields,sha,text] of [[{state:"closed",merged:true},RUN_SHA,"merged;"],[{state:"closed",merged:false},RUN_SHA,"closed without a merge;"],
    [{state:"closed",merged_at:"2026-12-22T12:00:00Z"},NEW_SHA,"merged;"],[{state:"closed",merged:true},"","merged;"]]) {
    const client=recordingClient({...human,...fields});
    const {sleeps,opts}=runOpts(client,async()=>{throw new Error("must not admit");},{branches:undefined,eventName:"workflow_run"});
    const result=await runReconcile(client,feOnlyPolicy,463,sha,opts);
    assertClosedNotice(result,text);
    assert.equal(result.error.message,"PR: not open");
    assert.equal(result.attempts,1);assert.deepEqual(sleeps,[]);
    assert.equal(client.calls.filter(x=>x.method!=="GET").length,0);
  }
});
test("#393 a PR merged during the work is a notice whatever the error says, and nothing is written",async()=>{
  for (const message of ["STALE: PR identity/body/owner or branch changed during admission.","PR identity/state mismatch or unreadable.","fetch failed"]) {
    const client=releaseRun();
    const {sleeps,opts}=runOpts(client,async()=>{merge(client.pr);throw new Error(message);},{eventName:"pull_request"});
    const result=await runReconcile(client,relPolicy,20,RUN_SHA,opts);
    assertClosedNotice(result,"merged;");
    assert.equal(result.error.message,message);
    assert.deepEqual(sleeps,[]);assert.deepEqual(client.writes,[]);
  }
});
test("#393 a STALE attempt retried into a merged PR is a notice",async()=>{
  const client=releaseRun();
  const {sleeps,opts}=runOpts(client,async()=>{throw new Error("STALE admission receipt.");},{eventName:"workflow_run"});
  const result=await runReconcile(client,relPolicy,20,RUN_SHA,{...opts,sleep:async ms=>{sleeps.push(ms);merge(client.pr);}});
  assertClosedNotice(result,"merged;");
  assert.equal(result.attempts,2);assert.deepEqual(sleeps,[2000]);assert.deepEqual(client.writes,[]);
});
// A release run with an owner and a reviewer still to be written; onRequest may close the PR at any request.
function writingRun(onRequest) {
  const P="/repos/"+repo,base=releaseRun(),{pr}=base;
  pr.base.sha=CI_BASE;
  const assignees=[];
  const reads={
    ["/branches/main"]:()=>classicBranch("main","main-ci"),
    ["/rules/branches/main?per_page=100"]:()=>[],
    ["/commits/"+RUN_SHA+"/check-runs?per_page=100&filter=latest"]:()=>({total_count:1,check_runs:[{id:2,name:"main-ci",
      app:{id:15368,slug:"github-actions"},head_sha:RUN_SHA,status:"completed",conclusion:"success",
      details_url:"https://github.com/"+repo+"/actions/runs/1/job/2"}]}),
    ["/actions/runs/1"]:()=>({id:1,repository:{full_name:repo},path:".github/workflows/main-ci.yml",event:"pull_request",
      head_sha:RUN_SHA,head_branch:"dev",status:"completed",conclusion:"success",
      pull_requests:[{number:20,head:{sha:RUN_SHA,ref:"dev"},base:{ref:"main",sha:CI_BASE}}]}),
    ["/assignees/boss"]:()=>({}),
    ["/collaborators/helper/permission"]:()=>({permission:"write"}),
  };
  const seen={closed:false,writesAfter:[],pulls:0};
  const client={pr,writes:base.writes,seen,graphql:base.graphql,
    async listAll(path){return path.endsWith("/reviews")?[]:base.listAll(path);},
    async request(path,opts={}) {
      const key=path.slice(P.length);
      if (key==="/pulls/20") seen.pulls++;
      const fail=onRequest(key,opts,client);
      if (opts.method && seen.closed) seen.writesAfter.push(key);
      if (fail) throw fail;
      if (["/pulls/20","/issues/20"].includes(key) && pr.state==="closed") seen.closed=true;
      if (key==="/issues/20") return {number:20,state:pr.state,assignees:[...assignees]};
      if (key==="/issues/20/assignees") {base.writes.push("POST "+path);assignees.push({login:"boss"});return {};}
      if (key==="/pulls/20/requested_reviewers") {base.writes.push("POST "+path);pr.requested_reviewers=[{login:"helper"}];return {};}
      if (reads[key]) return reads[key]();
      return base.request(path,opts);
    }};
  return client;
}
const writingPolicy={...relPolicy,ownerPolicy:{...relPolicy.ownerPolicy,releaseOwner:"boss"},reviewerPolicy:{implementation:[],release:["helper"]}};
const runWriting=(client,eventName="workflow_run")=>runReconcile(client,writingPolicy,20,RUN_SHA,runOpts(client,admitOk,{eventName}).opts);
test("#393 nothing is written after any read that shows the PR closed",async()=>{
  let total=0;
  const open=writingRun(key=>{if(["/pulls/20","/issues/20"].includes(key))total++;});
  const fine=await runWriting(open);
  assert.equal(fine.outcome,"ok",fine.error?.message??fine.receipt?.blockers.join());
  assert.deepEqual(open.writes.map(x=>x.split("/").pop()),["labels","assignees","requested_reviewers"]);
  assert.ok(total>=7,"PR reads: "+total);
  for (let at=1;at<=total;at++) {
    let count=0;
    const client=writingRun((key,opts,self)=>{if(["/pulls/20","/issues/20"].includes(key)&&++count===at)merge(self.pr);});
    assertClosedNotice(await runWriting(client),"merged;");
    assert.deepEqual(client.seen.writesAfter,[],"closed at PR read "+at);
  }
});
test("#393 implementation: no Development link or label is written after any read that shows the PR closed",async()=>{
  let total=1;
  for (let at=0;at<=total;at++) { // 0: the PR stays open, only counts the reads
    const base=implementationRun();let reads=0,closed=false;const after=[],writes=[];
    const note=what=>{writes.push(what);if(closed)after.push(what);};
    const client={...base,
      async graphql(query,...rest){if(query.includes("mutation AddNative"))note("link");return base.graphql(query,...rest);},
      async request(path,opts={}) {
        if (opts.method) note(path);
        const value=await base.request(path,opts);
        if (path.endsWith("/pulls/30") && ++reads===at) {merge(value);closed=true;}
        return value;
      }};
    const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,
      runOpts(client,admitImpl,{branches:undefined,eventName:"workflow_run",readAdmission:async()=>({blockers:[],receipt:liveReceipt()})}).opts);
    if (at===0) {total=reads;assert.equal(result.outcome,"ok",result.error?.message);assert.equal(writes.length,2);assert.equal(writes[0],"link");continue;}
    assertClosedNotice(result,"merged;");
    assert.deepEqual(after,[],"closed at PR read "+at);
  }
  assert.ok(total>=5,"PR reads: "+total);
});
test("#393 a write that fails because the PR was merged meanwhile is a notice; on an open PR it stays red",async()=>{
  const refused=new Error("POST /x -> 422: Validation Failed");
  for (const target of ["/issues/20/labels","/issues/20/assignees","/pulls/20/requested_reviewers"]) {
    const failing=close=>writingRun((key,opts,self)=>{
      if(key!==target||opts.method!=="POST")return null;
      if(close)merge(self.pr);
      return refused;});
    const closed=await runWriting(failing(true));
    assertClosedNotice(closed,"merged;");
    assertRed(await runWriting(failing(false)),/422: Validation Failed/u);
    assertRed(await runWriting(failing(true),"workflow_dispatch"),/^PR METADATA BLOCKED: /u);
  }
});
test("#393 receipt blockers: a notice only when the PR is closed by the fresh read",async()=>{
  const receipt={number:20,blockers:["QA: no steps\n::error::x"]};
  const run=(request,eventName="workflow_run")=>runReconcile({request},relPolicy,20,RUN_SHA,{reconcile:async()=>receipt,eventName});
  const closed=await run(async()=>({number:20,state:"closed",merged:false}));
  assertClosedNotice(closed,"closed without a merge; this check no longer applies (this run stopped on: QA: no steps%0A::error::x)");
  assertRed(await run(async()=>({number:20,state:"open",head:{sha:RUN_SHA}})),/receipt blockers/u);
  assertRed(await run(async()=>({number:20,state:"open",head:{sha:NEW_SHA}})),/receipt blockers/u);
  assertRed(await run(async()=>{throw new TypeError("fetch failed");}),/receipt blockers/u);
  assertRed(await run(async()=>({number:20,state:"closed"}),"workflow_dispatch"),/receipt blockers/u);
});
test("#393 a requested team counts as a manual reviewer: no reviewer is requested",async()=>{
  const client=writingRun(()=>null);
  client.pr.requested_teams=[{slug:"x"}];
  const result=await runWriting(client);
  assert.equal(result.outcome,"ok",result.error?.message??result.receipt?.blockers.join());
  assert.deepEqual(client.writes.map(x=>x.split("/").pop()),["labels","assignees"]);
});
test("#393 a skipped Development link is still reported when the PR is merged after the skip",async()=>{
  const LIMIT="::warning title=Development link skipped (GitHub limit)::Native Development link skipped: ";
  // Merged at once (thrown), after a failed attempt (the next one sees only a closed PR), or with a receipt blocker.
  for (const [when,body,attempts] of [["now",implBody,1],["retry",implBody,2],["receipt",implBody.replace("## Tests\nx\n",""),1]]) {
    const client=implementationRun({mutationError:new Error(LIMIT_ERROR),body}),{request}=client;
    let reads=0,pr;
    client.request=async(path,opts)=>{
      if (path.endsWith("/issues/5")) {
        if (when==="now") merge(pr);
        if (when==="retry") throw new Error("fetch failed");
      }
      const value=await request(path,opts);
      if (path.endsWith("/pulls/30")) {pr=value;reads++;}
      return value;
    };
    if (when==="receipt") { // count the reads of a run that stays open, then merge at the fresh read after them
      await runReconcile(client,feOnlyPolicy,30,RUN_SHA,{...limitOpts(client).opts,eventName:"workflow_dispatch"});
      const last=reads,counted=client.request;reads=0;
      client.request=async(path,opts)=>{if(path.endsWith("/pulls/30")&&reads===last)merge(pr);return counted(path,opts);};
    }
    const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,{...limitOpts(client).opts,sleep:async()=>{merge(pr);}});
    assert.equal(result.outcome,"closed",when);assert.equal(result.attempts,attempts,when);
    assert.equal(Boolean(result.receipt),when==="receipt",when);
    const logs=[];
    assert.equal(reportOutcome(result,{log:x=>logs.push(x),error:()=>assert.fail("no error line")}),0);
    assert.equal(logs.length,2,when);
    assert.ok(logs[0].startsWith(NOT_NEEDED+"30 is merged;"),logs[0]);assert.ok(logs[1].startsWith(LIMIT),logs[1]);
  }
});
test("#393 a link confirmed by a later attempt drops the skip warning of an earlier one",async()=>{
  const client=implementationRun({mutationError:new Error(LIMIT_ERROR)}),{request}=client;let issueReads=0,pr;
  client.request=async(path,opts)=>{
    if (path.endsWith("/issues/5")) {
      if (++issueReads===1) {client.state.linked=true;throw new Error("fetch failed");}
      merge(pr);
    }
    const value=await request(path,opts);
    if (path.endsWith("/pulls/30")) pr=value;
    return value;
  };
  const result=await runReconcile(client,feOnlyPolicy,30,RUN_SHA,limitOpts(client).opts);
  assert.equal(result.attempts,2);
  assertClosedNotice(result,"merged;"); // exactly one line
});
test("#393 workflow_dispatch for a closed PR still fails",async()=>{
  const client=recordingClient(merge(dependencyPR({login:"human",ref:"feat/x",sha:RUN_SHA})));
  const {opts}=runOpts(client,admitOk,{branches:undefined,eventName:"workflow_dispatch"});
  assertRed(await runReconcile(client,feOnlyPolicy,463,RUN_SHA,opts),/^PR METADATA BLOCKED: PR: not open \(after 1 attempt; not retryable\)$/u);
});
test("#393 an unreadable PR still fails",async()=>{
  const closed=merge(dependencyPR({login:"human",ref:"feat/x",sha:RUN_SHA}));
  const failWith=error=>async()=>{throw error;};
  for (const [request,pattern] of [
    [failWith(new Error("GET /x -> 404: Not Found")),/404/u],[failWith(new Error("GET /x -> 403: Forbidden")),/403/u],
    [failWith(new TypeError("fetch failed")),/fetch failed \(after 3 attempts; retries exhausted\)/u],
    [async()=>null,/PR: unreadable \(/u],[async()=>({...closed,number:464}),/PR: unreadable \(/u],
    [async()=>({...closed,state:undefined}),/PR: unreadable \(/u]]) {
    const client={request};
    const {opts}=runOpts(client,admitOk,{branches:undefined,eventName:"workflow_run"});
    assertRed(await runReconcile(client,feOnlyPolicy,463,RUN_SHA,opts),pattern);
  }
});
test("#393 when the fresh read fails, the original error stays and the run is red",async()=>{
  const closed=merge(dependencyPR({login:"human",ref:"feat/x",sha:RUN_SHA}));let reads=0;
  const client={async request(){if(++reads===1)return closed;throw new TypeError("fetch failed");}};
  const {opts}=runOpts(client,admitOk,{branches:undefined,eventName:"workflow_run"});
  assertRed(await runReconcile(client,feOnlyPolicy,463,RUN_SHA,opts),/^PR METADATA BLOCKED: PR: not open \(after 1 attempt/u);
  assert.equal(reads,2);
});

// .github#248: the same reconciler for every registry repository with prMetadata: required.
import {repositoryContext,repositoryPolicy,verifyRelease} from "./pr-metadata.mjs";
import {listRepositories,loadRegistry} from "./registry.mjs";
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
const BE="ChipIn-one/chipin-backend";
const beContext=repositoryContext(BE);
const bePolicy=repositoryPolicy(shippedConfig,BE);
const beBody=implBody.replaceAll(repo,BE);
const beReceipt=()=>({...liveReceipt(),issue:BE+"#5"});
function backendRun(options={},policy=bePolicy) {
  const client=implementationRun({target:BE,base:"develop",body:beBody,prAssignees:[],issueAssignees:["other-human","olegbal"],...options});
  const seen={admit:[],read:[]};
  const {opts}=runOpts(client,async args=>{seen.admit.push(args);return {status:"INTAKE_COMPLETE",receipts:[beReceipt()]};},
    {branches:undefined,readAdmission:async args=>{seen.read.push(args);return {blockers:[],receipt:beReceipt()};}});
  return {client,seen,run:()=>runReconcile(client,policy,30,RUN_SHA,opts)};
}
test("#248 the whole reconcile works for chipin-backend: base develop, owner olegbal, no reviewer, no QA blocker",async()=>{
  // a path the frontend QA policy would count: the backend has no QA policy, so the files are not even read
  const {client,seen,run}=backendRun({files:[{filename:"apps/app/src/App.tsx"}]});
  const listed=[],listAll=client.listAll;
  client.listAll=async path=>{listed.push(path);return listAll(path);};
  const result=await run();
  assert.equal(result.outcome,"ok",result.error?.message??result.receipt?.blockers.join("; "));
  assert.equal(result.receipt.kind,"implementation");
  assert.equal(result.receipt.taskIdentity,BE+"#5");
  assert.deepEqual(result.receipt.developmentLink,{status:"linked",issue:BE+"#5"});
  assert.deepEqual(result.receipt.project,{status:"issues-only",number:loadRegistry().project.number});
  assert.deepEqual(client.writes,["POST /repos/"+BE+"/issues/30/labels","POST /repos/"+BE+"/issues/30/assignees"]);
  assert.deepEqual((await client.request("/repos/"+BE+"/issues/30")).assignees,[{login:"olegbal"}]);
  assert.ok(listed.length>0 && !listed.some(path=>path.endsWith("/files")),listed.join(" "));
  assert.deepEqual(seen.admit.map(x=>x.repository),[BE,BE]);
  assert.deepEqual(seen.read.map(x=>[x.repository,x.selectedOwner]),[[BE,"olegbal"]]);
});
test("#248 owner and repository name reach GraphQL as variables only",async()=>{
  const backend=backendRun();
  assert.equal((await backend.run()).outcome,"ok");
  const frontend=implementationRun();
  assert.equal((await runReconcile(frontend,feOnlyPolicy,30,RUN_SHA,limitOpts(frontend).opts)).outcome,"ok");
  for (const [client,name] of [[backend.client,"chipin-backend"],[frontend,"chipin-frontend"]]) {
    const native=client.queries.filter(x=>x.query.includes("query PRNativeIdentity"));
    assert.equal(native.length,2);
    for (const {query,variables} of native) {
      assert.deepEqual(variables,{owner:"ChipIn-one",name,number:30,after:null});
      assert.match(query,/repository\(owner:\$owner,name:\$name\)/u);
    }
    for (const {query} of client.queries) assert.doesNotMatch(query,/ChipIn-one|chipin-(?:front|back)end/u);
  }
});
test("#248 the Knowledge base line is required in the backend and goes away with knowledgeBaseLine: false",async()=>{
  const body=beBody.replace(/Knowledge base:.*\n/u,"");
  const required=await backendRun({body}).run();
  assert.equal(shippedConfig.repositories[BE].knowledgeBaseLine,true);
  assert.equal(required.outcome,"blocked");
  assert.deepEqual(required.receipt.blockers.map(x=>x.split(";")[0]),["BODY: missing Knowledge base: line on its own"]);
  const config=structuredClone(shippedConfig);
  config.repositories[BE].knowledgeBaseLine=false;
  const off=await backendRun({body},repositoryPolicy(config,BE)).run();
  assert.equal(off.outcome,"ok",off.error?.message);
  assert.deepEqual(off.receipt.blockers,[]);
  // the switch belongs to one repository
  assert.notEqual(repositoryPolicy(config,repo).knowledgeBaseLine,false);
});
test("#248 a PR or identity of another repository is refused both ways, without a write",async()=>{
  const at=(full,base)=>({base:{ref:base,repo:{full_name:full}},head:{ref:"feat/x",repo:{full_name:full}}});
  assert.equal(classifyPR(at(BE,"develop"),undefined,beContext),"implementation");
  assert.throws(()=>classifyPR(at(repo,"develop"),undefined,beContext),/^Error: SCOPE: same-repo backend PR only$/u);
  assert.throws(()=>classifyPR(at(BE,"master")),/^Error: SCOPE: same-repo frontend PR only$/u);
  assert.throws(()=>classifyPR({...at(BE,"develop"),base:at(repo,"develop").base},undefined,beContext),/^Error: SCOPE:/u,"foreign base, own head");
  assert.throws(()=>classifyPR(at(BE,"master"),undefined,beContext),/^Error: ROUTE: only implementation→develop$/u);
  assert.equal(implementationIdentity("Task identity: "+BE+"#7",beContext).canonical,BE+"#7");
  assert.throws(()=>implementationIdentity("Task identity: "+repo+"#7",beContext),/^Error: IDENTITY: exactly one canonical backend Task identity line required$/u);
  assert.throws(()=>implementationIdentity("Task identity: "+BE+"#7"),/^Error: IDENTITY: exactly one canonical frontend Task identity line required$/u);
  const backend=backendRun({body:implBody});
  const crossed=await backend.run();
  assert.match(crossed.error.message,/^IDENTITY:/u);
  assert.deepEqual(backend.client.writes,[]);assert.equal(backend.client.state.mutations,0);
  const frontend=implementationRun({body:beBody});
  const back=await runReconcile(frontend,feOnlyPolicy,30,RUN_SHA,limitOpts(frontend).opts);
  assert.match(back.error.message,/^IDENTITY:/u);
  assert.deepEqual(frontend.writes,[]);assert.equal(frontend.state.mutations,0);
  // a native link to an Issue of another repository
  const foreign={async graphql(){return {repository:{nameWithOwner:BE,pullRequest:{number:10,closingIssuesReferences:{totalCount:1,
    pageInfo:{hasNextPage:false,endCursor:null},nodes:[{id:"I",number:5,repository:{nameWithOwner:repo}}]}}}};}};
  await assert.rejects(assertSingleNativeIssue(foreign,10,5,false,beContext),/NATIVE_IDENTITY: unreadable/u);
  await assert.rejects(assertSingleNativeIssue(foreign,10,5),/NATIVE_IDENTITY: PR linked-Issue read is unavailable/u);
});
test("#248 release references and the closed or superseded read stay in the given repository",async()=>{
  const list=full=>"Included implementation PRs: "+full+"#1\nIncluded Issues: "+full+"#5";
  assert.deepEqual(releaseReferences(list(BE),beContext),{prs:[1],issues:[5]});
  assert.throws(()=>releaseReferences(list(repo),beContext),/RELEASE: invalid/u);
  assert.throws(()=>releaseReferences(list(BE)),/RELEASE: invalid/u);
  const seen=[];
  const client={async request(path){seen.push(path);return {number:1,state:"closed",merged_at:"x",base:{ref:"develop"},body:"Task identity: "+BE+"#5"};},
    async graphql(query,variables){seen.push(variables.owner+"/"+variables.name);return {repository:{nameWithOwner:BE,pullRequest:{number:1,
      closingIssuesReferences:{totalCount:1,pageInfo:{hasNextPage:false,endCursor:null},nodes:[{id:"I",number:5,repository:{nameWithOwner:BE}}]}}}};}};
  await verifyRelease(client,{prs:[1],issues:[5]},undefined,beContext);
  assert.equal((await overtakenRun(client,1,RUN_SHA,beContext)).outcome,"closed");
  assert.deepEqual(seen,["/repos/"+BE+"/pulls/1",BE,"/repos/"+BE+"/pulls/1"]);
});
test("#248 the backend's closed and release runs read only the backend",async()=>{
  const reads=[];
  const closed={async request(path){reads.push(path);
    if(path==="/repos/"+BE+"/pulls/30")return {number:30,state:"closed",merged:true,user:{login:"human"},head:{ref:"feat/x",sha:RUN_SHA}};
    throw new Error("unexpected "+path);}};
  const quiet={sleep:async()=>{},log:()=>{},eventName:"workflow_run"};
  assert.equal((await runReconcile(closed,bePolicy,30,RUN_SHA,quiet)).outcome,"closed");
  assert.equal((await runReconcile(closed,bePolicy,30,RUN_SHA,{...quiet,reconcile:async()=>({number:30,blockers:["x"]})})).outcome,"closed");
  assert.equal(reads.length,3);
  // a layout with a promotion branch, which the live backend record does not have
  const layout={default:"main",integration:"develop",promotion:"main"},P="/repos/"+BE,labels=[];
  const pr={number:20,node_id:"PR_20",state:"open",body:goodBody.replaceAll(repo,BE),user:{login:"human"},requested_reviewers:[],
    head:{ref:"develop",sha:RUN_SHA,repo:{full_name:BE}},base:{ref:"main",repo:{full_name:BE}}};
  const client={
    async graphql(query,{owner,name}){assert.equal(owner+"/"+name,BE);return {repository:{nameWithOwner:BE,pullRequest:{number:10,
      closingIssuesReferences:{totalCount:1,pageInfo:{hasNextPage:false,endCursor:null},nodes:[{id:"ISSUE_5",number:5,repository:{nameWithOwner:BE}}]}}}};},
    async listAll(path){assert.equal(path,P+"/issues/20/labels");return [...labels];},
    async request(path,opts={}){
      if(path===P+"/pulls/20")return pr;
      if(path===P+"/pulls/10")return {number:10,merged_at:"x",base:{ref:"develop"},body:"Task identity: "+BE+"#5"};
      if(path===P+"/issues/20")return {number:20,assignees:[{login:"human"}]};
      if(path===P+"/labels/pr%3Arelease")return {name:"pr:release"};
      if(path===P+"/issues/20/labels"&&opts.method==="POST"){labels.push({name:"pr:release"});return labels;}
      throw new Error("unexpected "+path);
    }};
  const release=await reconcilePR(client,bePolicy,20,RUN_SHA,{admissionClient:client,admissionConfig:{},branches:layout,admit:admitOk});
  assert.equal(release.kind,"release");assert.deepEqual(release.blockers,[]);
});
// A registry with one more repository whose name has a regular-expression character.
const dotted="ChipIn-one/chip.in";
const customRegistry=(record={})=>({project:{number:5},repositories:[{repository:dotted,owner:"syllik",
  branches:{default:"master",integration:"master",promotion:null},capabilities:{prMetadata:"required"},...record}]});
test("#248 a repository name is literal text in every pattern",async()=>{
  const context=repositoryContext(dotted,customRegistry());
  assert.equal(context.taskRef.test(dotted+"#1"),true);
  assert.equal(context.taskRef.test("ChipIn-one/chipXin#1"),false);
  assert.equal(context.jobUrl.test("https://github.com/"+dotted+"/actions/runs/3/job/2"),true);
  assert.equal(context.jobUrl.test("https://github.com/ChipIn-one/chipXin/actions/runs/3/job/2"),false);
  assert.equal(context.jobUrl.test("https://github.com/"+repo+"/actions/runs/3/job/2"),false);
});
test("#248 a repository without trusted CI workflows never gets a review request",async()=>{
  await assert.rejects(requiredShaCIGreen({async request(path){throw new Error("must not read "+path);}},
    {...masterPR,base:{ref:"develop",sha:CI_BASE}},beContext),/^Error: REVIEW_CI: no trusted CI workflows for ChipIn-one\/chipin-backend$/u);
  const config=structuredClone(shippedConfig);
  config.repositories[BE].reviewerPolicy.implementation=["reviewer"];
  const {client,run}=backendRun({},repositoryPolicy(config,BE));
  const result=await run();
  assert.equal(result.outcome,"blocked");
  assert.deepEqual(result.receipt.blockers,["REVIEW_CI: no trusted CI workflows for "+BE]);
  assert.ok(!client.writes.some(x=>x.endsWith("/requested_reviewers")));
});
test("#248 the repository must be registered with prMetadata: required",()=>{
  for (const name of [undefined,null,"",42,"chipin-backend","ChipIn-one/","ChipIn-one/a/b","other/chipin-backend",BE+"\n",BE+"\"){x}"])
    assert.throws(()=>repositoryContext(name),/^Error: CONFIG: repository is missing or malformed/u,String(name));
  for (const name of ["ChipIn-one/unknown","ChipIn-one/chipin-Backend","ChipIn-one/.."])
    assert.throws(()=>repositoryContext(name),/^Error: CONFIG: .* is not in workflow-registry\.yaml$/u,name);
  for (const name of ["ChipIn-one/chipin-knowledge-base","ChipIn-one/.github"])
    assert.throws(()=>repositoryContext(name),/^Error: CONFIG: prMetadata is off for /u,name);
  assert.throws(()=>repositoryContext(dotted,customRegistry({owner:null})),/^Error: CONFIG: .* has no owner/u);
});
test("#248 every registry repository with prMetadata: required has a valid policy, and no other has one",()=>{
  const required=listRepositories({capability:"prMetadata"});
  assert.deepEqual([shippedConfig.repository,...Object.keys(shippedConfig.repositories)],required);
  for (const name of required) {
    const policy=repositoryPolicy(shippedConfig,name),profile=loadRegistry().repositories.find(x=>x.repository===name);
    assert.equal(policy.repository,name);
    assert.equal(policy.ownerPolicy.implementationOwner,profile.owner);
    assert.equal(policy.ownerPolicy.releaseOwner,profile.owner);
  }
  assert.equal(bePolicy.ownerPolicy.implementationOwner,"olegbal");
  assert.deepEqual(bePolicy.reviewerPolicy,{implementation:[],release:[]});
  assert.equal(bePolicy.qaPolicy,undefined);
  assert.throws(()=>repositoryPolicy({...shippedConfig,repositories:{}},BE),/^Error: CONFIG: no PR metadata policy for ChipIn-one\/chipin-backend/u);
  assert.throws(()=>repositoryPolicy(shippedConfig,dotted,customRegistry()),/^Error: CONFIG: no PR metadata policy/u);
});
test("#248 an unknown or wrongly typed policy field is a CONFIG error",()=>{
  const broken=[
    x=>{x.extra=1;}, x=>{x.repository=BE;}, x=>{x.project=6;}, x=>{x.project="5";}, x=>{delete x.project;},
    x=>{x.knowledgeBaseLine="false";}, x=>{x.knowledgeBaseLine=null;}, x=>{x.knowledgebaseLine=false;},
    x=>{delete x.ownerPolicy;}, x=>{x.ownerPolicy.allowIssueOwner=false;}, x=>{x.ownerPolicy.allowAuthorFallback="no";},
    x=>{x.ownerPolicy.implementationOwner="syllik";}, x=>{x.reviewerPolicy=[];}, x=>{delete x.reviewerPolicy.release;},
    x=>{x.reviewerPolicy.implementation="olegbal";}, x=>{x.reviewerPolicy.implementation=[1];}, x=>{x.reviewerPolicy.qa=[];},
    x=>{x.qaPolicy=null;}, x=>{x.qaPolicy={prefixes:["src/"]};}, x=>{x.qaPolicy={...qa,extra:[]};},
  ];
  for (const change of broken) {
    const config=structuredClone(shippedConfig);
    change(config.repositories[BE]);
    assert.throws(()=>repositoryPolicy(config,BE),/^Error: CONFIG: /u,String(change));
  }
  for (const [change,name] of [[x=>{x.extra=1;},repo],[x=>{x.knowledgeBaseLine=0;},repo],[x=>{x.repositories[BE]=null;},BE],
    [x=>{x.repositories=[];},BE],[x=>{x.repositories[repo]=x.repositories[BE];},repo]]) {
    const config=structuredClone(shippedConfig);
    change(config);
    assert.throws(()=>repositoryPolicy(config,name),/^Error: CONFIG: /u,String(change));
  }
  assert.throws(()=>repositoryPolicy(null,repo),/^Error: CONFIG: /u);
});
test("#248 reconcilePR rejects a wrongly typed Knowledge base switch and a repository off the list before any read",async()=>{
  let reads=0;
  const client={async request(){reads++;}};
  await assert.rejects(reconcilePR(client,{...bePolicy,knowledgeBaseLine:"false"},30,RUN_SHA),/^Error: CONFIG: knowledgeBaseLine/u);
  await assert.rejects(reconcilePR(client,{...bePolicy,repository:"ChipIn-one/.github"},30,RUN_SHA),/^Error: CONFIG: prMetadata is off/u);
  assert.equal(reads,0);
});
test("#248 the frontend policy and context are what they were",()=>{
  const {repositories,...top}=shippedConfig;
  assert.deepEqual(Object.keys(top),["repository","project","ownerPolicy","reviewerPolicy","qaPolicy"]);
  assert.deepEqual(repositoryPolicy(shippedConfig,repo),{...top,ownerPolicy:{...top.ownerPolicy,implementationOwner:"syllik",releaseOwner:"syllik"}});
  const context=repositoryContext(repo);
  assert.equal(context.root,"/repos/ChipIn-one/chipin-frontend");
  assert.equal(context.repositoryOwner,"syllik");
  assert.equal(context.branches.integration,"master");
});
test("#248 the action passes its repository input by environment and defaults to the calling repository",()=>{
  const action=readFileSync(new URL("./pr-metadata-action/action.yml",import.meta.url),"utf8");
  const input=/^  repository:\n((?:    .*\n)+)/mu.exec(action)?.[1]??"";
  assert.match(input,/^    required: false$/mu);
  assert.match(input,/^    default: \$\{\{ github\.repository \}\}$/mu);
  assert.match(action,/^        CHIPIN_PR_REPOSITORY: \$\{\{ inputs\.repository \}\}$/mu);
  assert.doesNotMatch(/^      run: .*$/mu.exec(action)[0],/\$\{\{/u);
  assert.doesNotMatch(action,/FE-only|FE-local|Frontend/u);
});
test("#248 the CLI fails with a CONFIG error for a missing or unsupported repository",()=>{
  const script=fileURLToPath(new URL("./pr-metadata.mjs",import.meta.url));
  for (const [name,message] of [[null,"repository is missing or malformed"],["","repository is missing or malformed"],
    ["ChipIn-one/unknown","ChipIn-one/unknown is not in workflow-registry.yaml"],
    ["ChipIn-one/.github","prMetadata is off for ChipIn-one/.github"]]) {
    // no token and no PR number: the run must end before it needs them
    const run=spawnSync(process.execPath,[script],{encoding:"utf8",env:{PATH:process.env.PATH,...(name===null?{}:{CHIPIN_PR_REPOSITORY:name})}});
    assert.equal(run.status,1,String(name));
    assert.ok(run.stderr.startsWith("PR METADATA BLOCKED: CONFIG: "+message),run.stderr);
  }
});
// The real CLI with a fetch that logs each request to stderr and answers every one with the given PR.
const cliScript=fileURLToPath(new URL("./pr-metadata.mjs",import.meta.url));
function runCli(env,answer) {
  const preload="globalThis.fetch=async url=>{console.error('REQUEST '+url);return new Response("+JSON.stringify(JSON.stringify(answer))+");};";
  return spawnSync(process.execPath,["--import","data:text/javascript,"+encodeURIComponent(preload),cliScript],{encoding:"utf8",
    env:{PATH:process.env.PATH,CHIPIN_PR_NUMBER:"30",CHIPIN_PR_SHA:RUN_SHA,CHIPIN_PR_METADATA_TOKEN:"test",
      CHIPIN_ADMISSION_READ_TOKEN:"test",GITHUB_EVENT_NAME:"pull_request",...env}});
}
test("#248 the CLI refuses a repository other than the calling one before any request",()=>{
  const open={...dependencyPR({login:"human",ref:"feat/x",sha:NEW_SHA}),number:30};
  const answers={closed:{...open,state:"closed",merged:true},dependabot:{...dependencyPR(),number:30},open};
  const mismatch="PR METADATA BLOCKED: CONFIG: repository "+repo+" is not the calling repository ";
  for (const [kind,answer] of Object.entries(answers)) {
    for (const [caller,shown] of [[{GITHUB_REPOSITORY:BE},BE],[{GITHUB_REPOSITORY:""},"(GITHUB_REPOSITORY is missing)"],[{},"(GITHUB_REPOSITORY is missing)"]]) {
      const run=runCli({CHIPIN_PR_REPOSITORY:repo,...caller},answer);
      assert.equal(run.status,1,kind+": "+run.stdout+run.stderr);
      assert.equal(run.stderr,mismatch+shown+"\n",kind);
      assert.equal(run.stdout,"",kind);
    }
    // the same answer for the calling repository itself is read and ends green, so the refusals above are the check's
    const own=runCli({CHIPIN_PR_REPOSITORY:repo,GITHUB_REPOSITORY:repo},answer);
    assert.equal(own.status,0,kind+": "+own.stderr);
    assert.match(own.stderr,/^REQUEST https:\/\/api\.github\.com\/repos\/ChipIn-one\/chipin-frontend\/pulls\/30\n/u);
  }
});

// .github#416: an implementation PR whose version impact the release engine would refuse does not pass.
import {implementationBodyGaps} from "./pr-metadata.mjs";
const TEMPLATE_COMMENT="<!-- Add verified evidence or explicitly say none -->";
const ACCEPTED="start the first line under the heading with one of: none, patch, minor, major";
const withImpact=text=>implBody.replace("## Version impact\nnone\n","## Version impact\n"+text+"\n");
// The shape of chipin-frontend#1622 and #1626 before their correction: the answers stand as plain text and
// the missing headings were appended below them with the template comment.
const appendedBody=(issue,summary)=>["Task identity: "+repo+"#"+issue,"Knowledge base: not needed — CI only","","## Summary",summary,"",
  "- `npm run test:repo` for the gate policy tests.","","Not applicable: no change in the app.","","None.","","None","",
  "## Tests",TEMPLATE_COMMENT,"","## Version impact",TEMPLATE_COMMENT,"","## Dependencies",TEMPLATE_COMMENT,"",
  "## QA","<!-- UI change: checklist steps a tester can follow. No UI change: write None. -->"].join("\n");
const INVALID_IMPACTS=[
  ["empty section",withImpact(""),"empty `## Version impact` section"],
  ["template comment",withImpact(TEMPLATE_COMMENT),"first line is not none/patch/minor/major"],
  ["text without a keyword",withImpact("Not applicable: \"CI\" only\\"),"first line is not none/patch/minor/major"],
  ["two keywords",withImpact("minor or patch"),"first line names more than one impact keyword"],
  ["body of chipin-frontend#1622",appendedBody(5,"CI: Issue admission in its own job, away from npm ci (#1546)"),"first line is not none/patch/minor/major"],
  ["body of chipin-frontend#1626",appendedBody(5,"CI: a release needs its production variables (#1536)"),"first line is not none/patch/minor/major"],
];
test("#416 an unusable version impact is one blocker with the reason and the accepted values, without PR text",()=>{
  for (const [name,body,reason] of INVALID_IMPACTS)
    assert.deepEqual(implementationBodyGaps({body,user:{login:"syllik"},head:{ref:"feat/x"}}),
      ["BODY: invalid ## Version impact: "+reason+"; "+ACCEPTED],name);
});
test("#416 a missing heading is one blocker, and the other headings are still checked",()=>{
  const missing="BODY: invalid ## Version impact: missing `## Version impact` section; "+ACCEPTED;
  assert.deepEqual(implementationBodyGaps({body:implBody.replace("## Version impact\nnone\n","")}),[missing]);
  for (const body of ["",null]) {
    const gaps=implementationBodyGaps({body});
    assert.equal(gaps.length,4);assert.equal(gaps.filter(x=>x.includes("Version impact")).length,1);
  }
});
test("#416 every value the release engine reads passes, and a Dependabot PR needs no section",()=>{
  for (const value of ["none","patch","Minor","major: new contract","\n- `patch`: a fix","none (docs only)"])
    assert.deepEqual(implementationBodyGaps({body:withImpact(value)}),[],value);
  const bump=(ref,login="dependabot[bot]")=>implementationBodyGaps({body:implBody.replace("## Version impact\nnone\n",""),user:{login},head:{ref}});
  assert.deepEqual(bump("dependabot/npm_and_yarn/x-1"),[]);
  assert.deepEqual(bump("dependabot/github_actions/x-1"),[]);
  assert.equal(bump("dependabot/npm_and_yarn/x-1","human").length,1);
});
test("#416 reconcilePR blocks an implementation PR only; a release PR is checked for the heading alone",async()=>{
  const run=body=>{const client=implementationRun({body});return runReconcile(client,feOnlyPolicy,30,RUN_SHA,limitOpts(client).opts);};
  for (const [name,body,reason] of INVALID_IMPACTS) {
    const result=await run(body);
    assert.equal(result.outcome,"blocked",name);assert.equal(result.attempts,1);
    assert.deepEqual(result.receipt.blockers,["BODY: invalid ## Version impact: "+reason+"; "+ACCEPTED],name);
    assertRed(result,/^PR METADATA BLOCKED: receipt blockers .*none, patch, minor, major$/u);
  }
  // The engine never counts the promotion PR itself, only the PRs it carries.
  const releaseOf=body=>{const client=releaseRun({body});return runReconcile(client,relPolicy,20,RUN_SHA,runOpts(client,admitOk).opts);};
  assert.equal((await releaseOf(goodBody.replace("## Version impact\nnone","## Version impact\nsee the included PRs"))).outcome,"ok");
  assert.deepEqual((await releaseOf(goodBody.replace("## Version impact\nnone\n",""))).receipt.blockers,
    ["BODY: missing ## Version impact (preserve human edits; add manually)"]);
  const dependabot=recordingClient({...dependencyPR(),body:"Bumps x from 1 to 2."});
  assert.equal((await runReconcile(dependabot,feOnlyPolicy,463,RUN_SHA,runOpts(dependabot,admitOk,{branches:undefined}).opts)).receipt.status,"SKIPPED");
});
