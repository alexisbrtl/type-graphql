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
});
