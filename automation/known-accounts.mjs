// The accounts whose Issues the org automation acts on: the owners of workflow-registry.yaml and the
// Actions bot. Every module that needs this list reads it here.
import { loadRegistry } from './registry.mjs';

export const ACTIONS_BOT = 'github-actions[bot]';

export function knownAccounts(registry = loadRegistry()) {
  return new Set([...registry.repositories.map(profile => profile.owner).filter(Boolean), ACTIONS_BOT]);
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
