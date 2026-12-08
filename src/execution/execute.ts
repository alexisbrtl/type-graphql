import {
  type DocumentNode,
  type ExecutionArgs,
  type ExecutionResult,
  type GraphQLArgs,
  type GraphQLSchema,
  Source,
  assertValidSchema,
  execute as graphqlJsExecute,
  executeSync as graphqlJsExecuteSync,
  parse,
  validate,
  validateSchema,
} from "graphql";
import { type MaybePromise } from "@/typings";
import {
  type CompiledQuery,
  type CompiledQueryError,
  EXECUTE_POSITIONAL,
  EXECUTE_SYNC_POSITIONAL,
  compileQuery,
  isCompiledQuery,
} from "./compiler";

const MAX_SOURCE_CACHE_ENTRIES = 1000;
const LRU_REFRESH_THRESHOLD = MAX_SOURCE_CACHE_ENTRIES / 2;

type CompiledCacheEntry = CompiledQuery | CompiledQueryError;

interface DocCacheEntry {
  defaultOp?: CompiledCacheEntry;
  namedOps?: Map<string, CompiledCacheEntry>;
}

// WeakMap<GraphQLSchema, WeakMap<DocumentNode, DocCacheEntry>>
// Automatically garbage-collected when schema or document is no longer referenced.
const documentCache = new WeakMap<GraphQLSchema, WeakMap<DocumentNode, DocCacheEntry>>();

// Bounded per-schema LRU cache for `graphql()` / `graphqlSync()` string sources.
// Stores validated + compiled operation (or validation/syntax errors).
interface SourceCacheEntry {
  compiled?: CompiledQuery;
  errors?: readonly any[];
}

const sourceCache = new WeakMap<GraphQLSchema, Map<string, SourceCacheEntry>>();

function getOrCompileDocument(
  schema: GraphQLSchema,
  document: DocumentNode,
  operationName: string | null | undefined,
): CompiledCacheEntry {
  let schemaDocMap = documentCache.get(schema);
  if (schemaDocMap === undefined) {
    schemaDocMap = new WeakMap();
    documentCache.set(schema, schemaDocMap);
  }

  let docEntry = schemaDocMap.get(document);
  if (docEntry === undefined) {
    docEntry = {};
    schemaDocMap.set(document, docEntry);
  }

  if (operationName == null) {
    let cached = docEntry.defaultOp;
    if (cached === undefined) {
      cached = compileQuery(schema, document, operationName);
      docEntry.defaultOp = cached;
    }
    return cached;
  }

  let { namedOps } = docEntry;
  if (namedOps === undefined) {
    namedOps = new Map();
    docEntry.namedOps = namedOps;
  }

  let cached = namedOps.get(operationName);
  if (cached === undefined) {
    cached = compileQuery(schema, document, operationName);
    namedOps.set(operationName, cached);
  }

  return cached;
}

function getOrCompileSource(
  schema: GraphQLSchema,
  source: string | Source,
  operationName: string | null | undefined,
): SourceCacheEntry {
  const sourceBody = typeof source === "string" ? source : source.body;
  const cacheKey = operationName ? `${operationName}\0${sourceBody}` : sourceBody;

  let schemaSourceMap = sourceCache.get(schema);
  if (schemaSourceMap === undefined) {
    schemaSourceMap = new Map();
    sourceCache.set(schema, schemaSourceMap);
  }

  const cached = schemaSourceMap.get(cacheKey);
  if (cached !== undefined) {
    if (schemaSourceMap.size >= LRU_REFRESH_THRESHOLD) {
      // Refresh LRU recency only once the cache starts filling up
      schemaSourceMap.delete(cacheKey);
      schemaSourceMap.set(cacheKey, cached);
    }
    return cached;
  }

  // Validate schema first (matches graphql-js `graphqlImpl`)
  const schemaValidationErrors = validateSchema(schema);
  if (schemaValidationErrors.length > 0) {
    return { errors: schemaValidationErrors };
  }

  // Parse
  let document: DocumentNode;
  try {
    document = parse(typeof source === "string" ? new Source(source) : source);
  } catch (syntaxError) {
    return { errors: [syntaxError] };
  }

  // Validate
  const validationErrors = validate(schema, document);
  if (validationErrors.length > 0) {
    return { errors: validationErrors };
  }

  // Compile
  const compiled = compileQuery(schema, document, operationName);
  const entry: SourceCacheEntry = isCompiledQuery(compiled)
    ? { compiled }
    : { errors: compiled.errors };

  if (schemaSourceMap.size >= MAX_SOURCE_CACHE_ENTRIES) {
    const oldestKey = schemaSourceMap.keys().next().value;
    if (oldestKey !== undefined) {
      schemaSourceMap.delete(oldestKey);
    }
  }
  schemaSourceMap.set(cacheKey, entry);

  return entry;
}

/**
 * Internal zero-allocation entry point used by `execute()` and `createApolloServerPlugin()`.
 */
export function executeCompiledDirect(
  schema: GraphQLSchema,
  document: DocumentNode,
  rootValue: unknown,
  contextValue: unknown,
  variableValues: Record<string, unknown> | null | undefined,
  operationName: string | null | undefined,
): MaybePromise<ExecutionResult> {
  const compiled = getOrCompileDocument(schema, document, operationName);
  const posFn = (compiled as CompiledQuery)[EXECUTE_POSITIONAL];
  if (posFn !== undefined) {
    return posFn(rootValue, contextValue, variableValues);
  }
  if (!isCompiledQuery(compiled)) {
    return { errors: compiled.errors };
  }
  return compiled.execute({ rootValue, contextValue, variableValues });
}

/**
 * Drop-in, high-performance replacement for `graphql`'s `execute()`.
 * Compiles and caches the GraphQL query plan per `(schema, document, operationName)`
 * and leverages TypeGraphQL's compiled resolver metadata to eliminate per-field overhead.
 */
export function execute(args: ExecutionArgs): MaybePromise<ExecutionResult> {
  if (args.fieldResolver || args.typeResolver || args.subscribeFieldResolver) {
    return graphqlJsExecute(args);
  }

  return executeCompiledDirect(
    args.schema,
    args.document,
    args.rootValue,
    args.contextValue,
    args.variableValues as Record<string, unknown> | null | undefined,
    args.operationName,
  );
}

/**
 * Drop-in, high-performance replacement for `graphql`'s `executeSync()`.
 */
export function executeSync(args: ExecutionArgs): ExecutionResult {
  if (args.fieldResolver || args.typeResolver || args.subscribeFieldResolver) {
    return graphqlJsExecuteSync(args);
  }

  const compiled = getOrCompileDocument(args.schema, args.document, args.operationName);
  const syncPosFn = (compiled as CompiledQuery)[EXECUTE_SYNC_POSITIONAL];
  if (syncPosFn !== undefined) {
    return syncPosFn(
      args.rootValue,
      args.contextValue,
      args.variableValues as Record<string, unknown> | null | undefined,
    );
  }
  if (!isCompiledQuery(compiled)) {
    return { errors: compiled.errors };
  }

  return compiled.executeSync({
    rootValue: args.rootValue,
    contextValue: args.contextValue,
    variableValues: args.variableValues as Record<string, unknown> | null | undefined,
  });
}

/**
 * Drop-in, high-performance replacement for `graphql`'s `graphql()`.
 * Caches parsing, validation, and JIT query compilation per `(schema, source, operationName)`.
 */
export function graphql(args: GraphQLArgs): Promise<ExecutionResult> {
  try {
    if (args.fieldResolver || args.typeResolver) {
      const schemaValidationErrors = validateSchema(args.schema);
      if (schemaValidationErrors.length > 0) {
        return Promise.resolve({ errors: schemaValidationErrors });
      }
      let document: DocumentNode;
      try {
        document = parse(args.source);
      } catch (syntaxError) {
        return Promise.resolve({ errors: [syntaxError as any] });
      }
      const validationErrors = validate(args.schema, document);
      if (validationErrors.length > 0) {
        return Promise.resolve({ errors: validationErrors });
      }
      return Promise.resolve(
        graphqlJsExecute({
          schema: args.schema,
          document,
          rootValue: args.rootValue,
          contextValue: args.contextValue,
          variableValues: args.variableValues,
          operationName: args.operationName,
          fieldResolver: args.fieldResolver,
          typeResolver: args.typeResolver,
        }),
      );
    }

    const entry = getOrCompileSource(args.schema, args.source, args.operationName);
    if (entry.errors) {
      return Promise.resolve({ errors: entry.errors });
    }

    const compiled = entry.compiled!;
    const posFn = compiled[EXECUTE_POSITIONAL];
    const result =
      posFn !== undefined
        ? posFn(
            args.rootValue,
            args.contextValue,
            args.variableValues as Record<string, unknown> | null | undefined,
          )
        : compiled.execute({
            rootValue: args.rootValue,
            contextValue: args.contextValue,
            variableValues: args.variableValues as Record<string, unknown> | null | undefined,
          });

    return result instanceof Promise ? result : Promise.resolve(result);
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * Drop-in, high-performance replacement for `graphql`'s `graphqlSync()`.
 */
export function graphqlSync(args: GraphQLArgs): ExecutionResult {
  if (args.fieldResolver || args.typeResolver) {
    assertValidSchema(args.schema);
    let document: DocumentNode;
    try {
      document = parse(args.source);
    } catch (syntaxError) {
      return { errors: [syntaxError as any] };
    }
    const validationErrors = validate(args.schema, document);
    if (validationErrors.length > 0) {
      return { errors: validationErrors };
    }
    return graphqlJsExecuteSync({
      schema: args.schema,
      document,
      rootValue: args.rootValue,
      contextValue: args.contextValue,
      variableValues: args.variableValues,
      operationName: args.operationName,
      fieldResolver: args.fieldResolver,
      typeResolver: args.typeResolver,
    });
  }

  const entry = getOrCompileSource(args.schema, args.source, args.operationName);
  if (entry.errors) {
    return { errors: entry.errors };
  }

  const compiled = entry.compiled!;
  const syncPosFn = compiled[EXECUTE_SYNC_POSITIONAL];
  if (syncPosFn !== undefined) {
    return syncPosFn(
      args.rootValue,
      args.contextValue,
      args.variableValues as Record<string, unknown> | null | undefined,
    );
  }

  return compiled.executeSync({
    rootValue: args.rootValue,
    contextValue: args.contextValue,
    variableValues: args.variableValues as Record<string, unknown> | null | undefined,
  });
}
