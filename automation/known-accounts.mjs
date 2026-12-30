// The accounts whose Issues the org automation acts on: the owners of workflow-registry.yaml, the agents' App and the
// Actions bot, and the rule for linked pull requests that uses them. Every module that needs either reads it here.
import { loadRegistry } from './registry.mjs';

export const ACTIONS_BOT = 'github-actions[bot]';
// The bot user of the GitHub App that agents work under (`GET /users/deep-dark-billy[bot]`, not the App id). A login can
// change hands after a rename, an id cannot, so a request for writes compares both (isTrustedRequester in issue-intake-request.mjs).
export const AGENT_ACCOUNT = Object.freeze({ login: 'deep-dark-billy[bot]', id: 375602526 });

export function knownAccounts(registry = loadRegistry()) {
  return new Set([...registry.repositories.map(profile => profile.owner).filter(Boolean), AGENT_ACCOUNT.login, ACTIONS_BOT]);
}

/**
 * One login for both API shapes, in the REST spelling. REST: `{ login: 'github-actions[bot]', type: 'Bot' }`; GraphQL:
 * `{ login: 'github-actions', __typename: 'Bot' }`. The kind decides whether a login is a bot, never the name alone.
 * Null when the account is missing (deleted) or its kind is not Bot or User.
 */
export function accountLogin(account) {
  const login = account?.login;
  if (typeof login !== 'string' || !login) return null;
  const kind = account.__typename ?? account.type;
  if (kind === 'Bot') return login.endsWith('[bot]') ? login : `${login}[bot]`;
  return kind === 'User' && !login.endsWith('[bot]') ? login : null;
}

export const isKnownAccount = (account, registry = loadRegistry()) => knownAccounts(registry).has(accountLogin(account));

/** The GraphQL fields of a linked pull request that linkedPullRequestCounts reads. */
export const LINKED_PULL_REQUEST_FIELDS = 'author { __typename login } mergedAt repository { nameWithOwner } headRepository { nameWithOwner }';

/**
 * Whether a linked pull request (a GraphQL node with LINKED_PULL_REQUEST_FIELDS) counts for an Issue of `issueRepository`.
 * Our repositories are those of the owner of `issueRepository`. A pull request counts when its author is a registry `owner`,
 * when its branch is in the same repository of ours that it belongs to, or when it is merged into a repository of ours.
 * A node with a missing or malformed field counts too, so the caller judges it. Null is a value: a deleted author is not
 * a registry `owner` and a deleted head repository is another repository.
 */
export function linkedPullRequestCounts(node, issueRepository, registry) {
  const name = repository => (typeof repository?.nameWithOwner === 'string' ? repository.nameWithOwner : null);
  const { author, headRepository, mergedAt } = node ?? {};
  const repository = name(node?.repository);
  if (!repository || mergedAt === undefined) return true;
  if (headRepository !== null && !name(headRepository)) return true;
  if (author !== null && (typeof author?.login !== 'string' || typeof author.__typename !== 'string')) return true;
  if (author?.__typename !== 'Bot' && isKnownAccount(author, registry)) return true;
  if (!repository.startsWith(`${issueRepository.split('/')[0]}/`)) return false;
  return name(headRepository) === repository || mergedAt !== null;
}

/**
 * The linked pull requests that count, from a `closedByPullRequestsReferences` connection: `{ totalCount, nodes }`.
 * `totalCount` goes down by exactly the number of nodes left out, so an incomplete list stays incomplete.
 */
export function countedLinkedPullRequests({ totalCount, nodes }, issueRepository, registry) {
  const counted = nodes.filter(node => linkedPullRequestCounts(node, issueRepository, registry));
  return { totalCount: totalCount - (nodes.length - counted.length), nodes: counted };
}
