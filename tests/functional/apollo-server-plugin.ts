import "reflect-metadata";
import { ApolloServer } from "@apollo/server";
import { GraphQLError } from "graphql";
import {
  Arg,
  Authorized,
  Field,
  FieldResolver,
  Int,
  type MiddlewareFn,
  Mutation,
  ObjectType,
  Query,
  Resolver,
  Root,
  buildSchema,
  createApolloServerPlugin,
  getMetadataStorage,
} from "type-graphql";

describe("Apollo Server 5 compiled execution plugin", () => {
  getMetadataStorage().clear();

  @ObjectType()
  class NestedItem {
    @Field()
    label!: string;

    @Field()
    asyncComputed!: string;

    @Field({ nullable: true })
    nullableFail?: string;

    @Field()
    nonNullFail!: string;
  }

  @ObjectType()
  class ApolloItem {
    @Field(() => Int)
    id!: number;

    @Field()
    title!: string;

    @Field()
    asyncTitle!: string;

    @Field(() => Int)
    asyncScore!: number;

    @Field(() => NestedItem, { nullable: true })
    nested?: NestedItem;

    @Field()
    get formattedTitle(): string {
      return `[${this.id}] ${this.title}`;
    }
  }

  let mutationCount = 0;

  @Resolver(() => ApolloItem)
  class ApolloItemResolver {
    @Query(() => [ApolloItem])
    async items(@Arg("limit", () => Int) limit: number): Promise<ApolloItem[]> {
      return Array.from({ length: limit }, (_, idx) => ({
        id: idx,
        title: `item-${idx}`,
        nested: {
          label: `nested-${idx}`,
        },
      })) as unknown as ApolloItem[];
    }

    @Query(() => ApolloItem)
    @Authorized("ADMIN")
    async secretItem(@Arg("id", () => Int) id: number): Promise<ApolloItem> {
      return {
        id,
        title: "classified",
      } as unknown as ApolloItem;
    }

    @Query(() => String)
    rootEcho(@Root() root: { greeting?: string } | undefined): string {
      return root?.greeting ?? "none";
    }

    @Query(() => String)
    async failQuery(): Promise<string> {
      throw new GraphQLError("boom", {
        extensions: {
          code: "CUSTOM_ERROR",
          http: { status: 418, headers: new Map([["x-custom", "yes"]]) },
        },
      });
    }

    @Mutation(() => Int)
    async increment(@Arg("by", () => Int, { defaultValue: 1 }) by: number): Promise<number> {
      mutationCount += by;
      return mutationCount;
    }

    @FieldResolver(() => String)
    async asyncTitle(
      @Root() item: ApolloItem,
      @Arg("tag", { defaultValue: "default" }) tag: string,
    ): Promise<string> {
      return `${tag}:${item.title}:${item instanceof ApolloItem}`;
    }

    @FieldResolver(() => Int)
    async asyncScore(@Root() item: ApolloItem): Promise<number> {
      return item.id * 10 + 1;
    }
  }

  @Resolver(() => NestedItem)
  class NestedItemResolver {
    @FieldResolver(() => String)
    async asyncComputed(@Root() nested: NestedItem): Promise<string> {
      return `computed:${nested.label}:${nested instanceof NestedItem}`;
    }

    @FieldResolver(() => String, { nullable: true })
    async nullableFail(@Root() nested: NestedItem): Promise<string | null> {
      if (nested.label === "nested-1") {
        throw new Error("nested-nullable-err");
      }
      return nested.label;
    }

    @FieldResolver(() => String)
    async nonNullFail(@Root() nested: NestedItem): Promise<string> {
      if (nested.label === "nested-1") {
        throw new Error("nested-non-null-err");
      }
      return nested.label;
    }
  }

  let serverWithPlugin: ApolloServer<{ role?: string }>;
  let serverBaseline: ApolloServer<{ role?: string }>;

  beforeAll(async () => {
    const schema = await buildSchema({
      resolvers: [ApolloItemResolver, NestedItemResolver],
      authChecker: async ({ context }, roles) => roles.includes((context as any)?.role),
    });

    serverWithPlugin = new ApolloServer({
      schema,
      plugins: [createApolloServerPlugin()],
    });
    await serverWithPlugin.start();

    serverBaseline = new ApolloServer({
      schema,
    });
    await serverBaseline.start();
  });

  afterAll(async () => {
    await serverWithPlugin.stop();
    await serverBaseline.stop();
  });

  beforeEach(() => {
    mutationCount = 0;
  });

  const getSingleResult = (res: any) => {
    expect(res.body.kind).toBe("single");
    return res.body.singleResult;
  };

  it("matches default Apollo Server 5 execution for async lists, field resolvers, getters, and variables", async () => {
    const query = `
      query GetItems($limit: Int!, $tag: String!) {
        items(limit: $limit) {
          id
          title
          formattedTitle
          asyncTitle(tag: $tag)
          asyncScore
          nested {
            label
            asyncComputed
          }
        }
      }
    `;
    const variables = { limit: 3, tag: "v1" };

    const pluginRes = await serverWithPlugin.executeOperation({ query, variables });
    const baseRes = await serverBaseline.executeOperation({ query, variables });

    expect(pluginRes.body).toEqual(baseRes.body);
    const single = getSingleResult(pluginRes);
    expect(single.errors).toBeUndefined();
    expect(single.data.items[0]).toEqual({
      id: 0,
      title: "item-0",
      formattedTitle: "[0] item-0",
      asyncTitle: "v1:item-0:true",
      asyncScore: 1,
      nested: {
        label: "nested-0",
        asyncComputed: "computed:nested-0:true",
      },
    });
  });

  it("supports default argument values and mutations identically to default Apollo Server 5", async () => {
    const queryDefault = `
      query {
        items(limit: 1) {
          asyncTitle
        }
      }
    `;
    const pluginQueryRes = await serverWithPlugin.executeOperation({ query: queryDefault });
    const baseQueryRes = await serverBaseline.executeOperation({ query: queryDefault });
    expect(pluginQueryRes.body).toEqual(baseQueryRes.body);

    const mut = `
      mutation($by: Int!) {
        first: increment(by: $by)
        second: increment
      }
    `;
    const pluginMutRes = await serverWithPlugin.executeOperation({
      query: mut,
      variables: { by: 5 },
    });
    expect(getSingleResult(pluginMutRes)).toEqual({
      data: { first: 5, second: 6 },
    });
  });

  it("enforces async @Authorized authChecker for authorized and unauthorized requests", async () => {
    const query = `query($id: Int!) { secretItem(id: $id) { id title asyncScore } }`;

    const okRes = await serverWithPlugin.executeOperation(
      { query, variables: { id: 7 } },
      { contextValue: { role: "ADMIN" } },
    );
    const okBase = await serverBaseline.executeOperation(
      { query, variables: { id: 7 } },
      { contextValue: { role: "ADMIN" } },
    );
    expect(okRes.body).toEqual(okBase.body);

    const deniedRes = await serverWithPlugin.executeOperation(
      { query, variables: { id: 7 } },
      { contextValue: { role: "GUEST" } },
    );
    const denied = getSingleResult(deniedRes);
    expect(denied.data).toBeNull();
    expect(denied.errors).toHaveLength(1);
    expect(denied.errors[0].message).toContain("Access denied");
  });

  it("handles multi-wave async errors and non-null bubbling identically to Apollo Server 5", async () => {
    const query = `
      query {
        items(limit: 3) {
          id
          asyncScore
          nested {
            label
            nullableFail
            nonNullFail
          }
        }
      }
    `;

    const pluginRes = await serverWithPlugin.executeOperation({ query });
    const baseRes = await serverBaseline.executeOperation({ query });

    const pluginSingle = getSingleResult(pluginRes);
    const baseSingle = getSingleResult(baseRes);
    expect(pluginSingle.data).toEqual(baseSingle.data);
    // Item 1's nested nonNullFail bubbles null to nullable `nested`, while items 0 and 2 succeed
    expect(pluginSingle.data.items[1].nested).toBeNull();
    expect(pluginSingle.data.items[0].nested.label).toBe("nested-0");
    expect(pluginSingle.data.items[2].nested.label).toBe("nested-2");
    expect(pluginSingle.errors.map((e: any) => e.message).sort()).toEqual(
      baseSingle.errors.map((e: any) => e.message).sort(),
    );
  });

  it("returns HTTP 400 on variable coercion errors and respects status400ForVariableCoercionErrors", async () => {
    const query = `query($limit: Int!) { items(limit: $limit) { id } }`;
    const badRes = await serverWithPlugin.executeOperation({
      query,
      variables: { limit: "not-an-int" },
    });

    expect(badRes.http.status).toBe(400);
    const single = getSingleResult(badRes);
    expect(single.errors).toHaveLength(1);
    expect(single.errors[0].extensions?.code).toBe("BAD_USER_INPUT");
  });

  it("supports custom formatError, http error extensions, and rootValue factory", async () => {
    const schema = await buildSchema({
      resolvers: [ApolloItemResolver, NestedItemResolver],
      authChecker: async () => true,
    });

    const server = new ApolloServer({
      schema,
      plugins: [
        createApolloServerPlugin({
          rootValue: () => ({ greeting: "from-factory" }),
          formatError: formatted => ({
            ...formatted,
            message: `formatted:${formatted.message}`,
          }),
        }),
      ],
    });
    await server.start();

    const rootRes = await server.executeOperation({ query: "{ rootEcho }" });
    expect(getSingleResult(rootRes).data).toEqual({ rootEcho: "from-factory" });

    const errRes = await server.executeOperation({ query: "{ failQuery }" });
    expect(errRes.http.status).toBe(418);
    expect(errRes.http.headers.get("x-custom")).toBe("yes");
    const errSingle = getSingleResult(errRes);
    expect(errSingle.errors[0].message).toBe("formatted:boom");
    expect(errSingle.errors[0].extensions?.code).toBe("CUSTOM_ERROR");
    expect(errSingle.errors[0].extensions?.http).toBeUndefined();

    await server.stop();
  });

  it("uses each ApolloServer instance's own schema even when sharing a plugin instance", async () => {
    let middlewareHits = 0;
    const countMw: MiddlewareFn = ({ info }, next) => {
      if (info.fieldName === "title") {
        middlewareHits += 1;
      }
      return next();
    };

    const schemaPlain = await buildSchema({
      resolvers: [ApolloItemResolver, NestedItemResolver],
      authChecker: async () => true,
    });
    const schemaWithMw = await buildSchema({
      resolvers: [ApolloItemResolver, NestedItemResolver],
      authChecker: async () => true,
      globalMiddlewares: [countMw],
    });

    const sharedPlugin = createApolloServerPlugin();
    const serverPlain = new ApolloServer({ schema: schemaPlain, plugins: [sharedPlugin] });
    const serverMw = new ApolloServer({ schema: schemaWithMw, plugins: [sharedPlugin] });
    await serverPlain.start();
    await serverMw.start();

    await serverPlain.executeOperation({ query: "{ items(limit: 2) { title } }" });
    expect(middlewareHits).toBe(0);

    await serverMw.executeOperation({ query: "{ items(limit: 2) { title } }" });
    expect(middlewareHits).toBe(2);

    await serverPlain.stop();
    await serverMw.stop();
  });

  it("invokes onErrors observer and optionally includes stacktrace in error extensions", async () => {
    const observed: string[] = [];
    const errSchema = await buildSchema({
      resolvers: [ApolloItemResolver, NestedItemResolver],
      authChecker: async () => true,
    });

    const server = new ApolloServer({
      schema: errSchema,
      plugins: [
        createApolloServerPlugin({
          includeStacktraceInErrorResponses: true,
          onErrors: errors => {
            for (const err of errors) {
              observed.push(err.message);
            }
          },
        }),
      ],
    });
    await server.start();

    const errRes = await server.executeOperation({ query: "{ failQuery }" });
    const single = getSingleResult(errRes);
    expect(observed).toEqual(["boom"]);
    expect(Array.isArray(single.errors[0].extensions?.stacktrace)).toBe(true);

    await server.stop();
  });
});
