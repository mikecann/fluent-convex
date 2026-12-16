# AGENTS.md

Fluent builder for Convex functions with middleware. Monorepo:
- `packages/fluent-convex` — core library (includes Zod plugin at `fluent-convex/zod`)
- `apps/example` — demo app
- `apps/docs` — interactive docs & showcase site (self-hosted on Convex via `@convex-dev/self-hosting`, auto-deployed on push to `main`)

## Testing

Always run **both** test suites after changes:

```bash
cd packages/fluent-convex && npx vitest run       # core + Zod plugin unit + type tests
cd apps/example && npx vitest run                  # integration tests (convex-test)
```

**Important:** The example app imports from the **built** `dist/` folder, not source. If you change library source files, you **must rebuild** before running downstream tests:

```bash
npm run build                                      # builds fluent-convex (includes zod subpath)
cd apps/example && npx vitest run                  # now tests see your changes
```

If you add or rename exported functions in the example app, run `cd apps/example && npx convex codegen` first.

## Middleware is onion-style

`next()` executes the rest of the chain **including the handler**. Middleware can run code before/after, catch errors, and measure timing. Do not regress to a flat loop -- see `middleware-onion.test.ts`.

## Plugin architecture (`_clone()` pattern)

The core builder uses a `protected _clone(def)` factory method. All builder methods (`.use()`, `.input()`, `.returns()`) call `this._clone()` to create new instances, so subclasses (plugins) can override `_clone()` to return their own type, preserving the plugin through the chain.

**Generic validation hooks**: `ConvexBuilderDef` has `argsTransform` and `returnsTransform` optional callback fields for plugins (an auth check, say), and `validatorArgsTransform` / `validatorReturnsTransform` for the parse that belongs to the current validator. `_executeWithMiddleware` runs `argsTransform`, then `validatorArgsTransform`, before the middleware chain, and `validatorReturnsTransform`, then `returnsTransform`, after it. `WithZod` sets only the validator slots (validating with `safeParseAsync` and throwing a `ConvexError({ ZodError })`), and the base `.input()`/`.returns()` clear them with the old validator, so a plugin's own hook survives any `.input()`.

**The core library's main entry has NO Zod dependency.** All Zod code lives in `src/zod/` and is exposed via the `fluent-convex/zod` subpath export. `zod` and `convex-helpers` are optional peer dependencies.

## Common pitfalls

- **Two execution paths**: `_call()` and `_register()` in `ConvexBuilderWithHandler` both use `_executeWithMiddleware`. Keep them in sync.
- **`extend()` tells classes from factory functions by their source text** (`Function.prototype.toString` starts with `class`) -- see `extend.ts`. Shared across all builder classes. Bound or ES5-transpiled classes are called without `new`.
- **`ConvexBuilderWithHandler` constructor returns a function**, not `this`. `instanceof` will fail.
- **Plugin constructors must accept both builder and raw def** -- `_clone()` passes a raw def object, while `.extend()` passes a builder instance. Constructors should use `instanceof ConvexBuilderWithFunctionKind` to detect which.
- **Post-handler `.use()` breaks type safety** -- the handler's context type can't see middleware added after it, requiring `(context as any)` casts.
- **Circular types with `api.*` in same file** -- calling `api.myFunctions.X` in the same file without `.returns()` on the callees causes TS7022. This is a standard Convex/TS limitation, not fluent-convex specific. See commented-out example in `myFunctions.ts`.
- **Cross-function-type middleware** -- `convex.query().createMiddleware(fn)` types the input context as `QueryCtx`, so it can't be `.use()`'d on mutations or actions. For middleware that only needs shared properties (e.g. `auth`), use `convex.$context<{ auth: Auth }>().createMiddleware(fn)` to declare exactly what the middleware requires. This makes it compatible with all function types. See the README "Cross-function-type middleware" section.

<!-- BEGIN @tanstack/oracles (template 4) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law
  notices. There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Lint each oracle file and each changed production file after you edit it.
  Fix every report. Do not disable a rule. From `packages/fluent-convex`:
  `npm run lint`.
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them).
- Oracle files: `packages/fluent-convex/src/**/*oracle*.test.ts`. Gap check: `npx oracle-gaps --package packages/fluent-convex --config vitest.oracle.config.ts --source <file> --seed <n>`.

<!-- END @tanstack/oracles -->
