import {
  type GenericDataModel,
  type RegisteredQuery,
  type RegisteredMutation,
  type RegisteredAction,
  queryGeneric,
  internalQueryGeneric,
  mutationGeneric,
  internalMutationGeneric,
  actionGeneric,
  internalActionGeneric,
} from "convex/server";
import type { ConvexMiddleware, AnyConvexMiddleware } from "./middleware.js";
import { extend as extendBuilder } from "./extend.js";
import type {
  FunctionType,
  Context,
  EmptyObject,
  ConvexArgsValidator,
  ConvexReturnsValidator,
  Visibility,
  ConvexBuilderDef,
  InferredArgs,
  CallableBuilder,
  QueryCtx,
  MutationCtx,
  ActionCtx,
  ExpectedReturnType,
} from "./types.js";

/**
 * Determines the return type for the registered Convex function.
 *
 * When a returns validator is specified, uses the validator-derived type
 * directly — this avoids circular type references when an action in the
 * same file calls other functions via `api.*` without those functions
 * having explicit `.returns()`. Without this, TypeScript would need to
 * infer the handler's return type, which triggers circular resolution
 * through the generated `api` type.
 */
type RegisteredReturnType<
  TReturnsValidator extends ConvexReturnsValidator | undefined,
  THandlerReturn,
> = [TReturnsValidator] extends [ConvexReturnsValidator]
  ? Promise<ExpectedReturnType<TReturnsValidator>>
  : Promise<THandlerReturn>;

export class ConvexBuilderWithHandler<
  TDataModel extends GenericDataModel = GenericDataModel,
  TFunctionType extends FunctionType = FunctionType,
  TCurrentContext extends Context = EmptyObject,
  TArgsValidator extends ConvexArgsValidator | undefined = undefined,
  TReturnsValidator extends ConvexReturnsValidator | undefined = undefined,
  THandlerReturn = any,
> {
  protected def: ConvexBuilderDef<
    TFunctionType,
    TArgsValidator,
    TReturnsValidator
  >;

  constructor(
    def: ConvexBuilderDef<TFunctionType, TArgsValidator, TReturnsValidator>
  ) {
    this.def = def;

    // Create a callable function that delegates to _call
    const callable = ((
      context: TCurrentContext,
      args: InferredArgs<TArgsValidator>
    ) => {
      return (callable as this)._call(context, args);
    }) as any;

    // Copy instance properties (like def) before binding methods to callable
    callable.def = this.def;

    // Walk the prototype chain from the concrete subclass up to
    // ConvexBuilderWithHandler.prototype, binding each method to `callable`
    // so `.extend()` and subclass methods see the callable wrapper rather than
    // the discarded raw `this`.
    let proto: object = Object.getPrototypeOf(this);
    while (proto !== Object.prototype) {
      // Names miss symbol keys, which plugins use to avoid colliding with
      // chain methods. Copy functions from both. A nearer function wins.
      // A nearer getter or non-function does not block a parent function.
      const keys: (string | symbol)[] = [
        ...Object.getOwnPropertyNames(proto),
        ...Object.getOwnPropertySymbols(proto),
      ];
      for (const prop of keys) {
        if (prop === "constructor" || Object.hasOwn(callable, prop)) continue;
        const value = Object.getOwnPropertyDescriptor(proto, prop)!.value;
        if (typeof value === "function") {
          // Assignment goes through [[Set]] and throws for a symbol the
          // function already inherits as non-writable, such as
          // Symbol.hasInstance. An own property shadows it. Names stay
          // enumerable as assignment made them. Symbols do not, or a plugin's
          // Object.assign(wrapper, fn) would hit the same read-only one.
          Object.defineProperty(callable, prop, {
            value: value.bind(callable),
            writable: true,
            enumerable: typeof prop === "string",
            configurable: true,
          });
        }
      }
      proto = Object.getPrototypeOf(proto);
    }

    return callable;
  }

  extend<TResult>(fn: (builder: this) => TResult): TResult;
  extend<TResult>(cls: new (builder: this) => TResult): TResult;
  extend<TResult>(
    fnOrCls: ((builder: this) => TResult) | (new (builder: this) => TResult)
  ): TResult {
    return extendBuilder(this, fnOrCls);
  }

  /**
   * Subclasses override this so `.use()` returns their own type. The
   * constructor turns the instance into a callable, so a plugin's
   * constructor must accept a raw def here and a builder from `.extend()`.
   */
  protected _clone(
    def: ConvexBuilderDef<TFunctionType, TArgsValidator, TReturnsValidator>
  ): any {
    return new ConvexBuilderWithHandler(def);
  }

  // Internal method to handle the call
  private async _call(
    context: TCurrentContext,
    args: InferredArgs<TArgsValidator>
  ): Promise<THandlerReturn> {
    const { handler, middlewares } = this.def;

    if (!handler) {
      throw new Error("Handler not set.");
    }

    return this._executeWithMiddleware(
      middlewares,
      context as Context,
      handler,
      args
    );
  }

  /**
   * Execute middleware as an onion: each middleware's `next()` runs the rest
   * of the chain (remaining middleware + handler). This allows middleware to
   * run code before and after downstream execution, catch errors, measure
   * timing, etc.
   *
   * When transform hooks are present (set by plugins):
   * - `argsTransform`, then the validator's own `validatorArgsTransform` (e.g.
   *   WithZod's parse), run before the middleware chain.
   * - `validatorReturnsTransform`, then `returnsTransform`, run after it.
   */
  private async _executeWithMiddleware(
    middlewares: readonly AnyConvexMiddleware[],
    initialContext: Context,
    handler: (context: Context, args: any) => Promise<any>,
    args: any
  ): Promise<THandlerReturn> {
    // Plugin hooks, then the validator's own parse (WithZod's), on the way in;
    // the reverse on the way out.
    const {
      argsTransform,
      returnsTransform,
      validatorArgsTransform,
      validatorReturnsTransform,
    } = this.def;
    if (argsTransform) {
      args = await argsTransform(args);
    }
    if (validatorArgsTransform) {
      args = await validatorArgsTransform(args);
    }

    let handlerRan = false;
    let handlerResult: any;

    // Build a recursive chain where calling `next(ctx)` runs the next
    // middleware, and the innermost `next` runs the handler.
    const runAt = async <U extends Context>(
      index: number,
      ctx: U
    ): Promise<{ context: U }> => {
      if (index >= middlewares.length) {
        // End of middleware chain — execute the handler
        handlerResult = await handler(ctx as any, args);
        handlerRan = true;
        return { context: ctx };
      }
      // Call the current middleware, passing a `next` that resets handler
      // state before invoking the downstream chain so retries never leak a
      // stale result from an earlier attempt.
      const result = await middlewares[index](ctx, async (nextCtx) => {
        handlerRan = false;
        handlerResult = undefined;
        return runAt(index + 1, nextCtx);
      });
      return result as { context: U };
    };

    await runAt(0, initialContext);

    if (handlerRan) {
      if (validatorReturnsTransform) {
        handlerResult = await validatorReturnsTransform(handlerResult);
      }
      if (returnsTransform) {
        handlerResult = await returnsTransform(handlerResult);
      }
    }

    return handlerResult;
  }

  use<UOutContext extends Context>(
    middleware: ConvexMiddleware<TCurrentContext, UOutContext>
  ): ConvexBuilderWithHandler<
    TDataModel,
    TFunctionType,
    TCurrentContext & UOutContext,
    TArgsValidator,
    TReturnsValidator,
    THandlerReturn
  > &
    CallableBuilder<
      TCurrentContext & UOutContext,
      TArgsValidator,
      THandlerReturn
    > {
    return this._clone({
      ...this.def,
      middlewares: [...this.def.middlewares, middleware as AnyConvexMiddleware],
    }) as ConvexBuilderWithHandler<
      TDataModel,
      TFunctionType,
      TCurrentContext & UOutContext,
      TArgsValidator,
      TReturnsValidator,
      THandlerReturn
    > &
      CallableBuilder<
        TCurrentContext & UOutContext,
        TArgsValidator,
        THandlerReturn
      >;
  }

  public(): TFunctionType extends "query"
    ? RegisteredQuery<
        "public",
        InferredArgs<TArgsValidator>,
        RegisteredReturnType<TReturnsValidator, THandlerReturn>
      >
    : TFunctionType extends "mutation"
      ? RegisteredMutation<
          "public",
          InferredArgs<TArgsValidator>,
          RegisteredReturnType<TReturnsValidator, THandlerReturn>
        >
      : TFunctionType extends "action"
        ? RegisteredAction<
            "public",
            InferredArgs<TArgsValidator>,
            RegisteredReturnType<TReturnsValidator, THandlerReturn>
          >
        : never {
    return this._register("public") as any;
  }

  internal(): TFunctionType extends "query"
    ? RegisteredQuery<
        "internal",
        InferredArgs<TArgsValidator>,
        RegisteredReturnType<TReturnsValidator, THandlerReturn>
      >
    : TFunctionType extends "mutation"
      ? RegisteredMutation<
          "internal",
          InferredArgs<TArgsValidator>,
          RegisteredReturnType<TReturnsValidator, THandlerReturn>
        >
      : TFunctionType extends "action"
        ? RegisteredAction<
            "internal",
            InferredArgs<TArgsValidator>,
            RegisteredReturnType<TReturnsValidator, THandlerReturn>
          >
        : never {
    return this._register("internal") as any;
  }

  private _register(visibility: Visibility): any {
    const {
      functionType,
      argsValidator,
      returnsValidator,
      handler,
      middlewares,
    } = this.def;

    if (!functionType) {
      throw new Error(
        "Function type not set. Call .query(), .mutation(), or .action() first."
      );
    }

    if (!handler) {
      throw new Error(
        "Handler not set. Call .handler() before .public() or .internal()."
      );
    }

    // Compose the handler with all middlewares using onion composition.
    // Each middleware's `next()` executes the rest of the chain (subsequent
    // middleware + handler), enabling try/catch and timing. `next()` resolves
    // to the context, not the handler's result, so middleware can't change it.
    const composedHandler = async (
      baseCtx:
        | QueryCtx<TDataModel>
        | MutationCtx<TDataModel>
        | ActionCtx<TDataModel>,
      baseArgs: any
    ) => {
      return this._executeWithMiddleware(
        middlewares,
        baseCtx as Context,
        handler,
        baseArgs
      );
    };

    const config = {
      args: argsValidator || {},
      ...(returnsValidator ? { returns: returnsValidator } : {}),
      handler: composedHandler,
    } as any;

    const isPublic = visibility === "public";
    const registrationFn = {
      query: isPublic ? queryGeneric : internalQueryGeneric,
      mutation: isPublic ? mutationGeneric : internalMutationGeneric,
      action: isPublic ? actionGeneric : internalActionGeneric,
    }[functionType];

    return registrationFn(config);
  }
}