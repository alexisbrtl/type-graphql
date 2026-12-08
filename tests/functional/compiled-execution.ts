import "reflect-metadata";
import { Max, MaxLength, ValidateNested } from "class-validator";
import {
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  Source,
  execute as gqlExecute,
  graphql as gqlGraphql,
  parse,
} from "graphql";
import {
  Arg,
  Args,
  ArgsType,
  type AuthCheckerInterface,
  Authorized,
  Ctx,
  Field,
  FieldResolver,
  Float,
  ID,
  Info,
  InputType,
  Int,
  InterfaceType,
  type MiddlewareFn,
  type MiddlewareInterface,
  Mutation,
  type NextFn,
  ObjectType,
  Query,
  Resolver,
  type ResolverData,
  Root,
  UseMiddleware,
  buildSchema,
  compileQuery,
  createParameterDecorator,
  createUnionType,
  execute,
  executeSync,
  getMetadataStorage,
  graphql,
  graphqlSync,
  isCompiledQuery,
  registerEnumType,
} from "type-graphql";
import { CustomScalar } from "../helpers/customScalar";

function normalizeResult(res: any) {
  return {
    data: res.data === undefined ? undefined : JSON.parse(JSON.stringify(res.data)),
    errors: res.errors?.map((e: any) => ({
      message: e.message,
      path: e.path,
      locations: e.locations,
      extensions: e.extensions,
    })),
  };
}

async function compareWithReference(
  schema: GraphQLSchema,
  source: string,
  options?: {
    variableValues?: Record<string, unknown>;
    contextValue?: Record<string, unknown>;
    rootValue?: unknown;
    operationName?: string;
  },
) {
  const document = parse(source);
  const expectedExec = await gqlExecute({
    schema,
    document,
    rootValue: options?.rootValue,
    contextValue: options?.contextValue,
    variableValues: options?.variableValues,
    operationName: options?.operationName,
  });
  const actualExec = await execute({
    schema,
    document,
    rootValue: options?.rootValue,
    contextValue: options?.contextValue,
    variableValues: options?.variableValues,
    operationName: options?.operationName,
  });

  const expectedGql = await gqlGraphql({
    schema,
    source,
    rootValue: options?.rootValue,
    contextValue: options?.contextValue,
    variableValues: options?.variableValues,
    operationName: options?.operationName,
  });
  const actualGql = await graphql({
    schema,
    source,
    rootValue: options?.rootValue,
    contextValue: options?.contextValue,
    variableValues: options?.variableValues,
    operationName: options?.operationName,
  });

  return {
    actualExec: normalizeResult(actualExec),
    expectedExec: normalizeResult(expectedExec),
    actualGql: normalizeResult(actualGql),
    expectedGql: normalizeResult(expectedGql),
  };
}

describe("Compiled query execution engine", () => {
  let schema: GraphQLSchema;
  let mutationLog: string[] = [];

  enum Status {
    ACTIVE = "ACTIVE_VAL",
    INACTIVE = "INACTIVE_VAL",
  }

  beforeAll(async () => {
    getMetadataStorage().clear();

    registerEnumType(Status, { name: "Status" });

    @InputType()
    class NestedInput {
      @Field()
      @MaxLength(10)
      label!: string;

      @Field(() => Int)
      @Max(100)
      score!: number;

      @Field({ nullable: true })
      optional?: string;
    }

    @InputType()
    class CircularInput {
      @Field()
      name!: string;

      @Field(() => CircularInput, { nullable: true })
      child?: CircularInput;
    }

    @InputType()
    class ComplexInput {
      @Field(() => NestedInput)
      @ValidateNested()
      primary!: NestedInput;

      @Field(() => [NestedInput])
      @ValidateNested({ each: true })
      items!: NestedInput[];
    }

    @ArgsType()
    class BaseArgs {
      @Field(() => Int)
      limit!: number;
    }

    @ArgsType()
    class SearchArgs extends BaseArgs {
      @Field()
      term!: string;

      @Field(() => NestedInput, { nullable: true })
      @ValidateNested()
      filter?: NestedInput;
    }

    @InterfaceType()
    abstract class SearchNode {
      @Field(() => ID)
      id!: string;

      @Field()
      kind!: string;
    }

    @ObjectType({ implements: SearchNode })
    class BookNode extends SearchNode {
      @Field()
      title!: string;

      @Field(() => Int)
      pages!: number;
    }

    @ObjectType({ implements: SearchNode })
    class MovieNode extends SearchNode {
      @Field()
      director!: string;

      @Field(() => Float)
      rating!: number;
    }

    const MediaUnion = createUnionType({
      name: "MediaUnion",
      types: () => [BookNode, MovieNode] as const,
    });

    const CustomParam = () => createParameterDecorator(({ context }) => (context as any)?.tag);

    const prependMiddleware: MiddlewareFn = async (_, next) => {
      const result = await next();
      return `mw:${result}`;
    };

    const syncPassMiddleware: MiddlewareFn = (_, next) => next();

    class DoubleNextMiddleware implements MiddlewareInterface {
      async use(_: ResolverData, next: NextFn) {
        await next();
        return next();
      }
    }

    @ObjectType()
    class DetailItem {
      @Field(() => Int)
      id!: number;

      @Field()
      name!: string;

      @Field(() => String, { nullable: true })
      nullableText?: string | null;

      @Field()
      @Authorized("ADMIN")
      adminOnly!: string;

      @Field()
      get computedGetter(): string {
        return `getter:${this.name}`;
      }

      @Field(() => String)
      methodWithArg(@Arg("prefix") prefix: string): string {
        return `${prefix}-${this.name}`;
      }

      @Field()
      nonNullField!: string;

      @Field({ nullable: true })
      nullableFailField?: string;

      @Field()
      nonNullFailField!: string;

      @Field()
      asyncField!: string;

      @Field({ nullable: true })
      asyncNullableFailField?: string;

      @Field()
      asyncNonNullFailField!: string;
    }

    @ObjectType({ simpleResolvers: true })
    class SimpleItem {
      @Field()
      value!: string;

      @Field()
      dynamicMethod!: string;
    }

    class RoleAuthChecker implements AuthCheckerInterface {
      check({ context }: ResolverData<{ role?: string }>, roles: string[]) {
        if (roles.length === 0) {
          return Boolean(context?.role);
        }
        return Boolean(context?.role && roles.includes(context.role));
      }
    }

    @Resolver(() => DetailItem)
    class FullResolver {
      @Query(() => String)
      hello(@Arg("name", { defaultValue: "world" }) name: string): string {
        return `Hello, ${name}!`;
      }

      @Query(() => Int)
      badInt(): any {
        return 2147483648; // > 32-bit int max
      }

      @Query(() => Float)
      floatVal(@Arg("v", () => Float) v: number): number {
        return v;
      }

      @Query(() => Boolean)
      boolVal(@Arg("v") v: boolean): boolean {
        return v;
      }

      @Query(() => ID)
      idFromInt(): any {
        return 12345;
      }

      @Query(() => Status)
      status(@Arg("s", () => Status) s: Status): Status {
        return s;
      }

      @Query(() => Status)
      badEnum(): any {
        return "NOT_A_VALID_ENUM";
      }

      @Query(() => CustomScalar)
      customScalar(@Arg("v", () => CustomScalar) v: string): string {
        return v;
      }

      @Query(() => Date)
      dateVal(): Date {
        return new Date("2025-01-15T12:00:00.000Z");
      }

      @Query(() => String)
      inputSummary(@Arg("input", { validate: true }) input: ComplexInput): string {
        return JSON.stringify({
          keys: Object.keys(input.primary),
          hasOptional: "optional" in input.primary,
          primary: input.primary.label,
          count: input.items.length,
        });
      }

      @Query(() => String)
      circularInput(@Arg("input") input: CircularInput): string {
        return `${input.name}->${input.child?.name ?? "end"}`;
      }

      @Query(() => String)
      searchSummary(@Args({ validate: true }) args: SearchArgs): string {
        return `${args.term}:${args.limit}:${args.filter?.label ?? "none"}`;
      }

      @Query(() => [DetailItem])
      items(): DetailItem[] {
        return [
          {
            id: 1,
            name: "alpha",
            nullableText: "present",
            adminOnly: "s1",
            nonNullField: "ok1",
          } as DetailItem,
          {
            id: 2,
            name: "beta",
            nullableText: null,
            adminOnly: "s2",
            nonNullField: "ok2",
          } as DetailItem,
          {
            id: 3,
            name: "gamma",
            nullableText: undefined,
            adminOnly: "s3",
            nonNullField: "ok3",
          } as DetailItem,
        ];
      }

      @Query(() => [DetailItem], { nullable: "itemsAndList" })
      nullableItems(): Array<DetailItem | null> {
        return [
          { id: 1, name: "ok", adminOnly: "a", nonNullField: "ok" } as DetailItem,
          { id: 2, name: "boom", adminOnly: "b", nonNullField: null as any } as DetailItem,
          null,
        ];
      }

      @Query(() => [[Int]])
      matrix(): number[][] {
        return [
          [1, 2],
          [3, 4],
        ];
      }

      @Query(() => [Int])
      setIterable(): any {
        return new Set([10, 20, 30]);
      }

      @Query(() => [Int], { nullable: true })
      invalidList(): any {
        return "strings-are-not-graphql-lists";
      }

      @Query(() => [String])
      promiseItems(): Array<Promise<string>> {
        return [Promise.resolve("p1"), Promise.resolve("p2")];
      }

      @Query(() => [SearchNode])
      nodes(): SearchNode[] {
        const b = new BookNode();
        b.id = "b1";
        b.kind = "book";
        b.title = "Dune";
        b.pages = 412;

        const m = new MovieNode();
        m.id = "m1";
        m.kind = "movie";
        m.director = "Villeneuve";
        m.rating = 8.5;

        return [b, m];
      }

      @Query(() => [MediaUnion])
      unions(): Array<typeof MediaUnion> {
        return this.nodes() as any;
      }

      @Query(() => SimpleItem)
      simpleItem(): any {
        return {
          value: "plain",
          dynamicMethod: () => "called-from-default-resolver",
        };
      }

      @Query(() => String)
      @UseMiddleware(syncPassMiddleware, prependMiddleware)
      withMiddleware(): string {
        return "core";
      }

      @Query(() => String)
      @UseMiddleware(DoubleNextMiddleware)
      doubleNext(): string {
        return "never";
      }

      @Query(() => String)
      withParams(
        @Ctx("user") user: string,
        @Info() info: any,
        @CustomParam() tag: string,
        @Root("seed") seed: string,
      ): string {
        return `${user}|${info.fieldName}|${tag}|${seed}`;
      }

      @Query(() => String, { nullable: true })
      returnsErrorObject(): any {
        return new Error("returned error instance");
      }

      @Query(() => String)
      async asyncHello(): Promise<string> {
        await new Promise(resolve => {
          setTimeout(resolve, 5);
        });
        return "async-world";
      }

      @FieldResolver(() => String)
      resolvedWithRoot(@Root() item: DetailItem): string {
        return `${item instanceof DetailItem}:${item.name}`;
      }

      @FieldResolver(() => String, { nullable: true })
      nullableFailField(@Root() item: DetailItem): string {
        if (item.id === 2) {
          throw new Error("sync-nullable-fail");
        }
        return `ok-${item.id}`;
      }

      @FieldResolver(() => String)
      nonNullFailField(@Root() item: DetailItem): string {
        if (item.id === 2) {
          throw new Error("sync-non-null-fail");
        }
        return `ok-${item.id}`;
      }

      @FieldResolver(() => String)
      async asyncField(@Root() item: DetailItem): Promise<string> {
        await new Promise(resolve => {
          setTimeout(resolve, item.id === 1 ? 15 : 2);
        });
        return `async-${item.id}`;
      }

      @FieldResolver(() => String, { nullable: true })
      async asyncNullableFailField(@Root() item: DetailItem): Promise<string> {
        await new Promise(resolve => {
          setTimeout(resolve, item.id === 1 ? 15 : 2);
        });
        if (item.id === 1 || item.id === 3) {
          throw new Error(`async-fail-${item.id}`);
        }
        return `async-ok-${item.id}`;
      }

      @FieldResolver(() => String)
      async asyncNonNullFailField(@Root() item: DetailItem): Promise<string> {
        await new Promise(resolve => {
          setTimeout(resolve, 5);
        });
        if (item.id === 2) {
          throw new Error("async-non-null-fail");
        }
        return `ok-${item.id}`;
      }

      @Mutation(() => String)
      async stepOne(): Promise<string> {
        mutationLog.push("step1:start");
        await new Promise(resolve => {
          setTimeout(resolve, 20);
        });
        mutationLog.push("step1:end");
        return "one";
      }

      @Mutation(() => String)
      async stepTwo(): Promise<string> {
        mutationLog.push("step2:start");
        await new Promise(resolve => {
          setTimeout(resolve, 5);
        });
        mutationLog.push("step2:end");
        return "two";
      }

      @Mutation(() => String)
      failNonNullMutation(): string {
        mutationLog.push("failNonNull");
        throw new Error("mutation-boom");
      }

      @Mutation(() => String, { nullable: true })
      failNullableMutation(): string {
        mutationLog.push("failNullable");
        throw new Error("nullable-mutation-boom");
      }
    }

    schema = await buildSchema({
      resolvers: [FullResolver],
      authChecker: RoleAuthChecker,
    });
  });

  beforeEach(() => {
    mutationLog = [];
  });

  it("executes basic queries, aliases, scalars, enums, and __typename identically to graphql-js", async () => {
    const res = await compareWithReference(
      schema,
      `
      query {
        __typename
        defaultHello: hello
        customHello: hello(name: "TypeGraphQL")
        floatVal(v: 3.14)
        boolVal(v: true)
        idFromInt
        status(s: ACTIVE)
        customScalar(v: "raw")
        dateVal
      }
      `,
    );
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualGql).toEqual(res.expectedGql);
  });

  it("handles scalar and enum serialization errors identically to graphql-js", async () => {
    const intRes = await compareWithReference(schema, "{ badInt }");
    expect(intRes.actualExec).toEqual(intRes.expectedExec);
    expect(intRes.actualGql).toEqual(intRes.expectedGql);

    const enumRes = await compareWithReference(schema, "{ badEnum }");
    expect(enumRes.actualExec).toEqual(enumRes.expectedExec);
    expect(enumRes.actualGql).toEqual(enumRes.expectedGql);
  });

  it("handles InputType, circular InputType, ArgsType, validation, and enumerable properties", async () => {
    const okRes = await compareWithReference(
      schema,
      `
      query($inp: ComplexInput!) {
        inputSummary(input: $inp)
        circularInput(input: { name: "a", child: { name: "b" } })
        searchSummary(term: "abc", limit: 10, filter: { label: "ok", score: 50 })
      }
      `,
      {
        variableValues: {
          inp: {
            primary: { label: "main", score: 42 },
            items: [{ label: "x", score: 1 }],
          },
        },
      },
    );
    expect(okRes.actualExec).toEqual(okRes.expectedExec);
    expect(okRes.actualGql).toEqual(okRes.expectedGql);

    const failRes = await compareWithReference(
      schema,
      `
      query {
        inputSummary(input: {
          primary: { label: "way-too-long-label-string", score: 42 },
          items: []
        })
      }
      `,
    );
    expect(failRes.actualExec).toEqual(failRes.expectedExec);
    expect(failRes.actualGql).toEqual(failRes.expectedGql);
  });

  it("handles nested lists, Sets, non-iterable errors, and arrays of Promises", async () => {
    const res = await compareWithReference(
      schema,
      "{ matrix setIterable invalidList promiseItems }",
    );
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualGql).toEqual(res.expectedGql);
  });

  it("handles getters, methods with args, FieldResolvers with @Root, and simpleResolvers functions", async () => {
    const res = await compareWithReference(
      schema,
      `
      query($pfx: String!) {
        items {
          id
          name
          nullableText
          computedGetter
          methodWithArg(prefix: $pfx)
          resolvedWithRoot
        }
        simpleItem {
          value
          dynamicMethod
        }
      }
      `,
      { variableValues: { pfx: "PRE" } },
    );
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualGql).toEqual(res.expectedGql);
  });

  it("handles fragments, inline fragments, interfaces, unions, and field merging", async () => {
    const res = await compareWithReference(
      schema,
      `
      fragment BookPart on BookNode {
        title
      }
      query {
        nodes {
          __typename
          id
          kind
          ...BookPart
          ... on BookNode { pages }
          ... on MovieNode { director rating }
        }
        unions {
          __typename
          ... on BookNode { id title }
          ... on MovieNode { id director }
        }
      }
      `,
    );
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualGql).toEqual(res.expectedGql);
  });

  it("handles @skip and @include directives (both static literals and dynamic variables)", async () => {
    const query = `
      query($showName: Boolean!, $hideId: Boolean!) {
        items {
          id @skip(if: $hideId)
          name @include(if: $showName)
          alwaysSkipped: name @skip(if: true)
          alwaysIncluded: name @include(if: true)
          ... @include(if: $showName) {
            computedGetter
          }
        }
      }
    `;

    const res1 = await compareWithReference(schema, query, {
      variableValues: { showName: true, hideId: false },
    });
    expect(res1.actualExec).toEqual(res1.expectedExec);
    expect(res1.actualGql).toEqual(res1.expectedGql);

    const res2 = await compareWithReference(schema, query, {
      variableValues: { showName: false, hideId: true },
    });
    expect(res2.actualExec).toEqual(res2.expectedExec);
    expect(res2.actualGql).toEqual(res2.expectedGql);
  });

  it("handles middlewares, authorization, and resolver parameters identically", async () => {
    const res1 = await compareWithReference(
      schema,
      `
      query {
        withMiddleware
        withParams
        items { id adminOnly }
      }
      `,
      {
        contextValue: { role: "ADMIN", user: "alice", tag: "t1" },
        rootValue: { seed: "s0" },
      },
    );
    expect(res1.actualExec).toEqual(res1.expectedExec);
    expect(res1.actualGql).toEqual(res1.expectedGql);

    const res2 = await compareWithReference(schema, `query { items { id adminOnly } }`, {
      contextValue: { role: "GUEST" },
    });
    expect(res2.actualExec).toEqual(res2.expectedExec);
    expect(res2.actualGql).toEqual(res2.expectedGql);

    const res3 = await compareWithReference(schema, `query { doubleNext }`);
    expect(res3.actualExec).toEqual(res3.expectedExec);
    expect(res3.actualGql).toEqual(res3.expectedGql);
  });

  it("handles sync and async errors with exact paths and non-null bubbling", async () => {
    const queries = [
      "{ items { id nullableFailField } }",
      "{ items { id nonNullFailField } }",
      "{ nullableItems { id nonNullField } }",
      "{ items { id asyncField asyncNullableFailField } }",
      "{ items { id asyncNonNullFailField } }",
      "{ returnsErrorObject }",
    ];

    for (const q of queries) {
      // eslint-disable-next-line no-await-in-loop
      const res = await compareWithReference(schema, q);
      expect(res.actualExec).toEqual(res.expectedExec);
      expect(res.actualGql).toEqual(res.expectedGql);
    }
  });

  it("executes root mutation fields strictly serially and respects non-null aborts", async () => {
    const res = await execute({
      schema,
      document: parse("mutation { stepOne stepTwo }"),
    });
    expect(res).toEqual({ data: { stepOne: "one", stepTwo: "two" } });
    expect(mutationLog).toEqual(["step1:start", "step1:end", "step2:start", "step2:end"]);

    mutationLog = [];
    const nonNullFail = await execute({
      schema,
      document: parse("mutation { failNonNullMutation stepTwo }"),
    });
    expect(nonNullFail.data).toBeNull();
    expect(nonNullFail.errors).toHaveLength(1);
    expect(mutationLog).toEqual(["failNonNull"]);

    mutationLog = [];
    const nullableFail = await execute({
      schema,
      document: parse("mutation { failNullableMutation stepTwo }"),
    });
    expect(nullableFail.data).toEqual({ failNullableMutation: null, stepTwo: "two" });
    expect(nullableFail.errors).toHaveLength(1);
    expect(mutationLog).toEqual(["failNullable", "step2:start", "step2:end"]);
  });

  it("handles introspection queries (__schema, __type) identically to graphql-js", async () => {
    const res = await compareWithReference(
      schema,
      `
      query {
        __schema {
          queryType { name }
        }
        __type(name: "DetailItem") {
          name
          fields { name }
        }
      }
      `,
    );
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualGql).toEqual(res.expectedGql);
  });

  it("handles multiple operations, operationName errors, syntax errors, and validation errors", async () => {
    const multiDoc = `
      query First { hello(name: "first") }
      query Second { hello(name: "second") }
    `;
    const r1 = await compareWithReference(schema, multiDoc, { operationName: "Second" });
    expect(r1.actualExec).toEqual(r1.expectedExec);
    const r2 = await compareWithReference(schema, multiDoc);
    expect(r2.actualExec).toEqual(r2.expectedExec);
    const r3 = await compareWithReference(schema, multiDoc, { operationName: "Unknown" });
    expect(r3.actualExec).toEqual(r3.expectedExec);

    const syntaxErr = await graphql({ schema, source: "query { hello(" });
    expect(syntaxErr.errors).toHaveLength(1);

    const valErr = await graphql({ schema, source: "query { nonExistentField }" });
    expect(valErr.errors).toHaveLength(1);

    const fromSource = await graphql({ schema, source: new Source("{ hello }") });
    expect(fromSource).toEqual({ data: { hello: "Hello, world!" } });
  });

  it("supports executeSync, graphqlSync, and compileQuery directly", () => {
    const doc = parse('{ hello(name: "sync") }');
    const compiled = compileQuery(schema, doc);
    expect(isCompiledQuery(compiled)).toBe(true);
    const syncResult = isCompiledQuery(compiled) ? compiled.executeSync() : null;
    expect(syncResult).toEqual({ data: { hello: "Hello, sync!" } });

    expect(executeSync({ schema, document: doc })).toEqual({
      data: { hello: "Hello, sync!" },
    });
    expect(graphqlSync({ schema, source: '{ hello(name: "sync") }' })).toEqual({
      data: { hello: "Hello, sync!" },
    });

    expect(() => executeSync({ schema, document: parse("{ asyncHello }") })).toThrow(
      "GraphQL execution failed to complete synchronously.",
    );
    expect(() => graphqlSync({ schema, source: "{ asyncHello }" })).toThrow(
      "GraphQL execution failed to complete synchronously.",
    );
  });

  it("handles ObjectType.isTypeOf (sync and async) identically to graphql-js", async () => {
    const SyncType = new GraphQLObjectType({
      name: "SyncType",
      isTypeOf: val => (val as any)?.kind === "sync",
      fields: {
        name: { type: GraphQLString },
      },
    });
    const AsyncType = new GraphQLObjectType({
      name: "AsyncType",
      isTypeOf: async val => (val as any)?.kind === "async",
      fields: {
        name: { type: GraphQLString },
      },
    });
    const rawSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          syncOk: { type: SyncType, resolve: () => ({ kind: "sync", name: "ok" }) },
          syncBad: { type: SyncType, resolve: () => ({ kind: "wrong", name: "no" }) },
          asyncOk: { type: AsyncType, resolve: () => ({ kind: "async", name: "ok" }) },
          asyncBad: { type: AsyncType, resolve: () => ({ kind: "wrong", name: "no" }) },
        },
      }),
    });

    const okRes = await compareWithReference(rawSchema, "{ syncOk { name } asyncOk { name } }");
    expect(okRes.actualExec).toEqual(okRes.expectedExec);

    const badRes = await execute({
      schema: rawSchema,
      document: parse("{ syncBad { name } asyncBad { name } }"),
    });
    expect(badRes.data).toEqual({ syncBad: null, asyncBad: null });
    expect(badRes.errors).toHaveLength(2);
  });

  it("handles JS reserved keywords as aliases, variable defaults, and conditional sub-selection merges", async () => {
    const r1 = await compareWithReference(
      schema,
      `
      query($name: String = "defaultVar") {
        default: hello(name: $name)
        class: hello(name: "cls")
        constructor: hello(name: "ctor")
        toString: hello(name: "str")
      }
      `,
    );
    expect(r1.actualExec).toEqual(r1.expectedExec);

    const r2 = await compareWithReference(
      schema,
      `
      query($name: String = "defaultVar") {
        default: hello(name: $name)
      }
      `,
      { variableValues: { name: "explicit" } },
    );
    expect(r2.actualExec).toEqual(r2.expectedExec);

    const conditionalMergeQuery = `
      query($a: Boolean!, $b: Boolean!) {
        simpleItem @include(if: $a) { value }
        simpleItem @include(if: $b) { dynamicMethod }
      }
    `;
    for (const vars of [
      { a: true, b: false },
      { a: false, b: true },
      { a: true, b: true },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await compareWithReference(schema, conditionalMergeQuery, {
        variableValues: vars,
      });
      expect(res.actualExec).toEqual(res.expectedExec);
    }
  });

  it("handles dynamic @skip/@include with async fields and non-null errors", async () => {
    const query = `
      query($incFail: Boolean!, $incAsync: Boolean!) {
        items {
          id
          asyncField @include(if: $incAsync)
          asyncNonNullFailField @include(if: $incFail)
        }
      }
    `;
    const r1 = await compareWithReference(schema, query, {
      variableValues: { incFail: false, incAsync: true },
    });
    expect(r1.actualExec).toEqual(r1.expectedExec);

    const r2 = await compareWithReference(schema, query, {
      variableValues: { incFail: true, incAsync: true },
    });
    expect(r2.actualExec).toEqual(r2.expectedExec);
  });

  it("handles custom fieldResolver/typeResolver fallback and invalid document/operation errors", async () => {
    const res = await execute({
      schema,
      document: parse("{ hello }"),
      fieldResolver: () => "overridden-by-custom-resolver",
    });
    expect(res).toEqual({ data: { hello: "Hello, world!" } });

    const noOp = compileQuery(schema, parse("fragment F on DetailItem { id }"));
    expect(isCompiledQuery(noOp)).toBe(false);

    const queryOnlySchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: { ok: { type: GraphQLString, resolve: () => "ok" } },
      }),
    });
    const noMut = compileQuery(queryOnlySchema, parse("mutation { ok }"));
    expect(isCompiledQuery(noMut)).toBe(false);

    expect(() =>
      executeSync({
        schema,
        document: parse("{ hello }"),
        variableValues: "not-an-object" as any,
      }),
    ).toThrow("Variables must be provided as an Object");
  });

  it("handles custom sync/async resolveType, invalid resolveType, and 2D list error paths", async () => {
    getMetadataStorage().clear();

    @ObjectType()
    class Cat {
      @Field()
      meow!: string;
    }

    @ObjectType()
    class Dog {
      @Field()
      bark!: string;
    }

    const SyncPet = createUnionType({
      name: "SyncPet",
      types: () => [Cat, Dog] as const,
      resolveType: val => {
        if ("meow" in val) {
          return Cat;
        }
        if ("bark" in val) {
          return "Dog";
        }
        return "UnknownType";
      },
    });

    const AsyncPet = createUnionType({
      name: "AsyncPet",
      types: () => [Cat, Dog] as const,
      resolveType: async val => {
        await new Promise(resolve => {
          setTimeout(resolve, 2);
        });
        return "meow" in val ? Cat : Dog;
      },
    });

    @Resolver()
    class EdgeResolver {
      @Query(() => [SyncPet], { nullable: "items" })
      syncPets(): any[] {
        return [{ meow: "m1" }, { bark: "b1" }, { weird: true }];
      }

      @Query(() => [AsyncPet])
      asyncPets(): any[] {
        return [{ meow: "m2" }, { bark: "b2" }];
      }

      @Query(() => [[Int]], { nullable: "items" })
      badMatrix(): any[][] {
        return [
          [1, 2],
          [3, null],
        ];
      }
    }

    const edgeSchema = await buildSchema({ resolvers: [EdgeResolver] });

    const res = await compareWithReference(
      edgeSchema,
      `{
        syncPets { ... on Cat { meow } ... on Dog { bark } }
        asyncPets { ... on Cat { meow } ... on Dog { bark } }
        badMatrix
      }`,
    );
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualGql).toEqual(res.expectedGql);
  });

  it("handles async object inside a list with a nested list field (depth-1 listIdx normalization)", async () => {
    getMetadataStorage().clear();

    @ObjectType()
    class NestedProfile {
      @Field(() => [String])
      tags!: string[];

      @Field(() => [String])
      async asyncTags(): Promise<string[]> {
        await Promise.resolve();
        return this.tags.map(t => `${t}!`);
      }
    }

    @ObjectType()
    class ListUser {
      @Field(() => Int)
      id!: number;

      @Field(() => NestedProfile)
      profile!: NestedProfile;
    }

    @Resolver(() => ListUser)
    class ListUserResolver {
      @Query(() => [ListUser])
      users(): any[] {
        return [{ id: 1 }, { id: 2 }];
      }

      @FieldResolver(() => NestedProfile)
      async profile(@Root() user: ListUser): Promise<any> {
        await Promise.resolve();
        return { tags: [`t${user.id}a`, `t${user.id}b`] };
      }
    }

    const nestedSchema = await buildSchema({ resolvers: [ListUserResolver] });
    const res = await compareWithReference(
      nestedSchema,
      `{ users { id profile { tags asyncTags } } }`,
    );
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualGql).toEqual(res.expectedGql);
  });

  it("falls back within compile budget on deeply nested multi-implementor abstract types (no OOM/hang)", async () => {
    getMetadataStorage().clear();

    @InterfaceType()
    abstract class TreeNode {
      @Field()
      id!: string;

      @Field(() => TreeNode, { nullable: true })
      child?: TreeNode;
    }

    const implementations: Array<new () => any> = [];
    for (let i = 0; i < 12; i += 1) {
      @ObjectType(`TreeNodeImpl${i}`, { implements: TreeNode })
      class TreeNodeImpl extends TreeNode {}
      implementations.push(TreeNodeImpl);
    }

    @Resolver()
    class TreeResolver {
      @Query(() => TreeNode)
      tree(): TreeNode {
        const Node0 = implementations[0];
        const root = new Node0();
        root.id = "root";
        const c1 = new Node0();
        c1.id = "c1";
        root.child = c1;
        return root;
      }
    }

    const treeSchema = await buildSchema({
      resolvers: [TreeResolver],
      orphanedTypes: implementations,
    });
    const query = `{ tree { id child { id child { id child { id child { id } } } } } }`;
    const start = Date.now();
    const res = await compareWithReference(treeSchema, query);
    const elapsedMs = Date.now() - start;

    expect(res.actualExec).toEqual(res.expectedExec);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("supports @ObjectType classes whose constructor requires arguments during buildSchema and execution", async () => {
    getMetadataStorage().clear();

    @ObjectType()
    class StrictConstructedType {
      @Field()
      name: string;

      constructor(props: { name: string }) {
        this.name = props.name;
      }

      @Field()
      get upperName(): string {
        return this.name.toUpperCase();
      }
    }

    @Resolver(() => StrictConstructedType)
    class StrictCtorResolver {
      @Query(() => StrictConstructedType)
      strictItem(): StrictConstructedType {
        return new StrictConstructedType({ name: "alice" });
      }

      @FieldResolver(() => String)
      label(@Root() item: StrictConstructedType): string {
        return `label:${item.name}`;
      }
    }

    const strictSchema = await buildSchema({ resolvers: [StrictCtorResolver] });
    const res = await compareWithReference(strictSchema, `{ strictItem { name upperName label } }`);
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualExec.data).toEqual({
      strictItem: { name: "alice", upperName: "ALICE", label: "label:alice" },
    });
  });

  it("isolates mutated literal array/object args across requests and enforces non-null args on defaulted nullable variables", async () => {
    getMetadataStorage().clear();

    @Resolver()
    class ArgsSafetyResolver {
      @Query(() => [String])
      mutateIds(@Arg("ids", () => [String]) ids: string[]): string[] {
        ids.push("mutated");
        return ids;
      }

      @Query(() => Int)
      requireNonNull(@Arg("a", () => Int) a: number): number {
        return a;
      }
    }

    const safetySchema = await buildSchema({ resolvers: [ArgsSafetyResolver] });
    const mutDoc = parse(`{ mutateIds(ids: ["a"]) }`);

    const r1 = await execute({ schema: safetySchema, document: mutDoc });
    const r2 = await execute({ schema: safetySchema, document: mutDoc });
    expect(r1.data).toEqual({ mutateIds: ["a", "mutated"] });
    expect(r2.data).toEqual({ mutateIds: ["a", "mutated"] });

    // Nullable variable with default ($v: Int = 5) passed explicit null into non-null Int! argument
    const nullArgQuery = `query($v: Int = 5) { requireNonNull(a: $v) }`;
    const resNull = await compareWithReference(safetySchema, nullArgQuery, {
      variableValues: { v: null },
    });
    expect(resNull.actualExec).toEqual(resNull.expectedExec);
    expect(resNull.actualExec.errors?.length).toBe(1);
  });

  it("preserves Promise contract for middleware next().then() and next().catch() on sync resolvers", async () => {
    getMetadataStorage().clear();

    const thenMw: MiddlewareFn = (_, next) => next().then(value => `wrapped:${String(value)}`);
    const catchMw: MiddlewareFn = (_, next) =>
      next().catch(err => `caught:${(err as Error).message}`);

    @Resolver()
    class PromiseNextResolver {
      @Query(() => String)
      @UseMiddleware(thenMw)
      syncField(): string {
        return "ok";
      }

      @Query(() => String)
      @UseMiddleware(catchMw)
      syncBoom(): string {
        throw new Error("sync-fail");
      }
    }

    const mwSchema = await buildSchema({ resolvers: [PromiseNextResolver] });
    const res = await compareWithReference(mwSchema, `{ syncField syncBoom }`);
    expect(res.actualExec).toEqual(res.expectedExec);
    expect(res.actualExec.data).toEqual({
      syncField: "wrapped:ok",
      syncBoom: "caught:sync-fail",
    });
  });

  it("executes independent async subtrees concurrently without serializing on slower siblings", async () => {
    getMetadataStorage().clear();

    const sleep = (ms: number) =>
      new Promise<void>(resolve => {
        setTimeout(resolve, ms);
      });

    @ObjectType()
    class BranchA {
      @Field(() => String)
      async leaf(): Promise<string> {
        await sleep(60);
        return "from-a";
      }
    }

    @Resolver()
    class ConcurrentSubtreeResolver {
      @Query(() => BranchA)
      async a(): Promise<BranchA> {
        await sleep(15);
        return new BranchA();
      }

      @Query(() => String)
      async b(): Promise<string> {
        await sleep(60);
        return "from-b";
      }
    }

    const concSchema = await buildSchema({ resolvers: [ConcurrentSubtreeResolver] });
    const doc = parse(`{ a { leaf } b }`);

    // Warmup compilation
    await execute({ schema: concSchema, document: doc });

    const start = Date.now();
    const res = await execute({ schema: concSchema, document: doc });
    const elapsed = Date.now() - start;

    expect(res.data).toEqual({ a: { leaf: "from-a" }, b: "from-b" });
    // Serialized would take ~135ms+ (60 + 60 + 15); concurrent completes in ~75ms
    expect(elapsed).toBeLessThan(120);
  });

  it("handles empty operationName cache isolation, __proto__ aliases, skipped duplicate alias ordering, and async graphql() errors", async () => {
    getMetadataStorage().clear();

    @Resolver()
    class SpecCornerResolver {
      @Query(() => String)
      fast(): string {
        return "fast";
      }

      @Query(() => String)
      async slow(): Promise<string> {
        await new Promise(resolve => {
          setTimeout(resolve, 10);
        });
        return "slow";
      }

      @Query(() => String)
      s(): string {
        return "s";
      }
    }

    const cornerSchema = await buildSchema({ resolvers: [SpecCornerResolver] });

    // Empty operationName must not poison defaultOp cache for null operationName
    const singleOpDoc = parse(`query { fast }`);
    const emptyOpRes = await execute({
      schema: cornerSchema,
      document: singleOpDoc,
      operationName: "",
    });
    expect(emptyOpRes.errors?.[0].message).toContain('Unknown operation named ""');
    const nullOpRes = await execute({
      schema: cornerSchema,
      document: singleOpDoc,
      operationName: null,
    });
    expect(nullOpRes.errors).toBeUndefined();
    expect(nullOpRes.data).toEqual({ fast: "fast" });

    // __proto__ alias preserved as own property (sync + async + dynamic directive)
    const protoQuery = `query($inc: Boolean!) { __proto__: fast slowProto: slow @include(if: $inc) }`;
    const protoRes = await compareWithReference(cornerSchema, protoQuery, {
      variableValues: { inc: true },
    });
    expect(Object.prototype.hasOwnProperty.call(protoRes.actualExec.data, "__proto__")).toBe(true);
    expect(protoRes.actualExec).toEqual(protoRes.expectedExec);

    // Skipped duplicate alias preserves graphql-js field order
    const orderQuery = `query($flag: Boolean!) { a: fast @include(if: $flag) s a: fast }`;
    const orderRes = await compareWithReference(cornerSchema, orderQuery, {
      variableValues: { flag: false },
    });
    expect(Object.keys(orderRes.actualExec.data!)).toEqual(
      Object.keys(orderRes.expectedExec.data!),
    );

    // Dynamic directive async object preserves query field order
    const dynOrderQuery = `query($inc: Boolean!) { first: slow @include(if: $inc) second: fast }`;
    const dynOrderRes = await compareWithReference(cornerSchema, dynOrderQuery, {
      variableValues: { inc: true },
    });
    expect(Object.keys(dynOrderRes.actualExec.data!)).toEqual(["first", "second"]);

    // graphql() must return a rejected Promise rather than throwing synchronously
    const invalidVarsPromise = graphql({
      schema: cornerSchema,
      source: `{ fast }`,
      variableValues: "not-an-object" as any,
    });
    expect(invalidVarsPromise).toBeInstanceOf(Promise);
    await expect(invalidVarsPromise).rejects.toThrow("Variables must be provided as an Object");
  });

  it("never hangs or leaks unhandled rejections when an AsyncBatch handler throws or a dynamic object promise rejects", async () => {
    const { AsyncBatch, finalizeAsyncDynamicObject } = await import("@/execution/async-batch");

    // 1. Multi-promise rejection wave where a handler throws synchronously
    const batch = new AsyncBatch(undefined, undefined, {}, []);
    const out: Record<string, any> = { a: null, b: null };
    batch.push(
      Promise.reject(new Error("boom-1")),
      out,
      () => {
        throw new Error("handler-crash");
      },
      null,
    );
    batch.push(
      Promise.resolve("ok"),
      out,
      (_b, target, val) => {
        // eslint-disable-next-line no-param-reassign
        target.b = val;
      },
      null,
    );
    await expect(batch.drain(out)).rejects.toThrow("handler-crash");

    // 2. Concurrent branch wave where a handler throws synchronously
    const branchBatch = new AsyncBatch(undefined, undefined, {}, []);
    branchBatch.pushBranch(
      Promise.resolve("a"),
      out,
      () => {
        throw new Error("branch-handler-crash");
      },
      null,
    );
    branchBatch.push(Promise.resolve("b"), out, () => undefined, null);
    await expect(branchBatch.drain(out)).rejects.toThrow("branch-handler-crash");

    // 3. finalizeAsyncDynamicObject settles with rejection when a value promise rejects
    await expect(
      finalizeAsyncDynamicObject(
        ["a", "b"],
        [Promise.reject(new Error("dyn-reject")), "ok"],
        [false, false],
      ),
    ).rejects.toThrow("dyn-reject");
  });
});
