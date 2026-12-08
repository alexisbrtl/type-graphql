---
title: Migration Guide (v3.0)
sidebar_label: v2.x -> v3.0
---

> This guide helps you upgrade an existing TypeGraphQL `v2.x` codebase to `v3.0` and opt in to the native compiled query execution engine and Apollo Server 4/5 plugin.

## Installation

Install `type-graphql` from the GitHub Release tarball (no package rename or import changes required):

```json
{
  "dependencies": {
    "type-graphql": "https://github.com/alexisbrtl/type-graphql/releases/download/v3.0.0-alpha.1/type-graphql-3.0.0-alpha.1.tgz"
  }
}
```

## What changes automatically (no code changes needed)

Your existing `@ObjectType`, `@InputType`, `@ArgsType`, `@Resolver`, `@FieldResolver`, `@Authorized`, middlewares, `authChecker`, and IOC containers continue to work without changes.

Upgrading automatically enables the **Layer 1 core runtime optimizations** for every server (`graphql-js`, Apollo Server, GraphQL Yoga, Mercurius):

- Pre-compiled, sync-first middleware and authorization chains (with `SyncNext` keeping `next().then()`, `next().catch()`, and `await next()` compatible while avoiding Promise allocations on `return next()`).
- Pre-compiled parameter extractors, `@InputType` / `@ArgsType` converters, and lazy constructor probing (supporting `@ObjectType` classes with required constructor arguments).
- O(1) `DefaultContainer` lookups and O(1) union/interface `resolveType` dispatch.

## Enabling the Compiled Query Execution Engine (opt-in)

To unlock the **Layer 2 native compiled execution engine** (10x–200x+ faster execution, wave-batched + eager concurrent async resolution, JIT variable coercion, and per-object `@Root()` deduplication), opt in at your server entrypoint.

### Apollo Server 4 & 5

Register `createApolloServerPlugin()` on your `ApolloServer` instance:

```ts
import { ApolloServer } from "@apollo/server";
import { buildSchema, createApolloServerPlugin } from "type-graphql";

const schema = await buildSchema({
  resolvers: [
    /* your resolvers */
  ],
});

const server = new ApolloServer({
  schema,
  plugins: [
    // Keep response-cache plugins BEFORE createApolloServerPlugin()
    createApolloServerPlugin({
      // Migrate these options here if you previously set them on ApolloServer:
      formatError,
      rootValue,
      includeStacktraceInErrorResponses: process.env.NODE_ENV !== "production",
      onErrors: (errors, requestContext) => {
        // Forward execution errors to Sentry / logging here
      },
    }),
  ],
});
```

#### Apollo Server migration checklist

Because `createApolloServerPlugin` executes inside Apollo Server's `responseForOperation` hook, Apollo skips its default execution phase once a response is returned. Check the following options in your existing server configuration:

- **`formatError`** — Move or mirror your server-level `formatError` into `createApolloServerPlugin({ formatError })`.
- **Error reporting / logging (`didEncounterErrors` plugins)** — Other plugins' `didEncounterErrors` hooks do not run for compiled responses. Pass `onErrors: (errors, requestContext) => { ... }` to `createApolloServerPlugin` instead.
- **`rootValue`** — Pass `rootValue` (static value or `(document) => value` factory) to `createApolloServerPlugin({ rootValue })`.
- **Error stacktraces** — Defaults to `false` in the plugin; set `includeStacktraceInErrorResponses: process.env.NODE_ENV !== "production"` if you want `extensions.stacktrace` in development.
- **Plugin order** — Place any response-caching `responseForOperation` plugins _before_ `createApolloServerPlugin()` so cache hits short-circuit first.
- **Per-field Apollo hooks** — Plugins relying on `executionDidStart` / `willResolveField` (such as Apollo inline tracing, field-level usage reporting, or dynamic `@cacheControl` hints) are bypassed when compiled execution handles the request.
- **Automatic fallbacks** — Subscriptions, `@defer` / `@stream` incremental delivery, introspection (`__schema` / `__type`), strict-CSP environments, and over-budget abstract queries automatically fall back to Apollo Server / `graphql-js`.

### Direct `graphql-js` usage (tests, scripts, custom servers)

Replace your `graphql` execution imports with drop-in exports from `type-graphql`:

```ts
// Before
// import { execute, executeSync, graphql, graphqlSync } from "graphql";

// After
import { execute, executeSync, graphql, graphqlSync } from "type-graphql";
```

Compilation is cached automatically per `(schema, document, operationName)` via `WeakMap` and per `(schema, source, operationName)` via a bounded LRU cache. For manual control, `compileQuery` and `isCompiledQuery` are also exported.

## Subtle behavioral notes

- **Deduplicated `@Root()` conversion** — In compiled execution, sibling field resolvers and `@ObjectType` getters sharing the same target class reuse one converted root instance per object rather than allocating a separate `convertToType` copy per field. Avoid mutating `this` or `@Root()` inside field resolvers if siblings depend on an unmodified copy.
- **Union & interface `resolveType`** — Default `resolveType` now checks an O(1) exact-constructor `Map` first before falling back to `instanceof` checks.
- **Middleware `next()` return value** — When the inner resolver completes synchronously, `next()` returns a lightweight Promise-compatible thenable supporting `.then()`, `.catch()`, `.finally()`, and `await next()`. Middleware that simply does `return next()` completes synchronously without creating a V8 Promise or async tick.
