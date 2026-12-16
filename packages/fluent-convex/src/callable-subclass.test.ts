import { describe, expect, it } from "vitest";
import { v } from "convex/values";
import {
  defineSchema,
  defineTable,
  type DataModelFromSchemaDefinition,
} from "convex/server";
import { createBuilder } from "./builder.js";
import { ConvexBuilderWithHandler } from "./ConvexBuilderWithHandler.js";

const schema = defineSchema({
  test: defineTable({ value: v.string() }),
});
const convex = createBuilder<DataModelFromSchemaDefinition<typeof schema>>();
void schema.tables.test;

/**
 * AGENTS.md: every builder method that returns a new builder calls `_clone()`,
 * so a plugin subclass survives `.use()`. `ConvexBuilderWithHandler.use()`
 * constructed the base class directly, so a subclass that follows the same
 * constructor / `_clone()` pattern as WithZod lost its methods after
 * `.handler().use()`.
 */
describe("handler subclass survives .use()", () => {
  it("keeps a _clone() subclass through post-handler .use()", async () => {
    class Extra extends ConvexBuilderWithHandler<any, any, any, any, any, any> {
      constructor(builderOrDef: any) {
        super(builderOrDef.def ?? builderOrDef);
      }
      protected _clone(def: any): any {
        return new Extra(def);
      }
      tag(): string {
        return "extra";
      }
    }

    const fn = convex.query().handler(async () => 1);
    const ext = fn.extend(Extra) as Extra;
    expect(ext.tag()).toBe("extra");

    // use() is typed as the base callable. The subclass survives at runtime
    // because _clone() returns Extra; the cast only names that for the test.
    const after = ext.use(async (ctx, next) => next(ctx)) as unknown as Extra &
      ((ctx: unknown, args: unknown) => Promise<number>);
    expect(typeof after.tag).toBe("function");
    expect(after.tag()).toBe("extra");
    expect(await after({}, {})).toBe(1);
  });
});
