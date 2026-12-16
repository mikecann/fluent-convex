/**
 * This oracle owns fluent-convex's execution pipeline and builder-chain promises,
 * checked on direct callable invocations, registered `_handler` invocations,
 * registration metadata, and `.extend()` results. It owns
 * `src/ConvexBuilderWithHandler.ts` and the branching builder methods of
 * `src/ConvexBuilderWithFunctionKind.ts` and `src/ConvexBuilder.ts`.
 *
 * ```ts
 * const fn = convex.query().use(m0).handler(h).use(m1);
 * await fn(ctx, args);
 * // → enters m0 → m1 → h, unwinds m1 → m0 on return or throw
 * // → skips validatorReturnsTransform and returnsTransform unless h returned on the final next()
 * // → matches fn.public()._handler(ctx, args) and fn.internal()._handler(ctx, args)
 *
 * const a = base.use(mA); const b = base.use(mB);
 * // → deriving b never mutates base or a
 *
 * await fn.extend((b) => b)(ctx, args); // → still callable, runs full pipeline
 * fn.extend(SubClass).subMethod(); // → callable and keeps all SubClass.prototype methods
 * fn.extend(SubClass)[methodSymbol](); // → that method's result when the key is a symbol
 * ```
 *
 * A middleware that catches a handler error or skips `next()` looks harmless
 * until a return transform (`validatorReturnsTransform` or `returnsTransform`)
 * runs anyway on `undefined`, crashing with a validation error or fabricating a
 * default return value; worse, a retry middleware that calls `next()` twice can
 * leak the first attempt's `handlerResult` if the second `next()` throws and is
 * caught or short-circuits in an inner middleware. Likewise, returning a bound
 * function from `ConvexBuilderWithHandler`'s constructor hides the wrapper from
 * `this`: `.extend((b) => b)` receives the unwrapped non-callable instance, and
 * copying only `ConvexBuilderWithHandler.prototype` strips every subclass method.
 *
 * Four moving parts govern these behaviors: the *middleware chain* (pre- and
 * post-handler middlewares composed as an onion around the handler), the
 * *handler completion flag* (`handlerRan` and `handlerResult`, reset on every
 * `next()` attempt and set only when the handler resolves), the *builder
 * snapshot* (`def`, cloned on every fluent derivation), and the *callable
 * wrapper* (the function returned by `ConvexBuilderWithHandler` with methods
 * bound along its full prototype chain).
 *
 * 1. Onion order & error unwinding — For every chain of pre- and post-handler
 *    middlewares and every handler return or throw, middlewares enter in
 *    registration order `m_0 → … → m_{k-1} → handler` and unwind in reverse
 *    order on both return and throw. Decision by Mike Cann (GitHub mikecann),
 *    2026-12-08.
 * 2. Handler-gated return transforms — For every pipeline with transform hooks
 *    and any short-circuiting, error-suppressing, or multi-`next()` middleware,
 *    neither `validatorReturnsTransform` nor `returnsTransform` runs unless the
 *    final `next()` path reached the handler and returned, and no stale
 *    `handlerResult` leaks across multiple `next()` calls. Decision by Mike Cann
 *    (GitHub mikecann), 2026-12-08.
 * 3. Callable vs registered execution parity — For every function kind,
 *    visibility, validator configuration, and pipeline outcome, `fn(ctx, args)`
 *    and `fn.public()._handler(ctx, args)` / `fn.internal()._handler(ctx, args)`
 *    match on trace, handler context, return value, and thrown error, and
 *    registration preserves kind, visibility, and validator metadata. Decision
 *    by Mike Cann (GitHub mikecann), 2026-12-08.
 * 4. Builder immutability under branching DAGs — For every branching DAG of
 *    `.query`, `.mutation`, `.action`, `.use`, `.input`, `.returns`, `.handler`,
 *    and `.extend`, deriving a sibling or child never mutates any previously
 *    created builder or callable. Decision by Mike Cann (GitHub mikecann),
 *    2026-12-08.
 * 5. Callable `.extend()` preservation — For every callable builder,
 *    `callable.extend(fn)` passes a callable builder, and
 *    `callable.extend(SubClass)` preserves callability and all
 *    `SubClass.prototype` methods across single- and multi-level inheritance.
 *    Decision by Mike Cann (GitHub mikecann), 2026-12-08.
 *
 * Each property uses a pure function model over its history plan (with no
 * production imports), invertible fast-check arbitraries over plain records and
 * arrays, constructed histories targeting each edge state, and bound
 * calibrations that corrupt traces to verify every law can reject faults.
 *
 * Limits: `argsTransform` and `validatorArgsTransform` run before the middleware
 * chain by design; post-handler `.use()` appends to the middleware array rather
 * than wrapping outside pre-handler middlewares; middleware that fails to return
 * the result of `next()` is outside the contract; concurrent unawaited `next()`
 * calls in one middleware are not modeled; registered execution checks `_handler`
 * and exported validator JSON rather than a live Convex backend runtime.
 */

import fc from "fast-check";
import { v } from "convex/values";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import { createBuilder } from "./builder.js";
import { ConvexBuilderWithFunctionKind } from "./ConvexBuilderWithFunctionKind.js";
import { ConvexBuilderWithHandler } from "./ConvexBuilderWithHandler.js";
import type { ConvexBuilderDef, FunctionType } from "./types.js";

const AUTHORITY = "Decision by Mike Cann (GitHub mikecann), 2026-12-08";

// ---------------------------------------------------------------------------
// Shared data helpers (pure, no production imports)
// ---------------------------------------------------------------------------

type Outcome =
  | { kind: "ok"; value: unknown }
  | { kind: "error"; message: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sortedRecord(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    out[key] = obj[key];
  }
  return out;
}

function getObservation<T>(
  observations: ReadonlyArray<Observation>,
  checkpoint: string
): T | undefined {
  for (let i = observations.length - 1; i >= 0; i -= 1) {
    if (observations[i]!.checkpoint === checkpoint) {
      return observations[i]!.value as T;
    }
  }
  return undefined;
}

// ===========================================================================
// Law 1: Onion order & error unwinding
// ===========================================================================

type OnionMiddlewareAction =
  | "pass"
  | "throwBefore"
  | "throwAfter"
  | "catchRethrow"
  | "catchSwallow"
  | "shortCircuit";

interface OnionHistory {
  readonly pre: ReadonlyArray<OnionMiddlewareAction>;
  readonly post: ReadonlyArray<OnionMiddlewareAction>;
  readonly handlerOutcome: "return" | "throw";
  readonly handlerValue: number;
  readonly initialTag: number;
  readonly argValue: number;
}

interface OnionObservation {
  readonly events: ReadonlyArray<string>;
  readonly unwoundContexts: ReadonlyArray<{
    readonly index: number;
    readonly context: Record<string, unknown> | null;
  }>;
  readonly handlerRan: boolean;
  readonly handlerCtx: Record<string, unknown> | null;
  readonly handlerArg: number | null;
  readonly outcome: Outcome;
}

const onionActionArb: fc.Arbitrary<OnionMiddlewareAction> = fc.constantFrom(
  "pass",
  "throwBefore",
  "throwAfter",
  "catchRethrow",
  "catchSwallow",
  "shortCircuit"
);

const onionHistoryArb: fc.Arbitrary<OnionHistory> = fc.record({
  pre: fc.array(onionActionArb, { minLength: 0, maxLength: 4 }),
  post: fc.array(onionActionArb, { minLength: 0, maxLength: 3 }),
  handlerOutcome: fc.constantFrom("return" as const, "throw" as const),
  handlerValue: fc.integer({ min: -50, max: 50 }),
  initialTag: fc.integer({ min: 0, max: 20 }),
  argValue: fc.integer({ min: -20, max: 20 }),
});

/**
 * Pure reference model of onion execution. Predicts the exact enter/leave/catch
 * event sequence, the enriched context reaching the handler, and the final
 * return value or thrown error without touching production code.
 */
function modelOnion(plan: OnionHistory): OnionObservation {
  const all = [...plan.pre, ...plan.post];
  const events: string[] = [];
  const unwoundContexts: Array<{
    index: number;
    context: Record<string, unknown> | null;
  }> = [];
  let handlerRan = false;
  let handlerResult: unknown = undefined;
  let handlerCtx: Record<string, unknown> | null = null;
  let handlerArg: number | null = null;

  const runAt = (
    index: number,
    ctx: Record<string, unknown>
  ):
    | { ok: true; context: Record<string, unknown> }
    | { ok: false; message: string } => {
    if (index >= all.length) {
      events.push("handler");
      handlerCtx = sortedRecord(ctx);
      handlerArg = plan.argValue;
      if (plan.handlerOutcome === "throw") {
        return { ok: false, message: "handler-boom" };
      }
      handlerResult = plan.handlerValue + plan.argValue;
      handlerRan = true;
      return { ok: true, context: sortedRecord(ctx) };
    }

    const action = all[index]!;
    events.push(`enter:${index}`);
    const nextCtx: Record<string, unknown> = { ...ctx, [`k${index}`]: index };

    switch (action) {
      case "throwBefore":
        return { ok: false, message: `mw-before:${index}` };
      case "shortCircuit":
        events.push(`short:${index}`);
        return { ok: true, context: sortedRecord(nextCtx) };
      case "pass": {
        handlerRan = false;
        handlerResult = undefined;
        const down = runAt(index + 1, nextCtx);
        if (!down.ok) return down;
        events.push(`leave:${index}`);
        unwoundContexts.push({ index, context: down.context });
        return { ok: true, context: down.context };
      }
      case "throwAfter": {
        handlerRan = false;
        handlerResult = undefined;
        const down = runAt(index + 1, nextCtx);
        if (!down.ok) return down;
        events.push(`after-throw:${index}`);
        unwoundContexts.push({ index, context: down.context });
        return { ok: false, message: `mw-after:${index}` };
      }
      case "catchRethrow": {
        handlerRan = false;
        handlerResult = undefined;
        const down = runAt(index + 1, nextCtx);
        if (!down.ok) {
          events.push(`catch-rethrow:${index}:${down.message}`);
          return down;
        }
        events.push(`leave:${index}`);
        unwoundContexts.push({ index, context: down.context });
        return { ok: true, context: down.context };
      }
      case "catchSwallow": {
        handlerRan = false;
        handlerResult = undefined;
        const down = runAt(index + 1, nextCtx);
        if (!down.ok) {
          events.push(`catch-swallow:${index}:${down.message}`);
          return { ok: true, context: sortedRecord(nextCtx) };
        }
        events.push(`leave:${index}`);
        unwoundContexts.push({ index, context: down.context });
        return { ok: true, context: down.context };
      }
    }
  };

  const status = runAt(0, { seed: plan.initialTag });
  return {
    events,
    unwoundContexts,
    handlerRan,
    handlerCtx,
    handlerArg,
    outcome: status.ok
      ? { kind: "ok", value: handlerResult }
      : { kind: "error", message: status.message },
  };
}

function extractContextFromNextResult(
  res: unknown
): Record<string, unknown> | null {
  if (
    res !== null &&
    typeof res === "object" &&
    "context" in res &&
    (res as { context: unknown }).context !== null &&
    typeof (res as { context: unknown }).context === "object"
  ) {
    return sortedRecord(
      (res as { context: Record<string, unknown> }).context
    );
  }
  return null;
}

function makeOnionMiddleware(
  index: number,
  action: OnionMiddlewareAction,
  events: string[],
  unwoundContexts: Array<{
    index: number;
    context: Record<string, unknown> | null;
  }>
) {
  return async (
    ctx: Record<string, unknown>,
    next: (c: Record<string, unknown>) => Promise<{ context: Record<string, unknown> }>
  ) => {
    events.push(`enter:${index}`);
    const nextCtx: Record<string, unknown> = { ...ctx, [`k${index}`]: index };
    switch (action) {
      case "throwBefore":
        throw new Error(`mw-before:${index}`);
      case "shortCircuit":
        events.push(`short:${index}`);
        return { context: nextCtx };
      case "pass": {
        const res = await next(nextCtx);
        events.push(`leave:${index}`);
        unwoundContexts.push({
          index,
          context: extractContextFromNextResult(res),
        });
        return res;
      }
      case "throwAfter": {
        const res = await next(nextCtx);
        events.push(`after-throw:${index}`);
        unwoundContexts.push({
          index,
          context: extractContextFromNextResult(res),
        });
        throw new Error(`mw-after:${index}`);
      }
      case "catchRethrow": {
        try {
          const res = await next(nextCtx);
          events.push(`leave:${index}`);
          unwoundContexts.push({
            index,
            context: extractContextFromNextResult(res),
          });
          return res;
        } catch (err) {
          events.push(`catch-rethrow:${index}:${errorMessage(err)}`);
          throw err;
        }
      }
      case "catchSwallow": {
        try {
          const res = await next(nextCtx);
          events.push(`leave:${index}`);
          unwoundContexts.push({
            index,
            context: extractContextFromNextResult(res),
          });
          return res;
        } catch (err) {
          events.push(`catch-swallow:${index}:${errorMessage(err)}`);
          return { context: nextCtx };
        }
      }
    }
  };
}

oracleProperty({
  id: "pipeline-onion-order",
  owns: [
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler._executeWithMiddleware",
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler._call",
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler.use",
  ],
  law: {
    statement:
      "For every chain of pre-handler and post-handler middlewares and every handler return or throw, middlewares enter in registration order m_0 → … → m_{k-1} → handler and unwind in reverse order on both return and throw.",
    authority: `${AUTHORITY}: onion order and error unwinding for pre- and post-handler middlewares.`,
    limits:
      "Does not cover middleware that omits returning next(), transform ordering before middleware, or post-handler .use() wrapping outside pre-handler middleware.",
  },
  histories: {
    arbitrary: onionHistoryArb,
    runs: 40,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      "empty-chain",
      "pre-and-post-return",
      "handler-throw-unwinds",
      "mw-throw-before",
      "mw-throw-after",
      "short-circuit",
    ],
    constructed: [
      {
        name: "empty-chain",
        enters: ["empty-chain"],
        build: (base): OnionHistory => ({
          ...base,
          pre: [],
          post: [],
          handlerOutcome: "return",
        }),
      },
      {
        name: "pre-and-post-return",
        enters: ["pre-and-post-return"],
        build: (base): OnionHistory => ({
          ...base,
          pre: ["pass", "pass"],
          post: ["pass"],
          handlerOutcome: "return",
        }),
      },
      {
        name: "handler-throw-unwinds",
        enters: ["handler-throw-unwinds"],
        build: (base): OnionHistory => ({
          ...base,
          pre: ["catchRethrow"],
          post: ["catchRethrow"],
          handlerOutcome: "throw",
        }),
      },
      {
        name: "mw-throw-before",
        enters: ["mw-throw-before"],
        build: (base): OnionHistory => ({
          ...base,
          pre: ["catchRethrow", "throwBefore"],
          post: ["pass"],
          handlerOutcome: "return",
        }),
      },
      {
        name: "mw-throw-after",
        enters: ["mw-throw-after"],
        build: (base): OnionHistory => ({
          ...base,
          pre: ["catchRethrow"],
          post: ["throwAfter"],
          handlerOutcome: "return",
        }),
      },
      {
        name: "short-circuit",
        enters: ["short-circuit"],
        build: (base): OnionHistory => ({
          ...base,
          pre: ["pass", "shortCircuit"],
          post: ["pass"],
          handlerOutcome: "return",
        }),
      },
    ],
  },
  model: (plan) => modelOnion(plan),
  driver: async (plan, observe) => {
    try {
      const convex = createBuilder();
      const events: string[] = [];
      const unwoundContexts: Array<{
        index: number;
        context: Record<string, unknown> | null;
      }> = [];
      let handlerRan = false;
      let handlerCtx: Record<string, unknown> | null = null;
      let handlerArg: number | null = null;

      let builder: any = convex.query().input({ n: v.number() });
      let idx = 0;
      for (const action of plan.pre) {
        builder = builder.use(
          makeOnionMiddleware(idx, action, events, unwoundContexts)
        );
        idx += 1;
      }

      let callable: any = builder.handler(
        async (ctx: Record<string, unknown>, args: { n: number }) => {
          events.push("handler");
          handlerCtx = sortedRecord(ctx);
          handlerArg = args.n;
          if (plan.handlerOutcome === "throw") {
            throw new Error("handler-boom");
          }
          handlerRan = true;
          return plan.handlerValue + args.n;
        }
      );

      for (const action of plan.post) {
        callable = callable.use(
          makeOnionMiddleware(idx, action, events, unwoundContexts)
        );
        idx += 1;
      }

      let outcome: Outcome;
      try {
        const value = await callable({ seed: plan.initialTag }, { n: plan.argValue });
        outcome = { kind: "ok", value };
      } catch (err) {
        outcome = { kind: "error", message: errorMessage(err) };
      }

      if (plan.pre.length === 0 && plan.post.length === 0) {
        observe("reach", "empty-chain");
      }
      if (
        plan.pre.length > 0 &&
        plan.post.length > 0 &&
        outcome.kind === "ok" &&
        handlerRan
      ) {
        observe("reach", "pre-and-post-return");
      }
      if (
        plan.handlerOutcome === "throw" &&
        events.some((e) => e.startsWith("catch-rethrow:"))
      ) {
        observe("reach", "handler-throw-unwinds");
      }
      if (outcome.kind === "error" && outcome.message.startsWith("mw-before:")) {
        observe("reach", "mw-throw-before");
      }
      if (outcome.kind === "error" && outcome.message.startsWith("mw-after:")) {
        observe("reach", "mw-throw-after");
      }
      if (events.some((e) => e.startsWith("short:"))) {
        observe("reach", "short-circuit");
      }

      observe("onion-result", {
        events,
        unwoundContexts,
        handlerRan,
        handlerCtx,
        handlerArg,
        outcome,
      } satisfies OnionObservation);
    } catch (err) {
      observe("unexpected-error", errorMessage(err));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const unexpected = getObservation<string>(observations, "unexpected-error");
    if (unexpected !== undefined) {
      return violation("unexpected-error", `unexpected error during onion pipeline: ${unexpected}`, "onion-order", { actual: unexpected, expected: null });
    }
    const actual = getObservation<OnionObservation>(observations, "onion-result");
    if (!actual) {
      return differs("onion-result", "onion-order", actual, expected, "missing onion observation")!;
    }
    return (
      differs("onion-result.events", "onion-order", actual.events, expected.events, "middleware enter/unwind order differs") ??
      differs("onion-result.unwoundContexts", "onion-order", actual.unwoundContexts, expected.unwoundContexts, "context returned by next() during unwind differs") ??
      differs("onion-result.handlerRan", "onion-order", actual.handlerRan, expected.handlerRan, "handler execution differs") ??
      differs("onion-result.handlerCtx", "onion-order", actual.handlerCtx, expected.handlerCtx, "context delivered to handler differs") ??
      differs("onion-result.handlerArg", "onion-order", actual.handlerArg, expected.handlerArg, "args delivered to handler differ") ??
      differs("onion-result.outcome", "onion-order", actual.outcome, expected.outcome, "final outcome differs") ??
      pass
    );
  },
  calibrations: [
    {
      name: "swapped-unwind-order",
      law: "onion-order",
      difference: "middleware enter/unwind order differs",
      history: { constructed: "pre-and-post-return" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "onion-result") return obs;
          const val = obs.value as OnionObservation;
          const events = [...val.events];
          const firstLeave = events.findIndex((e) => e.startsWith("leave:"));
          if (firstLeave >= 0 && firstLeave + 1 < events.length) {
            [events[firstLeave], events[firstLeave + 1]] = [
              events[firstLeave + 1]!,
              events[firstLeave]!,
            ];
          }
          return { ...obs, value: { ...val, events } };
        }),
    },
    {
      name: "dropped-catch-unwind",
      law: "onion-order",
      difference: "middleware enter/unwind order differs",
      history: { constructed: "handler-throw-unwinds" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "onion-result") return obs;
          const val = obs.value as OnionObservation;
          return {
            ...obs,
            value: {
              ...val,
              events: val.events.filter((e) => !e.startsWith("catch-rethrow:0:")),
            },
          };
        }),
    },
    {
      name: "dropped-unwound-context",
      law: "onion-order",
      difference: "context returned by next() during unwind differs",
      history: { constructed: "pre-and-post-return" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "onion-result") return obs;
          const val = obs.value as OnionObservation;
          return {
            ...obs,
            value: {
              ...val,
              unwoundContexts: val.unwoundContexts.map((u) => ({
                ...u,
                context: null,
              })),
            },
          };
        }),
    },
  ],
});

// ===========================================================================
// Law 2: Handler-gated return transforms & no stale handlerResult across retries
// ===========================================================================

type GatedMiddlewareKind =
  | "pass"
  | "shortCircuit"
  | "shortCircuitOnSecond"
  | "throwOnSecond"
  | "catchSwallow"
  | "doubleNextSwallowSecond"
  | "doubleNextBoth"
  | "retryOnFirstFail";

type GatedHandlerBehavior =
  | "returnValue"
  | "returnUndefined"
  | "throwAlways"
  | "throwOnFirst"
  | "throwOnSecond";

interface ReturnsHistory {
  readonly middlewares: ReadonlyArray<GatedMiddlewareKind>;
  readonly handlerBehavior: GatedHandlerBehavior;
  readonly hasArgsTransform: boolean;
  readonly hasValidatorArgsTransform: boolean;
  readonly hasValidatorReturnsTransform: boolean;
  readonly hasReturnsTransform: boolean;
  readonly validatorReturnsRejectsUndefined: boolean;
  readonly inputValue: number;
  readonly baseReturn: number;
}

interface ReturnsObservation {
  readonly hookTrace: ReadonlyArray<string>;
  readonly handlerCalls: number;
  readonly outcome: Outcome;
}

const gatedMwArb: fc.Arbitrary<GatedMiddlewareKind> = fc.constantFrom(
  "pass",
  "shortCircuit",
  "shortCircuitOnSecond",
  "throwOnSecond",
  "catchSwallow",
  "doubleNextSwallowSecond",
  "doubleNextBoth",
  "retryOnFirstFail"
);

const gatedHandlerArb: fc.Arbitrary<GatedHandlerBehavior> = fc.constantFrom(
  "returnValue",
  "returnUndefined",
  "throwAlways",
  "throwOnFirst",
  "throwOnSecond"
);

const returnsHistoryArb: fc.Arbitrary<ReturnsHistory> = fc.record({
  middlewares: fc.array(gatedMwArb, { minLength: 0, maxLength: 3 }),
  handlerBehavior: gatedHandlerArb,
  hasArgsTransform: fc.boolean(),
  hasValidatorArgsTransform: fc.boolean(),
  hasValidatorReturnsTransform: fc.boolean(),
  hasReturnsTransform: fc.boolean(),
  validatorReturnsRejectsUndefined: fc.boolean(),
  inputValue: fc.integer({ min: -25, max: 25 }),
  baseReturn: fc.integer({ min: -25, max: 25 }),
});

/**
 * Pure reference model for handler-gated return transforms and double-next
 * state isolation. Tracks `handlerRan` and `handlerResult`, resetting both
 * before every `next()` invocation and running return transforms only if the
 * handler resolved on the final path.
 */
function modelGatedReturns(plan: ReturnsHistory): ReturnsObservation {
  const hookTrace: string[] = [];
  let n = plan.inputValue;

  if (plan.hasArgsTransform) {
    hookTrace.push("argsTransform");
    n = n * 2 + 1;
  }
  if (plan.hasValidatorArgsTransform) {
    hookTrace.push("validatorArgsTransform");
    n = n + 3;
  }

  let handlerRan = false;
  let handlerResult: unknown = undefined;
  let handlerCalls = 0;
  const mwVisits = plan.middlewares.map(() => 0);

  const runAt = (index: number): { ok: true } | { ok: false; message: string } => {
    if (index >= plan.middlewares.length) {
      handlerCalls += 1;
      hookTrace.push(`handler:${handlerCalls}`);
      switch (plan.handlerBehavior) {
        case "throwAlways":
          return { ok: false, message: `handler-err:${handlerCalls}` };
        case "throwOnFirst":
          if (handlerCalls === 1) {
            return { ok: false, message: "handler-err:1" };
          }
          handlerResult = plan.baseReturn + n + handlerCalls;
          handlerRan = true;
          return { ok: true };
        case "throwOnSecond":
          if (handlerCalls === 2) {
            return { ok: false, message: "handler-err:2" };
          }
          handlerResult = plan.baseReturn + n + handlerCalls;
          handlerRan = true;
          return { ok: true };
        case "returnUndefined":
          handlerResult = undefined;
          handlerRan = true;
          return { ok: true };
        case "returnValue":
          handlerResult = plan.baseReturn + n + handlerCalls;
          handlerRan = true;
          return { ok: true };
      }
    }

    mwVisits[index] = mwVisits[index]! + 1;
    const visit = mwVisits[index]!;
    const kind = plan.middlewares[index]!;

    const invokeNext = (): { ok: true } | { ok: false; message: string } => {
      handlerRan = false;
      handlerResult = undefined;
      return runAt(index + 1);
    };

    switch (kind) {
      case "pass":
        return invokeNext();
      case "shortCircuit":
        return { ok: true };
      case "shortCircuitOnSecond":
        if (visit === 2) return { ok: true };
        return invokeNext();
      case "throwOnSecond":
        if (visit === 2) return { ok: false, message: `mw-second-err:${index}` };
        return invokeNext();
      case "catchSwallow": {
        const res = invokeNext();
        if (!res.ok) return { ok: true };
        return res;
      }
      case "doubleNextSwallowSecond": {
        const first = invokeNext();
        if (!first.ok) return first;
        const second = invokeNext();
        if (!second.ok) return { ok: true };
        return second;
      }
      case "doubleNextBoth": {
        const first = invokeNext();
        if (!first.ok) return first;
        return invokeNext();
      }
      case "retryOnFirstFail": {
        const first = invokeNext();
        if (first.ok) return first;
        return invokeNext();
      }
    }
  };

  const chainStatus = runAt(0);
  if (!chainStatus.ok) {
    return {
      hookTrace,
      handlerCalls,
      outcome: { kind: "error", message: chainStatus.message },
    };
  }

  if (handlerRan) {
    if (plan.hasValidatorReturnsTransform) {
      hookTrace.push("validatorReturnsTransform");
      if (plan.validatorReturnsRejectsUndefined && handlerResult === undefined) {
        return {
          hookTrace,
          handlerCalls,
          outcome: { kind: "error", message: "validator-returns-rejected-undefined" },
        };
      }
      handlerResult =
        handlerResult === undefined ? "vret:undef" : `vret:${String(handlerResult)}`;
    }
    if (plan.hasReturnsTransform) {
      hookTrace.push("returnsTransform");
      handlerResult = `ret:${String(handlerResult)}`;
    }
  }

  return {
    hookTrace,
    handlerCalls,
    outcome: { kind: "ok", value: handlerResult },
  };
}

/** Plugin helper for installing the four transform hooks on a builder def. */
class TransformHooksPlugin extends ConvexBuilderWithFunctionKind<any, any, any, any, any> {
  constructor(builderOrDef: any) {
    const def =
      builderOrDef instanceof ConvexBuilderWithFunctionKind
        ? (builderOrDef as any).def
        : builderOrDef;
    super(def);
  }
  protected _clone(def: ConvexBuilderDef<any, any, any>): any {
    return new TransformHooksPlugin(def);
  }
  withHooks(hooks: {
    argsTransform?: (args: unknown) => unknown | Promise<unknown>;
    validatorArgsTransform?: (args: unknown) => unknown | Promise<unknown>;
    validatorReturnsTransform?: (result: unknown) => unknown | Promise<unknown>;
    returnsTransform?: (result: unknown) => unknown | Promise<unknown>;
  }) {
    return this._clone({
      ...(this as any).def,
      ...hooks,
    });
  }
}

oracleProperty({
  id: "pipeline-handler-gated-returns",
  owns: [
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler._executeWithMiddleware",
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler._call",
  ],
  law: {
    statement:
      "For every pipeline with return transforms and any short-circuiting, error-suppressing, or multi-next() middleware, neither validatorReturnsTransform nor returnsTransform runs unless the handler actually ran and returned on the final next() path, and no stale handlerResult leaks across multiple next() calls.",
    authority: `${AUTHORITY}: track handlerRan, gate return transforms on handler completion, and reset handlerRan/handlerResult on each next() attempt.`,
    limits:
      "Covers sequential awaited next() calls; concurrent unawaited next() calls inside one middleware are outside this law.",
  },
  histories: {
    arbitrary: returnsHistoryArb,
    runs: 50,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      "short-circuit-skips-returns",
      "error-suppressed-skips-returns",
      "double-next-second-throws-caught",
      "double-next-second-inner-short-circuits",
      "retry-succeeds-on-second",
      "handler-returns-undefined-runs-transforms",
      "all-four-transforms-normal",
    ],
    constructed: [
      {
        name: "short-circuit-skips-returns",
        enters: ["short-circuit-skips-returns"],
        build: (base): ReturnsHistory => ({
          ...base,
          middlewares: ["shortCircuit"],
          handlerBehavior: "returnValue",
          hasValidatorReturnsTransform: true,
          hasReturnsTransform: true,
          validatorReturnsRejectsUndefined: true,
        }),
      },
      {
        name: "error-suppressed-skips-returns",
        enters: ["error-suppressed-skips-returns"],
        build: (base): ReturnsHistory => ({
          ...base,
          middlewares: ["catchSwallow"],
          handlerBehavior: "throwAlways",
          hasValidatorReturnsTransform: true,
          hasReturnsTransform: true,
          validatorReturnsRejectsUndefined: true,
        }),
      },
      {
        name: "double-next-second-throws-caught",
        enters: ["double-next-second-throws-caught"],
        build: (base): ReturnsHistory => ({
          ...base,
          middlewares: ["doubleNextSwallowSecond"],
          handlerBehavior: "throwOnSecond",
          hasValidatorReturnsTransform: true,
          hasReturnsTransform: true,
          validatorReturnsRejectsUndefined: true,
        }),
      },
      {
        name: "double-next-second-inner-short-circuits",
        enters: ["double-next-second-inner-short-circuits"],
        build: (base): ReturnsHistory => ({
          ...base,
          middlewares: ["doubleNextBoth", "shortCircuitOnSecond"],
          handlerBehavior: "returnValue",
          hasValidatorReturnsTransform: true,
          hasReturnsTransform: true,
          validatorReturnsRejectsUndefined: true,
        }),
      },
      {
        name: "retry-succeeds-on-second",
        enters: ["retry-succeeds-on-second"],
        build: (base): ReturnsHistory => ({
          ...base,
          middlewares: ["retryOnFirstFail"],
          handlerBehavior: "throwOnFirst",
          hasValidatorReturnsTransform: true,
          hasReturnsTransform: true,
          validatorReturnsRejectsUndefined: false,
        }),
      },
      {
        name: "handler-returns-undefined-runs-transforms",
        enters: ["handler-returns-undefined-runs-transforms"],
        build: (base): ReturnsHistory => ({
          ...base,
          middlewares: ["pass"],
          handlerBehavior: "returnUndefined",
          hasValidatorReturnsTransform: true,
          hasReturnsTransform: true,
          validatorReturnsRejectsUndefined: false,
        }),
      },
      {
        name: "all-four-transforms-normal",
        enters: ["all-four-transforms-normal"],
        build: (base): ReturnsHistory => ({
          ...base,
          middlewares: ["pass"],
          handlerBehavior: "returnValue",
          hasArgsTransform: true,
          hasValidatorArgsTransform: true,
          hasValidatorReturnsTransform: true,
          hasReturnsTransform: true,
          validatorReturnsRejectsUndefined: false,
        }),
      },
    ],
  },
  model: (plan) => modelGatedReturns(plan),
  driver: async (plan, observe) => {
    try {
      const convex = createBuilder();
      const hookTrace: string[] = [];
      let handlerCalls = 0;

      let builder: any = convex
        .query()
        .input({ n: v.number() })
        .extend(TransformHooksPlugin)
        .withHooks({
          argsTransform: plan.hasArgsTransform
            ? async (raw: unknown) => {
                hookTrace.push("argsTransform");
                const a = raw as { n: number };
                return { n: a.n * 2 + 1 };
              }
            : undefined,
          validatorArgsTransform: plan.hasValidatorArgsTransform
            ? async (raw: unknown) => {
                hookTrace.push("validatorArgsTransform");
                const a = raw as { n: number };
                return { n: a.n + 3 };
              }
            : undefined,
          validatorReturnsTransform: plan.hasValidatorReturnsTransform
            ? async (res: unknown) => {
                hookTrace.push("validatorReturnsTransform");
                if (plan.validatorReturnsRejectsUndefined && res === undefined) {
                  throw new Error("validator-returns-rejected-undefined");
                }
                return res === undefined ? "vret:undef" : `vret:${String(res)}`;
              }
            : undefined,
          returnsTransform: plan.hasReturnsTransform
            ? async (res: unknown) => {
                hookTrace.push("returnsTransform");
                return `ret:${String(res)}`;
              }
            : undefined,
        });

      plan.middlewares.forEach((kind, index) => {
        let visits = 0;
        builder = builder.use(async (ctx: any, next: any) => {
          visits += 1;
          switch (kind) {
            case "pass":
              return next(ctx);
            case "shortCircuit":
              return { context: ctx };
            case "shortCircuitOnSecond":
              if (visits === 2) return { context: ctx };
              return next(ctx);
            case "throwOnSecond":
              if (visits === 2) throw new Error(`mw-second-err:${index}`);
              return next(ctx);
            case "catchSwallow":
              try {
                return await next(ctx);
              } catch {
                return { context: ctx };
              }
            case "doubleNextSwallowSecond": {
              await next(ctx);
              try {
                return await next(ctx);
              } catch {
                return { context: ctx };
              }
            }
            case "doubleNextBoth": {
              await next(ctx);
              return next(ctx);
            }
            case "retryOnFirstFail":
              try {
                return await next(ctx);
              } catch {
                return next(ctx);
              }
          }
        });
      });

      const fn = builder.handler(async (_ctx: any, args: { n: number }) => {
        handlerCalls += 1;
        hookTrace.push(`handler:${handlerCalls}`);
        switch (plan.handlerBehavior) {
          case "throwAlways":
            throw new Error(`handler-err:${handlerCalls}`);
          case "throwOnFirst":
            if (handlerCalls === 1) throw new Error("handler-err:1");
            return plan.baseReturn + args.n + handlerCalls;
          case "throwOnSecond":
            if (handlerCalls === 2) throw new Error("handler-err:2");
            return plan.baseReturn + args.n + handlerCalls;
          case "returnUndefined":
            return undefined;
          case "returnValue":
            return plan.baseReturn + args.n + handlerCalls;
        }
      });

      let outcome: Outcome;
      try {
        const value = await fn({}, { n: plan.inputValue });
        outcome = { kind: "ok", value };
      } catch (err) {
        outcome = { kind: "error", message: errorMessage(err) };
      }

      if (
        plan.middlewares.length === 1 &&
        plan.middlewares[0] === "shortCircuit" &&
        plan.hasValidatorReturnsTransform &&
        plan.hasReturnsTransform
      ) {
        observe("reach", "short-circuit-skips-returns");
      }
      if (
        plan.middlewares.length === 1 &&
        plan.middlewares[0] === "catchSwallow" &&
        plan.handlerBehavior === "throwAlways" &&
        plan.hasValidatorReturnsTransform &&
        plan.hasReturnsTransform
      ) {
        observe("reach", "error-suppressed-skips-returns");
      }
      if (
        plan.middlewares.length === 1 &&
        plan.middlewares[0] === "doubleNextSwallowSecond" &&
        plan.handlerBehavior === "throwOnSecond"
      ) {
        observe("reach", "double-next-second-throws-caught");
      }
      if (
        plan.middlewares.length === 2 &&
        plan.middlewares[0] === "doubleNextBoth" &&
        plan.middlewares[1] === "shortCircuitOnSecond" &&
        plan.handlerBehavior === "returnValue"
      ) {
        observe("reach", "double-next-second-inner-short-circuits");
      }
      if (
        plan.middlewares.length === 1 &&
        plan.middlewares[0] === "retryOnFirstFail" &&
        plan.handlerBehavior === "throwOnFirst"
      ) {
        observe("reach", "retry-succeeds-on-second");
      }
      if (
        plan.middlewares.length === 1 &&
        plan.middlewares[0] === "pass" &&
        plan.handlerBehavior === "returnUndefined" &&
        plan.hasValidatorReturnsTransform &&
        plan.hasReturnsTransform &&
        !plan.validatorReturnsRejectsUndefined
      ) {
        observe("reach", "handler-returns-undefined-runs-transforms");
      }
      if (
        plan.hasArgsTransform &&
        plan.hasValidatorArgsTransform &&
        plan.hasValidatorReturnsTransform &&
        plan.hasReturnsTransform &&
        plan.handlerBehavior === "returnValue" &&
        plan.middlewares.every((m) => m === "pass")
      ) {
        observe("reach", "all-four-transforms-normal");
      }

      observe("returns-result", {
        hookTrace,
        handlerCalls,
        outcome,
      } satisfies ReturnsObservation);
    } catch (err) {
      observe("unexpected-error", errorMessage(err));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const unexpected = getObservation<string>(observations, "unexpected-error");
    if (unexpected !== undefined) {
      return violation("unexpected-error", `unexpected error during gated-returns pipeline: ${unexpected}`, "handler-gated-returns", { actual: unexpected, expected: null });
    }
    const actual = getObservation<ReturnsObservation>(observations, "returns-result");
    if (!actual) {
      return differs("returns-result", "handler-gated-returns", actual, expected, "missing returns observation")!;
    }
    return (
      differs("returns-result.hookTrace", "handler-gated-returns", actual.hookTrace, expected.hookTrace, "transform hook trace differs") ??
      differs("returns-result.handlerCalls", "handler-gated-returns", actual.handlerCalls, expected.handlerCalls, "handler call count differs") ??
      differs("returns-result.outcome", "handler-gated-returns", actual.outcome, expected.outcome, "pipeline return outcome differs") ??
      pass
    );
  },
  calibrations: [
    {
      name: "spurious-return-transform-on-short-circuit",
      law: "handler-gated-returns",
      difference: "transform hook trace differs",
      history: { constructed: "short-circuit-skips-returns" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "returns-result") return obs;
          const val = obs.value as ReturnsObservation;
          return {
            ...obs,
            value: {
              ...val,
              hookTrace: [...val.hookTrace, "validatorReturnsTransform"],
            },
          };
        }),
    },
    {
      name: "stale-result-leak-on-double-next",
      law: "handler-gated-returns",
      difference: "pipeline return outcome differs",
      history: { constructed: "double-next-second-throws-caught" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "returns-result") return obs;
          const val = obs.value as ReturnsObservation;
          return {
            ...obs,
            value: {
              ...val,
              outcome: { kind: "ok", value: "leaked-stale" },
            },
          };
        }),
    },
  ],
});

// ===========================================================================
// Law 3: Callable vs registered execution parity
// ===========================================================================

type ParityMwKind = "pass" | "enrich" | "throwBefore" | "shortCircuit";

type ParityGuardMode = "normal" | "missingHandler" | "missingFunctionType";

interface ParityHistory {
  readonly kind: FunctionType;
  readonly visibility: "public" | "internal";
  readonly hasInputValidator: boolean;
  readonly hasReturnsValidator: boolean;
  readonly middlewares: ReadonlyArray<ParityMwKind>;
  readonly handlerOutcome: "return" | "throw";
  readonly hasArgsTransform: boolean;
  readonly hasReturnsTransform: boolean;
  readonly argValue: number;
  readonly ctxSeed: number;
  readonly guardMode: ParityGuardMode;
}

interface SingleRunTrace {
  readonly trace: ReadonlyArray<string>;
  readonly handlerCtx: Record<string, unknown> | null;
  readonly outcome: Outcome;
}

interface RegistrationMeta {
  readonly isQuery: boolean;
  readonly isMutation: boolean;
  readonly isAction: boolean;
  readonly isPublic: boolean;
  readonly isInternal: boolean;
  readonly hasExportedArgsField: boolean;
  readonly hasExportedReturns: boolean;
}

interface ParityObservation {
  readonly mode: ParityGuardMode;
  readonly direct?: SingleRunTrace;
  readonly registered?: SingleRunTrace;
  readonly meta?: RegistrationMeta;
  readonly directGuardError?: string;
  readonly registerGuardError?: string;
}

const parityHistoryArb: fc.Arbitrary<ParityHistory> = fc.record({
  kind: fc.constantFrom("query" as const, "mutation" as const, "action" as const),
  visibility: fc.constantFrom("public" as const, "internal" as const),
  hasInputValidator: fc.boolean(),
  hasReturnsValidator: fc.boolean(),
  middlewares: fc.array(
    fc.constantFrom(
      "pass" as const,
      "enrich" as const,
      "throwBefore" as const,
      "shortCircuit" as const
    ),
    { minLength: 0, maxLength: 3 }
  ),
  handlerOutcome: fc.constantFrom("return" as const, "throw" as const),
  hasArgsTransform: fc.boolean(),
  hasReturnsTransform: fc.boolean(),
  argValue: fc.integer({ min: -30, max: 30 }),
  ctxSeed: fc.integer({ min: 0, max: 30 }),
  guardMode: fc.constantFrom(
    "normal" as const,
    "missingHandler" as const,
    "missingFunctionType" as const
  ),
});

/** Pure reference model for direct-vs-registered execution and registration metadata. */
function modelParity(plan: ParityHistory): ParityObservation {
  if (plan.guardMode === "missingHandler") {
    return {
      mode: "missingHandler",
      directGuardError: "Handler not set.",
      registerGuardError:
        "Handler not set. Call .handler() before .public() or .internal().",
    };
  }
  if (plan.guardMode === "missingFunctionType") {
    return {
      mode: "missingFunctionType",
      registerGuardError:
        "Function type not set. Call .query(), .mutation(), or .action() first.",
    };
  }

  const trace: string[] = [];
  let n = plan.argValue;
  if (plan.hasArgsTransform) {
    trace.push("argsTransform");
    n = n + 5;
  }

  let ctx: Record<string, unknown> = { seed: plan.ctxSeed };
  let handlerCtx: Record<string, unknown> | null = null;
  let handlerRan = false;
  let handlerResult: unknown = undefined;
  let err: string | null = null;

  const enterIndices: number[] = [];
  let stopped = false;
  for (let i = 0; i < plan.middlewares.length; i += 1) {
    const mw = plan.middlewares[i]!;
    trace.push(`enter:${i}`);
    if (mw === "throwBefore") {
      err = `mw-err:${i}`;
      stopped = true;
      break;
    }
    if (mw === "shortCircuit") {
      stopped = true;
      break;
    }
    if (mw === "enrich") {
      ctx = { ...ctx, [`m${i}`]: i + 10 };
    }
    enterIndices.push(i);
  }

  if (!stopped) {
    trace.push("handler");
    handlerCtx = sortedRecord(ctx);
    if (plan.handlerOutcome === "throw") {
      err = "parity-handler-err";
    } else {
      handlerRan = true;
      handlerResult = n + plan.ctxSeed;
    }
  }

  if (err === null) {
    for (let i = enterIndices.length - 1; i >= 0; i -= 1) {
      trace.push(`leave:${enterIndices[i]!}`);
    }
    if (handlerRan && plan.hasReturnsTransform) {
      trace.push("returnsTransform");
      handlerResult = Number(handlerResult) * 3;
    }
  }

  const singleRun: SingleRunTrace = {
    trace,
    handlerCtx,
    outcome:
      err !== null
        ? { kind: "error", message: err }
        : { kind: "ok", value: handlerResult },
  };

  return {
    mode: "normal",
    direct: singleRun,
    registered: singleRun,
    meta: {
      isQuery: plan.kind === "query",
      isMutation: plan.kind === "mutation",
      isAction: plan.kind === "action",
      isPublic: plan.visibility === "public",
      isInternal: plan.visibility === "internal",
      hasExportedArgsField: plan.hasInputValidator,
      hasExportedReturns: plan.hasReturnsValidator,
    },
  };
}

oracleProperty({
  id: "pipeline-callable-registered-parity",
  owns: [
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler._call",
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler.public",
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler.internal",
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler._register",
  ],
  law: {
    statement:
      "For every function kind, visibility, validator configuration, and pipeline outcome, fn(ctx, args) and fn.public()._handler(ctx, args) / fn.internal()._handler(ctx, args) match on trace, handler context, return value, and thrown error, and registration preserves kind, visibility, and validator metadata.",
    authority: `${AUTHORITY}: direct callable execution and registered _handler execution match on trace, context, return value, and thrown error.`,
    limits:
      "Invokes registered._handler(ctx, args) and inspects exportArgs()/exportReturns() directly rather than a live Convex server runtime.",
  },
  histories: {
    arbitrary: parityHistoryArb,
    runs: 40,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      "public-query",
      "internal-query",
      "public-mutation",
      "internal-mutation",
      "public-action",
      "internal-action",
      "with-validators",
      "without-validators",
      "error-parity",
      "missing-handler-guard",
      "missing-function-type-guard",
    ],
    constructed: [
      {
        name: "public-query-with-validators",
        enters: ["public-query", "with-validators"],
        build: (base): ParityHistory => ({
          ...base,
          kind: "query",
          visibility: "public",
          hasInputValidator: true,
          hasReturnsValidator: true,
          middlewares: ["enrich", "pass"],
          handlerOutcome: "return",
          guardMode: "normal",
        }),
      },
      {
        name: "internal-query-without-validators",
        enters: ["internal-query", "without-validators"],
        build: (base): ParityHistory => ({
          ...base,
          kind: "query",
          visibility: "internal",
          hasInputValidator: false,
          hasReturnsValidator: false,
          middlewares: ["pass"],
          handlerOutcome: "return",
          guardMode: "normal",
        }),
      },
      {
        name: "public-mutation-error-parity",
        enters: ["public-mutation", "error-parity"],
        build: (base): ParityHistory => ({
          ...base,
          kind: "mutation",
          visibility: "public",
          middlewares: ["enrich"],
          handlerOutcome: "throw",
          guardMode: "normal",
        }),
      },
      {
        name: "internal-mutation",
        enters: ["internal-mutation"],
        build: (base): ParityHistory => ({
          ...base,
          kind: "mutation",
          visibility: "internal",
          middlewares: ["pass"],
          handlerOutcome: "return",
          guardMode: "normal",
        }),
      },
      {
        name: "public-action",
        enters: ["public-action"],
        build: (base): ParityHistory => ({
          ...base,
          kind: "action",
          visibility: "public",
          middlewares: ["enrich"],
          handlerOutcome: "return",
          guardMode: "normal",
        }),
      },
      {
        name: "internal-action",
        enters: ["internal-action"],
        build: (base): ParityHistory => ({
          ...base,
          kind: "action",
          visibility: "internal",
          middlewares: ["shortCircuit"],
          handlerOutcome: "return",
          guardMode: "normal",
        }),
      },
      {
        name: "missing-handler-guard",
        enters: ["missing-handler-guard"],
        build: (base): ParityHistory => ({
          ...base,
          guardMode: "missingHandler",
        }),
      },
      {
        name: "missing-function-type-guard",
        enters: ["missing-function-type-guard"],
        build: (base): ParityHistory => ({
          ...base,
          guardMode: "missingFunctionType",
        }),
      },
    ],
  },
  model: (plan) => modelParity(plan),
  driver: async (plan, observe) => {
    try {
      if (plan.guardMode === "missingHandler") {
        const handlerless: any = new ConvexBuilderWithHandler({
          functionType: plan.kind,
          middlewares: [],
          handler: undefined,
        });
        let directGuardError = "";
        try {
          await handlerless({}, {});
        } catch (err) {
          directGuardError = errorMessage(err);
        }
        let registerGuardError = "";
        try {
          plan.visibility === "public"
            ? handlerless.public()
            : handlerless.internal();
        } catch (err) {
          registerGuardError = errorMessage(err);
        }
        observe("reach", "missing-handler-guard");
        observe("parity-result", {
          mode: "missingHandler",
          directGuardError,
          registerGuardError,
        } satisfies ParityObservation);
        return;
      }

      if (plan.guardMode === "missingFunctionType") {
        const kindless: any = new ConvexBuilderWithHandler({
          functionType: undefined as any,
          middlewares: [],
          handler: async () => 1,
        });
        let registerGuardError = "";
        try {
          plan.visibility === "public" ? kindless.public() : kindless.internal();
        } catch (err) {
          registerGuardError = errorMessage(err);
        }
        observe("reach", "missing-function-type-guard");
        observe("parity-result", {
          mode: "missingFunctionType",
          registerGuardError,
        } satisfies ParityObservation);
        return;
      }

      const buildCallable = () => {
        const convex = createBuilder();
        let trace: string[] = [];
        let handlerCtx: Record<string, unknown> | null = null;

        let builder: any =
          plan.kind === "query"
            ? convex.query()
            : plan.kind === "mutation"
              ? convex.mutation()
              : convex.action();

        if (plan.hasInputValidator) {
          builder = builder.input({ n: v.number() });
        }
        if (plan.hasReturnsValidator) {
          builder = builder.returns(v.number());
        }

        builder = builder.extend(TransformHooksPlugin).withHooks({
          argsTransform: plan.hasArgsTransform
            ? async (raw: unknown) => {
                trace.push("argsTransform");
                const a = raw as { n: number };
                return { n: a.n + 5 };
              }
            : undefined,
          returnsTransform: plan.hasReturnsTransform
            ? async (res: unknown) => {
                trace.push("returnsTransform");
                return Number(res) * 3;
              }
            : undefined,
        });

        plan.middlewares.forEach((mw, i) => {
          builder = builder.use(async (ctx: any, next: any) => {
            trace.push(`enter:${i}`);
            if (mw === "throwBefore") throw new Error(`mw-err:${i}`);
            if (mw === "shortCircuit") return { context: ctx };
            const nextCtx = mw === "enrich" ? { ...ctx, [`m${i}`]: i + 10 } : ctx;
            const res = await next(nextCtx);
            trace.push(`leave:${i}`);
            return res;
          });
        });

        const fn: any = builder.handler(
          async (ctx: Record<string, unknown>, args: { n: number }) => {
            trace.push("handler");
            handlerCtx = sortedRecord(ctx);
            if (plan.handlerOutcome === "throw") {
              throw new Error("parity-handler-err");
            }
            return args.n + Number(ctx.seed);
          }
        );

        const resetRun = () => {
          trace = [];
          handlerCtx = null;
        };
        const snapshot = () => ({ trace: [...trace], handlerCtx });
        return { fn, resetRun, snapshot };
      };

      const { fn, resetRun, snapshot } = buildCallable();
      const reg: any = plan.visibility === "public" ? fn.public() : fn.internal();

      // Direct callable run
      resetRun();
      let directOutcome: Outcome;
      try {
        const value = await fn({ seed: plan.ctxSeed }, { n: plan.argValue });
        directOutcome = { kind: "ok", value };
      } catch (err) {
        directOutcome = { kind: "error", message: errorMessage(err) };
      }
      const directSnap = snapshot();
      const direct: SingleRunTrace = {
        trace: directSnap.trace,
        handlerCtx: directSnap.handlerCtx,
        outcome: directOutcome,
      };

      // Registered _handler run
      resetRun();
      let regOutcome: Outcome;
      try {
        const value = await reg._handler({ seed: plan.ctxSeed }, { n: plan.argValue });
        regOutcome = { kind: "ok", value };
      } catch (err) {
        regOutcome = { kind: "error", message: errorMessage(err) };
      }
      const regSnap = snapshot();
      const registered: SingleRunTrace = {
        trace: regSnap.trace,
        handlerCtx: regSnap.handlerCtx,
        outcome: regOutcome,
      };

      const exportedArgsJson = JSON.parse(reg.exportArgs()) as {
        type: string;
        value?: Record<string, unknown>;
      };
      const exportedReturnsJson = JSON.parse(reg.exportReturns()) as unknown;

      const meta: RegistrationMeta = {
        isQuery: Boolean(reg.isQuery),
        isMutation: Boolean(reg.isMutation),
        isAction: Boolean(reg.isAction),
        isPublic: Boolean(reg.isPublic),
        isInternal: Boolean(reg.isInternal),
        hasExportedArgsField:
          exportedArgsJson.value !== undefined && "n" in exportedArgsJson.value,
        hasExportedReturns: exportedReturnsJson !== null,
      };

      observe("reach", `${plan.visibility}-${plan.kind}`);
      if (plan.hasInputValidator && plan.hasReturnsValidator) {
        observe("reach", "with-validators");
      }
      if (!plan.hasInputValidator && !plan.hasReturnsValidator) {
        observe("reach", "without-validators");
      }
      if (plan.handlerOutcome === "throw" && directOutcome.kind === "error") {
        observe("reach", "error-parity");
      }

      observe("parity-result", {
        mode: "normal",
        direct,
        registered,
        meta,
      } satisfies ParityObservation);
    } catch (err) {
      observe("unexpected-error", errorMessage(err));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const unexpected = getObservation<string>(observations, "unexpected-error");
    if (unexpected !== undefined) {
      return violation("unexpected-error", `unexpected error during parity check: ${unexpected}`, "callable-registered-parity", { actual: unexpected, expected: null });
    }
    const actual = getObservation<ParityObservation>(observations, "parity-result");
    if (!actual) {
      return differs("parity-result", "callable-registered-parity", actual, expected, "missing parity observation")!;
    }
    if (expected.mode !== "normal") {
      return (
        differs("parity-result.directGuardError", "callable-registered-parity", actual.directGuardError, expected.directGuardError, "direct guard error differs") ??
        differs("parity-result.registerGuardError", "callable-registered-parity", actual.registerGuardError, expected.registerGuardError, "register guard error differs") ??
        pass
      );
    }
    return (
      differs("parity-result.direct-vs-registered", "callable-registered-parity", actual.direct, actual.registered, "direct callable and registered _handler diverged") ??
      differs("parity-result.direct", "callable-registered-parity", actual.direct, expected.direct, "direct execution differs from model") ??
      differs("parity-result.meta", "callable-registered-parity", actual.meta, expected.meta, "registration metadata differs") ??
      pass
    );
  },
  calibrations: [
    {
      name: "registered-outcome-diverges-from-callable",
      law: "callable-registered-parity",
      difference: "direct callable and registered _handler diverged",
      history: { constructed: "public-query-with-validators" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "parity-result") return obs;
          const val = obs.value as ParityObservation;
          if (!val.registered) return obs;
          return {
            ...obs,
            value: {
              ...val,
              registered: {
                ...val.registered,
                outcome: { kind: "ok", value: 999999 },
              },
            },
          };
        }),
    },
    {
      name: "wrong-visibility-metadata",
      law: "callable-registered-parity",
      difference: "registration metadata differs",
      history: { constructed: "internal-query-without-validators" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "parity-result") return obs;
          const val = obs.value as ParityObservation;
          if (!val.meta) return obs;
          return {
            ...obs,
            value: {
              ...val,
              meta: { ...val.meta, isPublic: true, isInternal: false },
            },
          };
        }),
    },
  ],
});

// ===========================================================================
// Law 4: Builder immutability under branching DAGs
// ===========================================================================

type KindStepOp =
  | "use"
  | "inputSimple"
  | "inputExtended"
  | "returnsNum"
  | "returnsStr"
  | "extendSub"
  | "extendFactory";

interface ImmutabilityHistory {
  readonly rootKindA: FunctionType;
  readonly rootKindB: FunctionType;
  readonly seedPluginTransforms: boolean;
  readonly sharedSteps: ReadonlyArray<KindStepOp>;
  readonly branchASteps: ReadonlyArray<KindStepOp>;
  readonly branchBSteps: ReadonlyArray<KindStepOp>;
  readonly callableChildPostMwCount: number;
  readonly argValue: number;
  readonly checkDuplicateHandlerGuard: boolean;
}

interface NodeDigest {
  readonly kind: FunctionType;
  readonly mwTags: ReadonlyArray<string>;
  readonly argsFields: ReadonlyArray<string>;
  readonly hasReturns: boolean;
  readonly returnValue: unknown;
  readonly isExtendedSub: boolean;
}

interface ImmutabilityObservation {
  readonly baseBefore: NodeDigest;
  readonly baseAfter: NodeDigest;
  readonly branchA: NodeDigest;
  readonly branchB: NodeDigest;
  readonly rootB: NodeDigest;
  readonly callableBefore: NodeDigest;
  readonly callableAfter: NodeDigest;
  readonly callableChild: NodeDigest;
  readonly callableSibling: NodeDigest;
  readonly duplicateHandlerError: string | null;
}

const kindStepArb: fc.Arbitrary<KindStepOp> = fc.constantFrom(
  "use",
  "inputSimple",
  "inputExtended",
  "returnsNum",
  "returnsStr",
  "extendSub",
  "extendFactory"
);

const immutabilityHistoryArb: fc.Arbitrary<ImmutabilityHistory> = fc.record({
  rootKindA: fc.constantFrom("query" as const, "mutation" as const, "action" as const),
  rootKindB: fc.constantFrom("query" as const, "mutation" as const, "action" as const),
  seedPluginTransforms: fc.boolean(),
  sharedSteps: fc.array(kindStepArb, { minLength: 0, maxLength: 3 }),
  branchASteps: fc.array(kindStepArb, { minLength: 0, maxLength: 3 }),
  branchBSteps: fc.array(kindStepArb, { minLength: 0, maxLength: 3 }),
  callableChildPostMwCount: fc.integer({ min: 0, max: 2 }),
  argValue: fc.integer({ min: -20, max: 20 }),
  checkDuplicateHandlerGuard: fc.boolean(),
});

interface AbstractBuilderState {
  kind: FunctionType;
  mwTags: string[];
  argsFields: string[];
  hasReturns: boolean;
  hasValidatorArgsTransform: boolean;
  hasValidatorReturnsTransform: boolean;
  isExtendedSub: boolean;
}

function applyKindStepsModel(
  initial: AbstractBuilderState,
  prefix: string,
  steps: ReadonlyArray<KindStepOp>
): AbstractBuilderState {
  const state: AbstractBuilderState = {
    ...initial,
    mwTags: [...initial.mwTags],
    argsFields: [...initial.argsFields],
  };
  steps.forEach((op, idx) => {
    switch (op) {
      case "use":
        state.mwTags.push(`${prefix}-mw-${idx}`);
        break;
      case "inputSimple":
        state.argsFields = ["n"];
        state.hasValidatorArgsTransform = false;
        break;
      case "inputExtended":
        state.argsFields = ["extra", "n"];
        state.hasValidatorArgsTransform = false;
        break;
      case "returnsNum":
        state.hasReturns = true;
        state.hasValidatorReturnsTransform = false;
        break;
      case "returnsStr":
        state.hasReturns = true;
        state.hasValidatorReturnsTransform = false;
        break;
      case "extendSub":
        state.isExtendedSub = true;
        break;
      case "extendFactory":
        state.mwTags.push(`${prefix}-ext-${idx}`);
        break;
    }
  });
  return state;
}

function digestFromModel(
  state: AbstractBuilderState,
  argValue: number,
  extraPostTags: ReadonlyArray<string> = []
): NodeDigest {
  const n = state.hasValidatorArgsTransform ? argValue + 100 : argValue;
  const raw = n + state.mwTags.length + extraPostTags.length;
  const returnValue = state.hasValidatorReturnsTransform ? raw + 1000 : raw;
  return {
    kind: state.kind,
    mwTags: [...state.mwTags, ...extraPostTags],
    argsFields: [...state.argsFields],
    hasReturns: state.hasReturns,
    returnValue,
    isExtendedSub: state.isExtendedSub,
  };
}

/** Pure reference model for branching builder DAG immutability. */
function modelImmutability(plan: ImmutabilityHistory): ImmutabilityObservation {
  const seed: AbstractBuilderState = {
    kind: plan.rootKindA,
    mwTags: [],
    argsFields: [],
    hasReturns: false,
    hasValidatorArgsTransform: plan.seedPluginTransforms,
    hasValidatorReturnsTransform: plan.seedPluginTransforms,
    isExtendedSub: false,
  };

  const baseState = applyKindStepsModel(seed, "shared", plan.sharedSteps);
  const branchAState = applyKindStepsModel(baseState, "branchA", plan.branchASteps);
  const branchBState = applyKindStepsModel(baseState, "branchB", plan.branchBSteps);
  const rootBState: AbstractBuilderState = {
    kind: plan.rootKindB,
    mwTags: [],
    argsFields: [],
    hasReturns: false,
    hasValidatorArgsTransform: false,
    hasValidatorReturnsTransform: false,
    isExtendedSub: false,
  };

  const baseDigest = digestFromModel(baseState, plan.argValue);
  const branchADigest = digestFromModel(branchAState, plan.argValue);
  const branchBDigest = digestFromModel(branchBState, plan.argValue);
  const rootBDigest = digestFromModel(rootBState, plan.argValue);

  const childTags: string[] = [];
  for (let i = 0; i < plan.callableChildPostMwCount; i += 1) {
    childTags.push(`post-child-${i}`);
  }
  const siblingTags = ["post-sibling-0"];

  return {
    baseBefore: baseDigest,
    baseAfter: baseDigest,
    branchA: branchADigest,
    branchB: branchBDigest,
    rootB: rootBDigest,
    callableBefore: branchADigest,
    callableAfter: branchADigest,
    callableChild: digestFromModel(branchAState, plan.argValue, childTags),
    callableSibling: digestFromModel(branchAState, plan.argValue, siblingTags),
    duplicateHandlerError: plan.checkDuplicateHandlerGuard
      ? "Handler already defined. Only one handler can be set per function chain."
      : null,
  };
}

class CustomKindSub extends ConvexBuilderWithFunctionKind<any, any, any, any, any> {
  constructor(builderOrDef: any) {
    const def =
      builderOrDef instanceof ConvexBuilderWithFunctionKind
        ? (builderOrDef as any).def
        : builderOrDef;
    super(def);
  }
  protected _clone(def: ConvexBuilderDef<any, any, any>): any {
    return new CustomKindSub(def);
  }
  isCustomKindSub(): boolean {
    return true;
  }
}

function applyKindStepsRuntime(
  start: any,
  prefix: string,
  steps: ReadonlyArray<KindStepOp>
): any {
  let b = start;
  steps.forEach((op, idx) => {
    switch (op) {
      case "use": {
        const tag = `${prefix}-mw-${idx}`;
        b = b.use(async (ctx: any, next: any) =>
          next({ ...ctx, tags: [...(ctx.tags ?? []), tag] })
        );
        break;
      }
      case "inputSimple":
        b = b.input({ n: v.number() });
        break;
      case "inputExtended":
        b = b.input({ n: v.number(), extra: v.optional(v.string()) });
        break;
      case "returnsNum":
        b = b.returns(v.number());
        break;
      case "returnsStr":
        b = b.returns(v.string());
        break;
      case "extendSub":
        b = b.extend(CustomKindSub);
        break;
      case "extendFactory": {
        const tag = `${prefix}-ext-${idx}`;
        b = b.extend((builder: any) =>
          builder.use(async (ctx: any, next: any) =>
            next({ ...ctx, tags: [...(ctx.tags ?? []), tag] })
          )
        );
        break;
      }
    }
  });
  return b;
}

async function digestCallableRuntime(
  callable: any,
  argValue: number,
  isExtendedSub: boolean
): Promise<NodeDigest> {
  const reg: any = callable.public();
  const kind: FunctionType = reg.isQuery
    ? "query"
    : reg.isMutation
      ? "mutation"
      : "action";
  const argsJson = JSON.parse(reg.exportArgs()) as {
    value?: Record<string, unknown>;
  };
  const argsFields = Object.keys(argsJson.value ?? {}).sort();
  const hasReturns = JSON.parse(reg.exportReturns()) !== null;
  let observedTags: string[] = [];
  const ctx: any = {
    tags: [] as string[],
    recordTags: (t: string[]) => {
      observedTags = t;
    },
  };
  const returnValue = await callable(ctx, { n: argValue });
  return {
    kind,
    mwTags: observedTags,
    argsFields,
    hasReturns,
    returnValue,
    isExtendedSub,
  };
}

function attachDigestHandler(kindBuilder: any): any {
  return kindBuilder.handler(async (ctx: any, args: { n: number }) => {
    const tags: string[] = ctx.tags ?? [];
    ctx.recordTags(tags);
    return args.n + tags.length;
  });
}

oracleProperty({
  id: "pipeline-builder-immutability",
  owns: [
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler.use",
    "src/ConvexBuilderWithFunctionKind.ts#ConvexBuilderWithFunctionKind._clone",
    "src/ConvexBuilderWithFunctionKind.ts#ConvexBuilderWithFunctionKind.use",
    "src/ConvexBuilderWithFunctionKind.ts#ConvexBuilderWithFunctionKind.input",
    "src/ConvexBuilderWithFunctionKind.ts#ConvexBuilderWithFunctionKind.returns",
    "src/ConvexBuilderWithFunctionKind.ts#ConvexBuilderWithFunctionKind.handler",
    "src/ConvexBuilderWithFunctionKind.ts#ConvexBuilderWithFunctionKind.extend",
    "src/ConvexBuilder.ts#ConvexBuilder.query",
    "src/ConvexBuilder.ts#ConvexBuilder.mutation",
    "src/ConvexBuilder.ts#ConvexBuilder.action",
  ],
  law: {
    statement:
      "For every branching DAG of .query, .mutation, .action, .use, .input, .returns, .handler, and .extend, deriving a sibling or child never mutates any previously created builder or callable.",
    authority: `${AUTHORITY}: builder immutability under branching DAGs.`,
    limits:
      "Checks behavioral immutability through execution results, middleware traces, registration validator metadata, and subclass preservation.",
  },
  histories: {
    arbitrary: immutabilityHistoryArb,
    runs: 40,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      "forked-root-kinds",
      "forked-kind-branches",
      "validator-transform-cleared-on-child-only",
      "subclass-preserved-on-clone",
      "forked-callable-post-use",
      "duplicate-handler-guard",
    ],
    constructed: [
      {
        name: "forked-root-and-branches",
        enters: ["forked-root-kinds", "forked-kind-branches", "forked-callable-post-use"],
        build: (base): ImmutabilityHistory => ({
          ...base,
          rootKindA: "query",
          rootKindB: "mutation",
          seedPluginTransforms: false,
          sharedSteps: ["use", "inputSimple"],
          branchASteps: ["use", "returnsNum"],
          branchBSteps: ["use", "inputExtended", "extendFactory"],
          callableChildPostMwCount: 2,
          checkDuplicateHandlerGuard: false,
        }),
      },
      {
        name: "validator-transform-cleared-on-child-only",
        enters: ["validator-transform-cleared-on-child-only"],
        build: (base): ImmutabilityHistory => ({
          ...base,
          rootKindA: "action",
          rootKindB: "query",
          seedPluginTransforms: true,
          sharedSteps: [],
          branchASteps: ["inputSimple", "returnsNum"],
          branchBSteps: ["use"],
          callableChildPostMwCount: 1,
          checkDuplicateHandlerGuard: false,
        }),
      },
      {
        name: "subclass-preserved-and-duplicate-handler",
        enters: ["subclass-preserved-on-clone", "duplicate-handler-guard"],
        build: (base): ImmutabilityHistory => ({
          ...base,
          rootKindA: "mutation",
          rootKindB: "action",
          seedPluginTransforms: false,
          sharedSteps: ["extendSub"],
          branchASteps: ["use", "inputSimple", "returnsStr"],
          branchBSteps: ["use"],
          callableChildPostMwCount: 1,
          checkDuplicateHandlerGuard: true,
        }),
      },
    ],
  },
  model: (plan) => modelImmutability(plan),
  driver: async (plan, observe) => {
    try {
      const convex = createBuilder();
      const startKind = (kind: FunctionType) =>
        kind === "query"
          ? convex.query()
          : kind === "mutation"
            ? convex.mutation()
            : convex.action();

      let rootA: any = startKind(plan.rootKindA);
      if (plan.seedPluginTransforms) {
        rootA = rootA.extend(TransformHooksPlugin).withHooks({
          validatorArgsTransform: (raw: unknown) => {
            const a = raw as { n: number };
            return { n: a.n + 100 };
          },
          validatorReturnsTransform: (res: unknown) => Number(res) + 1000,
        });
      }

      const baseBuilder = applyKindStepsRuntime(rootA, "shared", plan.sharedSteps);
      const baseIsSub = typeof baseBuilder.isCustomKindSub === "function";
      const baseBefore = await digestCallableRuntime(
        attachDigestHandler(baseBuilder),
        plan.argValue,
        baseIsSub
      );

      const branchABuilder = applyKindStepsRuntime(baseBuilder, "branchA", plan.branchASteps);
      const branchBBuilder = applyKindStepsRuntime(baseBuilder, "branchB", plan.branchBSteps);
      const rootBBuilder = startKind(plan.rootKindB);

      const branchAIsSub = typeof branchABuilder.isCustomKindSub === "function";
      const branchBIsSub = typeof branchBBuilder.isCustomKindSub === "function";

      const callableA = attachDigestHandler(branchABuilder);
      const callableBefore = await digestCallableRuntime(
        callableA,
        plan.argValue,
        branchAIsSub
      );

      let callableChild = callableA;
      for (let i = 0; i < plan.callableChildPostMwCount; i += 1) {
        const tag = `post-child-${i}`;
        callableChild = callableChild.use(async (ctx: any, next: any) =>
          next({ ...ctx, tags: [...(ctx.tags ?? []), tag] })
        );
      }
      const callableSibling = callableA.use(async (ctx: any, next: any) =>
        next({ ...ctx, tags: [...(ctx.tags ?? []), "post-sibling-0"] })
      );

      // Re-evaluate earlier nodes AFTER all sibling/child forks exist
      const baseAfter = await digestCallableRuntime(
        attachDigestHandler(baseBuilder),
        plan.argValue,
        typeof baseBuilder.isCustomKindSub === "function"
      );
      const callableAfter = await digestCallableRuntime(
        callableA,
        plan.argValue,
        branchAIsSub
      );

      const branchADigest = await digestCallableRuntime(
        callableA,
        plan.argValue,
        branchAIsSub
      );
      const branchBDigest = await digestCallableRuntime(
        attachDigestHandler(branchBBuilder),
        plan.argValue,
        branchBIsSub
      );
      const rootBDigest = await digestCallableRuntime(
        attachDigestHandler(rootBBuilder),
        plan.argValue,
        false
      );
      const callableChildDigest = await digestCallableRuntime(
        callableChild,
        plan.argValue,
        branchAIsSub
      );
      const callableSiblingDigest = await digestCallableRuntime(
        callableSibling,
        plan.argValue,
        branchAIsSub
      );

      let duplicateHandlerError: string | null = null;
      if (plan.checkDuplicateHandlerGuard) {
        const alreadyHandled = new ConvexBuilderWithFunctionKind({
          functionType: plan.rootKindA,
          middlewares: [],
          handler: async () => 1,
        });
        try {
          alreadyHandled.handler(async () => 2);
        } catch (err) {
          duplicateHandlerError = errorMessage(err);
        }
        observe("reach", "duplicate-handler-guard");
      }

      if (plan.rootKindA !== plan.rootKindB) {
        observe("reach", "forked-root-kinds");
      }
      if (plan.branchASteps.length > 0 && plan.branchBSteps.length > 0) {
        observe("reach", "forked-kind-branches");
      }
      if (
        plan.seedPluginTransforms &&
        (plan.branchASteps.includes("inputSimple") ||
          plan.branchASteps.includes("inputExtended")) &&
        (plan.branchASteps.includes("returnsNum") ||
          plan.branchASteps.includes("returnsStr"))
      ) {
        observe("reach", "validator-transform-cleared-on-child-only");
      }
      if (baseIsSub && branchAIsSub && branchBIsSub) {
        observe("reach", "subclass-preserved-on-clone");
      }
      if (plan.callableChildPostMwCount > 0) {
        observe("reach", "forked-callable-post-use");
      }

      observe("immutability-result", {
        baseBefore,
        baseAfter,
        branchA: branchADigest,
        branchB: branchBDigest,
        rootB: rootBDigest,
        callableBefore,
        callableAfter,
        callableChild: callableChildDigest,
        callableSibling: callableSiblingDigest,
        duplicateHandlerError,
      } satisfies ImmutabilityObservation);
    } catch (err) {
      observe("unexpected-error", errorMessage(err));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const unexpected = getObservation<string>(observations, "unexpected-error");
    if (unexpected !== undefined) {
      return violation("unexpected-error", `unexpected error during branching DAG: ${unexpected}`, "builder-immutability", { actual: unexpected, expected: null });
    }
    const actual = getObservation<ImmutabilityObservation>(
      observations,
      "immutability-result"
    );
    if (!actual) {
      return differs("immutability-result", "builder-immutability", actual, expected, "missing immutability observation")!;
    }
    return (
      differs("immutability.baseBefore-vs-baseAfter", "builder-immutability", actual.baseAfter, actual.baseBefore, "base builder mutated after branching") ??
      differs("immutability.callableBefore-vs-callableAfter", "builder-immutability", actual.callableAfter, actual.callableBefore, "callable mutated after post-handler .use() forks") ??
      differs("immutability.all", "builder-immutability", actual, expected, "branching DAG node differs from model") ??
      pass
    );
  },
  calibrations: [
    {
      name: "base-mutated-by-branch",
      law: "builder-immutability",
      difference: "base builder mutated after branching",
      history: { constructed: "forked-root-and-branches" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "immutability-result") return obs;
          const val = obs.value as ImmutabilityObservation;
          return {
            ...obs,
            value: {
              ...val,
              baseAfter: {
                ...val.baseAfter,
                mwTags: [...val.baseAfter.mwTags, "leaked-from-branch"],
              },
            },
          };
        }),
    },
    {
      name: "callable-mutated-by-post-use",
      law: "builder-immutability",
      difference: "callable mutated after post-handler .use() forks",
      history: { constructed: "forked-root-and-branches" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "immutability-result") return obs;
          const val = obs.value as ImmutabilityObservation;
          return {
            ...obs,
            value: {
              ...val,
              callableAfter: {
                ...val.callableAfter,
                mwTags: [...val.callableAfter.mwTags, "leaked-post-mw"],
              },
            },
          };
        }),
    },
  ],
});

// ===========================================================================
// Law 5: Callable .extend() preservation
// ===========================================================================

type ExtendMode =
  | "identityFactory"
  | "invokingFactory"
  | "chainingFactory"
  | "subclassDirect"
  | "subclassMultiLevel"
  | "subclassWithOverride"
  | "subclassWithInstanceField"
  | "subclassWithNonFnProto"
  | "subclassWithSymbolMethod"
  | "wrapperClass";

interface CallableExtendHistory {
  readonly kind: FunctionType;
  readonly middlewareCount: number;
  readonly mode: ExtendMode;
  readonly argValue: number;
  readonly tagValue: number;
}

interface CallableExtendObservation {
  readonly isCallable: boolean;
  readonly callOutcome: Outcome;
  readonly registeredOutcome: Outcome;
  readonly customMethods: Record<string, unknown>;
  readonly reExtendedCallable: boolean;
  readonly hasOwnConstructor: boolean;
  readonly originalUnchangedOutcome: Outcome;
}

const extendModeArb: fc.Arbitrary<ExtendMode> = fc.constantFrom(
  "identityFactory",
  "invokingFactory",
  "chainingFactory",
  "subclassDirect",
  "subclassMultiLevel",
  "subclassWithOverride",
  "subclassWithInstanceField",
  "subclassWithNonFnProto",
  "subclassWithSymbolMethod",
  "wrapperClass"
);

const callableExtendHistoryArb: fc.Arbitrary<CallableExtendHistory> = fc.record({
  kind: fc.constantFrom("query" as const, "mutation" as const, "action" as const),
  middlewareCount: fc.integer({ min: 0, max: 2 }),
  mode: extendModeArb,
  argValue: fc.integer({ min: -30, max: 30 }),
  tagValue: fc.integer({ min: 1, max: 50 }),
});

/** Pure reference model for callable .extend() preservation. */
function modelCallableExtend(
  plan: CallableExtendHistory
): CallableExtendObservation {
  const baseValue = plan.argValue + plan.middlewareCount * 10;
  const baseOutcome: Outcome = { kind: "ok", value: baseValue };

  switch (plan.mode) {
    case "identityFactory":
      return {
        isCallable: true,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: {},
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "invokingFactory":
      return {
        isCallable: true,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: { factorySawCallable: true },
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "chainingFactory":
      return {
        isCallable: true,
        callOutcome: { kind: "ok", value: baseValue + 100 },
        registeredOutcome: { kind: "ok", value: baseValue + 100 },
        customMethods: {},
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "subclassDirect":
      return {
        isCallable: true,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: { describe: `parent:${plan.kind}` },
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "subclassMultiLevel":
      return {
        isCallable: true,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: {
          describe: `parent:${plan.kind}`,
          grandTag: `grand:${plan.kind}`,
        },
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "subclassWithOverride":
      return {
        isCallable: true,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: { describe: `override:${plan.kind}` },
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "subclassWithInstanceField":
      return {
        isCallable: true,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: { readTag: plan.tagValue },
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "subclassWithNonFnProto":
      return {
        isCallable: true,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: { describe: `parent:${plan.kind}`, nonFnProtoIgnored: true },
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "subclassWithSymbolMethod":
      return {
        isCallable: true,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: {
          symbolCall: `symbol:${plan.kind}`,
          symbolWritable: true,
          symbolEnumerable: false,
          symbolConfigurable: true,
          assignCopy: "ok",
        },
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
    case "wrapperClass":
      return {
        isCallable: false,
        callOutcome: baseOutcome,
        registeredOutcome: baseOutcome,
        customMethods: { wrapperSawCallable: true },
        reExtendedCallable: true,
        hasOwnConstructor: false,
        originalUnchangedOutcome: baseOutcome,
      };
  }
}

class ParentCallable extends ConvexBuilderWithHandler<any, any, any, any, any, any> {
  constructor(builder: any) {
    super(builder.def);
  }
  describe(): string {
    return `parent:${this.def.functionType}`;
  }
}

class GrandChildCallable extends ParentCallable {
  grandTag(): string {
    return `grand:${this.def.functionType}`;
  }
}

class OverridingCallable extends ParentCallable {
  override describe(): string {
    return `override:${this.def.functionType}`;
  }
}

class NonFnProtoCallable extends ParentCallable {}
(NonFnProtoCallable.prototype as any).staticMeta = 42;

class CallableWrapper {
  readonly fn: any;
  constructor(builder: any) {
    this.fn = builder;
  }
  invoke(ctx: any, args: any) {
    return this.fn(ctx, args);
  }
}

oracleProperty({
  id: "pipeline-callable-extend",
  owns: [
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler.constructor",
    "src/ConvexBuilderWithHandler.ts#ConvexBuilderWithHandler.extend",
  ],
  law: {
    statement:
      "For every callable ConvexBuilderWithHandler, callable.extend(fn) passes a callable builder, and callable.extend(SubClass) preserves callability and all SubClass.prototype methods across single- and multi-level inheritance.",
    authority: `${AUTHORITY}: callable.extend(fn) passes a callable builder and callable.extend(SubClass) preserves callability and all SubClass.prototype methods.`,
    limits:
      "Covers ES class constructors (detected by Function.prototype.toString) and regular/arrow factory functions.",
  },
  histories: {
    arbitrary: callableExtendHistoryArb,
    runs: 40,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      "identity-factory",
      "invoking-factory",
      "chaining-factory",
      "subclass-direct",
      "subclass-multi-level",
      "subclass-override",
      "subclass-instance-field",
      "subclass-non-fn-proto",
      "subclass-symbol-method",
      "wrapper-class",
    ],
    constructed: [
      {
        name: "identity-factory",
        enters: ["identity-factory"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "identityFactory",
        }),
      },
      {
        name: "invoking-factory",
        enters: ["invoking-factory"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "invokingFactory",
        }),
      },
      {
        name: "chaining-factory",
        enters: ["chaining-factory"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "chainingFactory",
        }),
      },
      {
        name: "subclass-direct",
        enters: ["subclass-direct"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "subclassDirect",
        }),
      },
      {
        name: "subclass-multi-level",
        enters: ["subclass-multi-level"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "subclassMultiLevel",
        }),
      },
      {
        name: "subclass-override",
        enters: ["subclass-override"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "subclassWithOverride",
        }),
      },
      {
        name: "subclass-instance-field",
        enters: ["subclass-instance-field"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "subclassWithInstanceField",
        }),
      },
      {
        name: "subclass-non-fn-proto",
        enters: ["subclass-non-fn-proto"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "subclassWithNonFnProto",
        }),
      },
      {
        name: "subclass-symbol-method",
        enters: ["subclass-symbol-method"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "subclassWithSymbolMethod",
        }),
      },
      {
        name: "wrapper-class",
        enters: ["wrapper-class"],
        build: (base): CallableExtendHistory => ({
          ...base,
          mode: "wrapperClass",
        }),
      },
    ],
  },
  model: (plan) => modelCallableExtend(plan),
  driver: async (plan, observe) => {
    try {
      const convex = createBuilder();
      let builder: any =
        plan.kind === "query"
          ? convex.query()
          : plan.kind === "mutation"
            ? convex.mutation()
            : convex.action();

      builder = builder.input({ n: v.number() });
      for (let i = 0; i < plan.middlewareCount; i += 1) {
        builder = builder.use(async (ctx: any, next: any) =>
          next({ ...ctx, bonus: (ctx.bonus ?? 0) + 10 })
        );
      }

      const callable: any = builder.handler(
        async (ctx: { bonus?: number }, args: { n: number }) =>
          args.n + (ctx.bonus ?? 0)
      );

      const runTarget = async (target: any): Promise<Outcome> => {
        try {
          const value = await target({}, { n: plan.argValue });
          return { kind: "ok", value };
        } catch (err) {
          return { kind: "error", message: errorMessage(err) };
        }
      };

      const runRegistered = async (target: any): Promise<Outcome> => {
        try {
          const reg = target.public();
          const value = await reg._handler({}, { n: plan.argValue });
          return { kind: "ok", value };
        } catch (err) {
          return { kind: "error", message: errorMessage(err) };
        }
      };

      let obs: CallableExtendObservation;

      switch (plan.mode) {
        case "identityFactory": {
          const same = callable.extend((b: any) => b);
          const reSame = typeof same?.extend === "function" ? same.extend((b: any) => b) : null;
          obs = {
            isCallable: typeof same === "function",
            callOutcome: await runTarget(same),
            registeredOutcome: await runRegistered(same),
            customMethods: {},
            reExtendedCallable: typeof reSame === "function",
            hasOwnConstructor: Object.hasOwn(same, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "identity-factory");
          break;
        }
        case "invokingFactory": {
          const wrapped = callable.extend((b: any) => ({
            sawCallable: typeof b === "function",
            orig: b,
          }));
          const reSame = wrapped.orig.extend((b: any) => b);
          obs = {
            isCallable: typeof wrapped.orig === "function",
            callOutcome: await runTarget(wrapped.orig),
            registeredOutcome: await runRegistered(wrapped.orig),
            customMethods: { factorySawCallable: wrapped.sawCallable },
            reExtendedCallable: typeof reSame === "function",
            hasOwnConstructor: Object.hasOwn(wrapped.orig, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "invoking-factory");
          break;
        }
        case "chainingFactory": {
          const chained = callable.extend((b: any) =>
            b.use(async (ctx: any, next: any) =>
              next({ ...ctx, bonus: (ctx.bonus ?? 0) + 100 })
            )
          );
          const reSame = chained.extend((b: any) => b);
          obs = {
            isCallable: typeof chained === "function",
            callOutcome: await runTarget(chained),
            registeredOutcome: await runRegistered(chained),
            customMethods: {},
            reExtendedCallable: typeof reSame === "function",
            hasOwnConstructor: Object.hasOwn(chained, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "chaining-factory");
          break;
        }
        case "subclassDirect": {
          const ext: any = callable.extend(ParentCallable);
          const reSame = typeof ext?.extend === "function" ? ext.extend((b: any) => b) : null;
          obs = {
            isCallable: typeof ext === "function",
            callOutcome: await runTarget(ext),
            registeredOutcome: await runRegistered(ext),
            customMethods: {
              describe:
                typeof ext.describe === "function" ? ext.describe() : undefined,
            },
            reExtendedCallable:
              typeof reSame === "function" && typeof reSame.describe === "function",
            hasOwnConstructor: Object.hasOwn(ext, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "subclass-direct");
          break;
        }
        case "subclassMultiLevel": {
          const ext: any = callable.extend(GrandChildCallable);
          const reSame = typeof ext?.extend === "function" ? ext.extend((b: any) => b) : null;
          obs = {
            isCallable: typeof ext === "function",
            callOutcome: await runTarget(ext),
            registeredOutcome: await runRegistered(ext),
            customMethods: {
              describe:
                typeof ext.describe === "function" ? ext.describe() : undefined,
              grandTag:
                typeof ext.grandTag === "function" ? ext.grandTag() : undefined,
            },
            reExtendedCallable:
              typeof reSame === "function" && typeof reSame.grandTag === "function",
            hasOwnConstructor: Object.hasOwn(ext, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "subclass-multi-level");
          break;
        }
        case "subclassWithOverride": {
          const ext: any = callable.extend(OverridingCallable);
          const reSame = typeof ext?.extend === "function" ? ext.extend((b: any) => b) : null;
          obs = {
            isCallable: typeof ext === "function",
            callOutcome: await runTarget(ext),
            registeredOutcome: await runRegistered(ext),
            customMethods: {
              describe:
                typeof ext.describe === "function" ? ext.describe() : undefined,
            },
            reExtendedCallable: typeof reSame === "function",
            hasOwnConstructor: Object.hasOwn(ext, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "subclass-override");
          break;
        }
        case "subclassWithInstanceField": {
          const tag = plan.tagValue;
          class StatefulCallable extends ConvexBuilderWithHandler<
            any,
            any,
            any,
            any,
            any,
            any
          > {
            readonly tagField: number;
            constructor(builder: any) {
              super(builder.def);
              this.tagField = tag;
            }
            readTag(): number {
              return this.tagField;
            }
          }
          const ext: any = callable.extend(StatefulCallable);
          const reSame = typeof ext?.extend === "function" ? ext.extend((b: any) => b) : null;
          obs = {
            isCallable: typeof ext === "function",
            callOutcome: await runTarget(ext),
            registeredOutcome: await runRegistered(ext),
            customMethods: {
              readTag:
                typeof ext.readTag === "function" ? ext.readTag() : undefined,
            },
            reExtendedCallable: typeof reSame === "function",
            hasOwnConstructor: Object.hasOwn(ext, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "subclass-instance-field");
          break;
        }
        case "subclassWithNonFnProto": {
          let ext: any;
          let nonFnProtoIgnored = true;
          try {
            ext = callable.extend(NonFnProtoCallable);
          } catch {
            nonFnProtoIgnored = false;
          }
          const reSame =
            ext && typeof ext.extend === "function" ? ext.extend((b: any) => b) : null;
          obs = {
            isCallable: typeof ext === "function",
            callOutcome: ext ? await runTarget(ext) : { kind: "error", message: "ctor-threw" },
            registeredOutcome: ext
              ? await runRegistered(ext)
              : { kind: "error", message: "ctor-threw" },
            customMethods: {
              describe:
                ext && typeof ext.describe === "function" ? ext.describe() : undefined,
              nonFnProtoIgnored,
            },
            reExtendedCallable: typeof reSame === "function",
            hasOwnConstructor: ext ? Object.hasOwn(ext, "constructor") : false,
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "subclass-non-fn-proto");
          break;
        }
        case "subclassWithSymbolMethod": {
          // Symbol.hasInstance is non-writable on Function.prototype, so a
          // plain assignment onto the callable throws. Calling the method
          // extracted, not as ext[key](), needs the bind to the callable.
          const key = Symbol.hasInstance;
          class SymbolCallable extends ConvexBuilderWithHandler<
            any,
            any,
            any,
            any,
            any,
            any
          > {
            constructor(builder: any) {
              super(builder.def);
            }
            [key](): string {
              return `symbol:${this.def.functionType}`;
            }
          }
          const ext: any = callable.extend(SymbolCallable);
          const reSame =
            typeof ext?.extend === "function" ? ext.extend((b: any) => b) : null;
          let symbolCall: string | undefined;
          try {
            const method = ext?.[key];
            symbolCall = typeof method === "function" ? method() : undefined;
          } catch {
            symbolCall = undefined;
          }
          const symbolDesc =
            ext != null ? Object.getOwnPropertyDescriptor(ext, key) : undefined;
          // Plugins wrap a callable with Object.assign(wrapper, fn), which
          // [[Set]]s every enumerable own key. An enumerable Symbol.hasInstance
          // would hit Function.prototype's read-only one and throw. Named
          // chain methods must still come across.
          let assignCopy: string;
          try {
            const wrapper: any = Object.assign(() => undefined, ext);
            assignCopy = typeof wrapper.use === "function" ? "ok" : "lost-use";
          } catch {
            assignCopy = "threw";
          }
          obs = {
            isCallable: typeof ext === "function",
            callOutcome: await runTarget(ext),
            registeredOutcome: await runRegistered(ext),
            customMethods: {
              symbolCall,
              symbolWritable: symbolDesc?.writable === true,
              symbolEnumerable: symbolDesc?.enumerable === true,
              symbolConfigurable: symbolDesc?.configurable === true,
              assignCopy,
            },
            reExtendedCallable:
              typeof reSame === "function" && typeof reSame[key] === "function",
            hasOwnConstructor: Object.hasOwn(ext, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "subclass-symbol-method");
          break;
        }
        case "wrapperClass": {
          const wrapper = callable.extend(CallableWrapper);
          let callOutcome: Outcome;
          try {
            const value = await wrapper.invoke({}, { n: plan.argValue });
            callOutcome = { kind: "ok", value };
          } catch (err) {
            callOutcome = { kind: "error", message: errorMessage(err) };
          }
          const reSame =
            typeof wrapper.fn?.extend === "function"
              ? wrapper.fn.extend((b: any) => b)
              : null;
          obs = {
            isCallable: typeof wrapper === "function",
            callOutcome,
            registeredOutcome: await runRegistered(wrapper.fn),
            customMethods: { wrapperSawCallable: typeof wrapper.fn === "function" },
            reExtendedCallable: typeof reSame === "function",
            hasOwnConstructor: Object.hasOwn(wrapper.fn, "constructor"),
            originalUnchangedOutcome: await runTarget(callable),
          };
          observe("reach", "wrapper-class");
          break;
        }
      }

      observe("extend-result", obs);
    } catch (err) {
      observe("unexpected-error", errorMessage(err));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const unexpected = getObservation<string>(observations, "unexpected-error");
    if (unexpected !== undefined) {
      return violation("unexpected-error", `unexpected error during callable .extend(): ${unexpected}`, "callable-extend", { actual: unexpected, expected: null });
    }
    const actual = getObservation<CallableExtendObservation>(
      observations,
      "extend-result"
    );
    if (!actual) {
      return differs("extend-result", "callable-extend", actual, expected, "missing extend observation")!;
    }
    return (
      differs("extend-result.isCallable", "callable-extend", actual.isCallable, expected.isCallable, "callability after .extend() differs") ??
      differs("extend-result.callOutcome", "callable-extend", actual.callOutcome, expected.callOutcome, "calling extended builder differs") ??
      differs("extend-result.registeredOutcome", "callable-extend", actual.registeredOutcome, expected.registeredOutcome, "registered extended builder differs") ??
      differs("extend-result.customMethods", "callable-extend", actual.customMethods, expected.customMethods, "subclass methods after .extend() differ") ??
      differs("extend-result.reExtendedCallable", "callable-extend", actual.reExtendedCallable, expected.reExtendedCallable, "re-extended builder callability differs") ??
      differs("extend-result.hasOwnConstructor", "callable-extend", actual.hasOwnConstructor, expected.hasOwnConstructor, "constructor property copied onto callable") ??
      differs("extend-result.originalUnchangedOutcome", "callable-extend", actual.originalUnchangedOutcome, expected.originalUnchangedOutcome, "original callable changed after .extend()") ??
      pass
    );
  },
  calibrations: [
    {
      name: "identity-factory-loses-callability",
      law: "callable-extend",
      difference: "callability after .extend() differs",
      history: { constructed: "identity-factory" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "extend-result") return obs;
          const val = obs.value as CallableExtendObservation;
          return { ...obs, value: { ...val, isCallable: false } };
        }),
    },
    {
      name: "subclass-method-stripped",
      law: "callable-extend",
      difference: "subclass methods after .extend() differ",
      history: { constructed: "subclass-direct" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "extend-result") return obs;
          const val = obs.value as CallableExtendObservation;
          return {
            ...obs,
            value: { ...val, customMethods: { describe: undefined } },
          };
        }),
    },
  ],
});
