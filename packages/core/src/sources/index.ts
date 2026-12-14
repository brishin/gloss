import type { SourceRef } from '@gloss/protocol';
import { Context, Layer } from 'effect';
import { createGithubSource } from './github.ts';
import { createLocalSource } from './local.ts';
import type { DiffSource } from './types.ts';

export function createSource(ref: SourceRef): DiffSource {
  switch (ref.kind) {
    case 'github-pr':
      return createGithubSource(ref);
    case 'local':
      return createLocalSource(ref);
  }
}

/** Turns a ref into its diff source; tests swap in fixed sources. */
export class DiffSources extends Context.Service<DiffSources, { make(ref: SourceRef): DiffSource }>()(
  '@gloss/core/DiffSources',
) {
  static readonly layer = Layer.succeed(DiffSources, { make: createSource });
}

export { createGithubSource, type Inbox, type PullSummary, resolveGithubAsset } from './github.ts';
export { pullChanges, type PullSnapshot, pullSnapshot } from './pull-changes.ts';
export { reviewPayload, submitGithubReview } from './github-review.ts';
export { fetchReviewThreads, threadFromJson } from './github-threads.ts';
export { MAX_STACK, resolveGithubStack, type StackLookup, walkStack } from './github-stack.ts';
export { isGenerated, parseGitattributes } from './gitattributes.ts';
export {
  findImporters,
  readFileContents,
  readRepoFile,
  readTreeFile,
  repoPath,
  reverseApply,
  searchRepo,
  StaleFileError,
} from './contents.ts';
export { readLfsObject } from './lfs.ts';
export { RepoError, Repos } from './repos.ts';
export {
  EMPTY_REPO_CONFIG,
  makeRepoConfigs,
  parseRepoConfig,
  REPO_CONFIG_PATH,
  type RepoConfig,
  RepoConfigs,
} from './repo-config.ts';
export { createLocalSource, defaultLocalTarget, findRepoRoot, parseLocalTarget } from './local.ts';
export { assignIds, parseHunks, parsePatch } from './patch-parser.ts';
export type { DiffSource, FetchedDiff } from './types.ts';
export {
  bumpedPackages,
  fileImportQuery,
  type ImportQuery,
  importQueries,
  isImportLine,
  packageImportQuery,
} from './importers.ts';
export { type CloneRemote, cloneDir, makeRepoClones, RepoClones, type SearchTree } from './clone.ts';
export {
  classifyFailure,
  EventStreamError,
  type EventStreamsGithub,
  type EventSubscription,
  githubEventStreams,
  PULL_EVENT_TYPES,
  STREAM_END,
  type StreamMessage,
  streamMessage,
  watchPull,
  type WatchEvent,
  type WatchOptions,
} from './github-events.ts';
