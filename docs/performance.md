---
title: Performance
---

**TypeGraphQL** is basically an abstraction layer built on top of the reference GraphQL implementation for Javascript - [`graphql-js`](https://github.com/graphql/graphql-js). It not only allows for building a GraphQL schema using classes and decorators but also gives a set of tools that focus on the developer experience and allows for making common tasks easily - authorization, validation, custom middlewares and others.

While this enable easy and convenient development, it's sometimes a tradeoff in a performance.

## Compiled Query Execution Engine & Apollo Server Plugin (v3.0+)

Starting with `v3.0`, TypeGraphQL ships two layers of execution optimizations:

1. **Automatic runtime optimizations (Layer 1)** — Pre-compiled sync-first middleware/auth chains, pre-compiled parameter extractors and `@InputType`/`@ArgsType` converters, O(1) container lookups, and O(1) union/interface `resolveType` dispatch. Active automatically for all users.
2. **Opt-in compiled query execution engine (Layer 2)** — JIT-compiles GraphQL operations into specialized JS executors using TypeGraphQL's internal `ResolverExecutionPlan`, with `WeakMap`/LRU caching, JIT variable coercion, per-object `@Root()` deduplication, and hybrid wave-batched / eager concurrent async resolution.

### Using with Apollo Server 4 & 5

```ts
import { ApolloServer } from "@apollo/server";
import { buildSchema, createApolloServerPlugin } from "type-graphql";

const schema = await buildSchema({ resolvers: [RecipeResolver] });

const server = new ApolloServer({
  schema,
  plugins: [createApolloServerPlugin()],
});
```

### Using directly with `graphql-js`

```ts
import { execute, executeSync, graphql, graphqlSync } from "type-graphql";

const result = await execute({ schema, document, variableValues, contextValue });
```

See the [v3.0 Migration Guide](./migration-guide-v3.md) for Apollo Server plugin options (`formatError`, `onErrors`, `rootValue`, `includeStacktraceInErrorResponses`) and fallback details.

### v3.0 Benchmarks (Node v22.23.5)

| Scenario                               | Baseline (`graphql-js` / Apollo 5) | Compiled (`type-graphql` v3) |  Speedup   |
| -------------------------------------- | :--------------------------------: | :--------------------------: | :--------: |
| Apollo 5 async root list (5k items)    |             807.70 ms              |         **7.42 ms**          | **108.9x** |
| Apollo 5 async field resolvers (2k)    |             449.66 ms              |         **20.26 ms**         | **22.2x**  |
| Apollo 5 async + middleware list (2k)  |             246.10 ms              |         **12.91 ms**         | **19.1x**  |
| `simple: nestedObject` (`graphql()`)   |            2,245.10 ms             |         **9.20 ms**          | **244.0x** |
| `array/standard` (25k items x 50)      |            3,325.00 ms             |        **113.80 ms**         | **29.2x**  |
| `array/with-global-middleware` (25k)   |            21,235.00 ms            |        **562.50 ms**         | **37.8x**  |
| `auth`: class `authChecker` (5k items) |             867.40 ms              |         **10.20 ms**         | **85.0x**  |

## Legacy Benchmarks (v1 / v2)

To measure the overhead of the abstraction, a few demo examples were made to compare the usage of TypeGraphQL against the implementations using "bare metal" - raw `graphql-js` library. The benchmarks are located in a [folder on the GitHub repo](../benchmarks).

The most demanding cases like returning an array of 25 000 nested objects showed that in some cases it might be about 5 times slower.

|                      | 25 000 array items | Deeply nested object |
| -------------------- | :----------------: | :------------------: |
| Standard TypeGraphQL |     1253.28 ms     |       45.57 μs       |
| `graphql-js`         |     265.52 ms      |       24.22 μs       |

In real apps (e.g. with complex database queries) it's usually a much lower factor but still not negligible. That's why TypeGraphQL has some built-in performance optimization options.

## Optimizations

Promises in JS have a quite big performance overhead. In the same example of returning an array with 25 000 items, if we change the Object Type field resolvers to an asynchronous one that return a promise, the execution slows down by a half even in "raw" `graphql-js`.

| `graphql-js`    | 25 000 array items |
| --------------- | :----------------: |
| sync resolvers  |     265.52 ms      |
| async resolvers |     512.61 ms      |

TypeGraphQL tries to avoid the async execution path when it's possible, e.g. if the query/mutation/field resolver doesn't use the auth feature, doesn't use args (or has args validation disabled) and if doesn't return a promise. So if you find a bottleneck in your app, try to investigate your resolvers, disable not used features and maybe remove some unnecessary async/await usage.

Also, using middlewares implicitly turns on the async execution path (for global middlewares the middlewares stack is created even for every implicit field resolver!), so be careful when using this feature if you care about the performance very much (and maybe then use the "simple resolvers" tweak described below).

The whole middleware stack will be soon redesigned with a performance in mind and with a new API that will also allow fine-grained scoping of global middlewares. Stay tuned!

## Further performance tweaks

When we have a query that returns a huge amount of JSON-like data and we don't need any field-level access control or other custom middlewares, we can turn off the whole authorization and middlewares stack for selected field resolver using a `{ simple: true }` decorator option, e.g.:

```ts
@ObjectType()
class SampleObject {
  @Field()
  sampleField: string;

  @Field({ simple: true })
  publicFrequentlyQueriedField: SomeType;
}
```

Moreover, we can also apply this behavior for all the fields of the object type by using a `{ simpleResolvers: true }` decorator option, e.g.:

```ts
@ObjectType({ simpleResolvers: true })
class Post {
  @Field()
  title: string;

  @Field()
  createdAt: Date;

  @Field()
  isPublished: boolean;
}
```

This simple trick can speed up the execution up to 76%! The benchmarks show that using simple resolvers allows for as fast execution as with bare `graphql-js` - the measured overhead is only about ~13%, which is a much more reasonable value than 500%. Below you can see [the benchmarks results](../benchmarks):

|                                                                          | 25 000 array items |
| ------------------------------------------------------------------------ | :----------------: |
| `graphql-js`                                                             |     265.52 ms      |
| Standard TypeGraphQL                                                     |     310.36 ms      |
| TypeGraphQL with a global middleware                                     |     1253.28 ms     |
| **TypeGraphQL with "simpleResolvers" applied (and a global middleware)** |   **299.61 ms**    |

> This optimization **is not turned on by default** mostly because of the global middlewares and authorization feature.

By using "simple resolvers" we are turning them off, so we have to be aware of the consequences - `@Authorized` guard on fields won't work for that fields so they will be publicly available, as well as global middlewares won't be executed for that fields, so we might lost, for example, performance metrics or access logs.

That's why we should **be really careful with using this tweak**. The rule of thumb is to use "simple resolvers" only when it's really needed, like returning huge array of nested objects.
