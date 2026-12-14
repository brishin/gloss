# Models (`packages/models`)

- **Flue** (`@flue/runtime` 2.3) runs in-process: `ensureFlueRuntime()` calls
  `start({ agents: [GlossStage], providers })` once per process with an in-memory DB.
  Each `ModelClient.prompt` is a fresh `GlossStage` conversation (`init` → `dispatch`
  → `read`). The stage's model answers by calling `submit`, whose input schema is the
  stage's valibot schema. `submit` writes the `result` data part and terminates the
  turn. `useAgentFinish` reminds a model that answered in prose, at most twice.
  Schemas are passed by id through `stageSchemas` because `initialData` must be JSON.
- **Ask**: `ModelClient.chat` runs the `GlossAsk` agent (`ask-agent.ts`), a fresh prose
  conversation on the model the reader picked from `config.ask` (thinking from the `define` tier).
  `ask.models` defaults to the notes tier's provider profile, fast to strong, starting on the mid
  model (Claude Sonnet, GPT Sol); `~/.gloss/config.json` can set `ask: { models, default }`. Its tools
  come from the request by id (`askTools`), like stage schemas: `read_file` (a whole changed file
  through `Repos.contents`, or any other file a window at a time) and `search_code`, both reading the
  PR's clone (`RepoClones`) when it has one (`runAsk` in `packages/core/src/pipeline/ask.ts`). Text and tool
  calls stream to `onEvent` from Flue's `message-delta` / `tool-input` / `tool-output` chunks.
- **Auth**: gloss owns a pi-ai `Models` registry (`registry.ts`) with a
  `FileCredentialStore` at `~/.gloss/auth.json`. `gloss login claude|chatgpt` runs
  `models.login(provider, 'oauth', …)`. Flue gets `bridgedProviders()`: each provider
  is re-registered with `auth.apiKey.resolve = () => models.getAuth(id)`, so OAuth
  refresh happens under gloss's store lock. pi-ai detects subscription tokens by shape
  (`sk-ant-oat…` for Anthropic, Sign in with ChatGPT tokens for OpenAI Responses), so
  the bridged path behaves like native OAuth. `providerStatus` (in `/api/health`) tags each
  provider that a subscription serves with `login`, so the web app's `LoginPrompt` opens
  by itself when one is not configured. It drives the same `login()` (OAuth or the
  provider's API key) through `/api/logins` (`packages/server/src/logins.ts`): the flow runs
  on the backend, the app polls it, opens its sign-in page, and answers its prompts. Login has not yet been run end to end
  against a real subscription; that needs a person in the browser. The API-key
  paths are verified.
- **Third-party pi providers**: `providerPackages` in config. Each package default-exports
  a `Provider` or a factory, registered before Flue boots, and may replace a built-in by id.
- **Jev**: `createJevClient` uses pi-ai `models.classify` against `typesafe/jev-latest`,
  falls back to `openrouter/~typesafe/jev-latest`, and returns `undefined` when neither is
  configured. 16 in flight, with retry on 429/529. TypeSafe refuses browser requests,
  so Jev runs only on the backend.
- **Config** (`config.ts`): defaults → `~/.gloss/config.json` (`profile`, `tiers`,
  `thinking`, `judge`, `providerPackages`, `decisionRules`, `autoTours`) → env (`GLOSS_PROFILE`, `GLOSS_MODEL`,
  `GLOSS_MODEL_{DEFINE,FOLLOWUP,NOTES,SKETCH,SMALL}`, `GLOSS_JUDGE=off`).
  `autoTours` (off by default) is the Watch PRs switch in the tour page's header. While on, the
  server tours each open, non-draft PR that asks for the `gh` login's review
  in the background (`AutoTours` in `packages/server/src/auto-tours.ts`): the inbox every 5 min
  into a queue (newest first, so a new request beats the backlog); a worker tours one PR at a time
  and only while no other tour runs; again when the PR's `updatedAt` moves, or at once when a live feed reports a push (`PullEvents.changes`). Each inbox read also feeds the open pages' PR changes (`PullEvents.observe`). `saveAutoTours` rewrites only that key. The `small` tier
  (Haiku, or luna on OpenAI; thinking off) names stacks, picks the dashboard's topic icons (`topic-icon.ts`, one
  of `TOPIC_ICONS` per PR or stack from its titles) and stays cheap when `define` is raised.
  Unset, it takes the cheap model of `define`'s provider, so it never adds a login. The `sketch` tier (Opus, or sol on
  OpenAI; thinking low) draws the tour's figure. Unset, it takes the sketch model of `notes`'s
  provider. It runs beside the notes, so it adds about 12 s to the figure but nothing to the tour, and
  about 30% to its cost (2026-11-25 eval: Opus drew the review risk where Sonnet drew the flow). `validateModelIds` fails
  loudly at startup on ids missing from pi-ai's catalog. `decisionRules` is read from the file at the
  start of each tour (`DecisionRules` service), so a save on the settings page needs no restart;
  `saveDecisionRules` rewrites only that key.

Tests: `flue-runtime.test.ts` drives the real Flue runtime with pi-ai's faux provider:
a submit call, a prose reply followed by a reminder, and a validation retry.
