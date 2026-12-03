import type { ReviewerCandidate, ReviewersRequest, ReviewersResult } from '@gloss/protocol';
import { githubStackLookup } from './github-stack.ts';
import { ghAct, ghJson, graphqlArgs } from './github.ts';

type Who = NonNullable<ReviewersRequest['add']>[number];

/**
 * The body of `POST`/`DELETE /repos/{owner}/{repo}/pulls/{number}/requested_reviewers`: users by
 * login, teams by slug (a team's login is `org/slug`).
 */
export function reviewersPayload(who: readonly Who[]) {
  return {
    reviewers: who.filter((one) => !one.team).map((one) => one.login),
    team_reviewers: who.filter((one) => one.team).map((one) => one.login.slice(one.login.indexOf('/') + 1)),
  };
}

/**
 * Asks for reviews, or withdraws asks, as the user's `gh` login, then reads the PR again: the
 * answer is GitHub's list of reviewers and suggestions after the change, not a guess at it.
 */
export async function requestGithubReviewers(
  request: ReviewersRequest,
  signal?: AbortSignal,
): Promise<ReviewersResult> {
  const path = `repos/${request.owner}/${request.repo}/pulls/${request.number}/requested_reviewers`;
  if (request.add?.length) {
    await ghAct(['--method', 'POST', path, '--input', '-'], signal, JSON.stringify(reviewersPayload(request.add)));
  }
  if (request.remove?.length) {
    await ghAct(['--method', 'DELETE', path, '--input', '-'], signal, JSON.stringify(reviewersPayload(request.remove)));
  }
  const ref = { kind: 'github-pr', owner: request.owner, repo: request.repo, number: request.number } as const;
  const pull = await githubStackLookup(ref, signal).pull(request.number);
  return { reviewers: pull.reviewers ?? [], suggestedReviewers: pull.suggestedReviewers ?? [] };
}

interface CandidatesJson {
  data?: {
    repository?: { assignableUsers?: { nodes: ({ login: string; name: string | null } | null)[] } | null } | null;
  };
}

const CANDIDATES_QUERY = `query($owner: String!, $repo: String!, $search: String!) {
  repository(owner: $owner, name: $repo) {
    assignableUsers(query: $search, first: 8) { nodes { login name } }
  }
}`;

/**
 * Collaborators matching `query` by login or name: the people a review can be asked of. The
 * variable is `search`: `gh api graphql` keeps `query` for the query text itself.
 */
export async function searchGithubReviewers(
  owner: string,
  repo: string,
  query: string,
  signal?: AbortSignal,
): Promise<ReviewerCandidate[]> {
  const json = await ghJson<CandidatesJson>(graphqlArgs(CANDIDATES_QUERY, { owner, repo, search: query }), signal);
  return (json.data?.repository?.assignableUsers?.nodes ?? []).flatMap((node) =>
    node ? [{ login: node.login, ...(node.name ? { name: node.name } : {}) }] : [],
  );
}
