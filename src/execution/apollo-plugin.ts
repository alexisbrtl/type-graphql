import {
  type DocumentNode,
  type ExecutionResult,
  type GraphQLError,
  type GraphQLFormattedError,
  type GraphQLSchema,
  Kind,
  visit,
} from "graphql";
import { isPromiseLike } from "@/utils/isPromiseLike";
import { executeCompiledDirect } from "./execute";

export interface ApolloServerPluginOptions {
  /**
   * Optional root value or factory function passed to compiled execution.
   * Note: because this plugin executes inside Apollo Server's `responseForOperation` hook,
   * pass `rootValue` here rather than on the `ApolloServer` constructor if needed.
   */
  rootValue?: unknown | ((document: DocumentNode) => unknown);
  /**
   * Optional error formatter matching Apollo Server's `formatError` signature.
   * Note: server-level `formatError` is bypassed by `responseForOperation`; pass it here when needed.
   */
  formatError?: (formattedError: GraphQLFormattedError, error: unknown) => GraphQLFormattedError;
  /**
   * Optional error observer invoked whenever compiled execution returns GraphQL errors
   * (useful for error reporting / logging plugins since `responseForOperation` skips `didEncounterErrors`).
   */
  onErrors?: (errors: readonly GraphQLError[], requestContext: any) => void | Promise<void>;
  /**
   * Whether to include `extensions.stacktrace` on formatted errors (defaults to `false`).
   */
  includeStacktraceInErrorResponses?: boolean;
  /**
   * Whether to return HTTP 400 when variable coercion fails (default: true, matches Apollo Server 5).
   */
  status400ForVariableCoercionErrors?: boolean;
}

const incrementalDirectiveCache = new WeakMap<DocumentNode, boolean>();

function hasIncrementalDirectives(document: DocumentNode): boolean {
  const cached = incrementalDirectiveCache.get(document);
  if (cached !== undefined) {
    return cached;
  }
  let found = false;
  visit(document, {
    Directive(node) {
      const name = node.name.value;
      if (name === "defer" || name === "stream") {
        found = true;
        return false;
      }
      return undefined;
    },
  });
  incrementalDirectiveCache.set(document, found);
  return found;
}

const EMPTY_HEADERS = new Map<string, string>();
const EMPTY_HTTP_HEAD = { headers: EMPTY_HEADERS };

function isBadUserInputGraphQLError(err: GraphQLError): boolean {
  if (err.nodes?.length !== 1) {
    return false;
  }
  const node = err.nodes[0];
  if (node.kind !== Kind.VARIABLE_DEFINITION) {
    return false;
  }
  const varName = node.variable.name.value;
  return (
    err.message.startsWith(`Variable "$${varName}" has invalid value`) ||
    err.message.startsWith(`Variable "$${varName}" got invalid value `) ||
    err.message.startsWith(`Variable "$${varName}" of required type `) ||
    err.message.startsWith(`Variable "$${varName}" of non-null type `)
  );
}

function formatGraphQLErrors(
  errors: readonly GraphQLError[],
  formatError: ApolloServerPluginOptions["formatError"],
  includeStacktrace: boolean,
): {
  formattedErrors: GraphQLFormattedError[];
  httpStatus?: number;
  httpHeaders?: Map<string, string>;
} {
  let httpStatus: number | undefined;
  let httpHeaders: Map<string, string> | undefined;

  const formattedErrors = errors.map(err => {
    const rawJson = err.toJSON();
    const extensions = rawJson.extensions ? { ...rawJson.extensions } : {};

    if (extensions.code === undefined) {
      extensions.code = isBadUserInputGraphQLError(err)
        ? "BAD_USER_INPUT"
        : "INTERNAL_SERVER_ERROR";
    }

    if (includeStacktrace && extensions.stacktrace === undefined) {
      const stack = err.originalError?.stack ?? err.stack;
      if (typeof stack === "string") {
        extensions.stacktrace = stack.split("\n");
      }
    }

    if (extensions.http && typeof extensions.http === "object") {
      const httpExt = extensions.http as { status?: number; headers?: Iterable<[string, string]> };
      if (typeof httpExt.status === "number") {
        httpStatus = httpExt.status;
      }
      if (httpExt.headers) {
        if (!httpHeaders) {
          httpHeaders = new Map<string, string>();
        }
        for (const [k, v] of httpExt.headers) {
          httpHeaders.set(k, v);
        }
      }
      delete extensions.http;
    }

    const formatted: GraphQLFormattedError = {
      ...rawJson,
      extensions,
    };

    return formatError ? formatError(formatted, err) : formatted;
  });

  return { formattedErrors, httpStatus, httpHeaders };
}

/**
 * Creates an Apollo Server (v4 / v5) plugin that executes GraphQL operations
 * using TypeGraphQL's compiled query execution engine via `responseForOperation`.
 *
 * Automatically falls back to Apollo Server's default pipeline for incremental
 * delivery (`@defer` / `@stream`) or unresolved operations.
 *
 * Trade-off: because Apollo Server skips its default execution phase when
 * `responseForOperation` returns a response, per-field hooks (`executionDidStart`,
 * `willResolveField`), `didEncounterErrors`, and server-level `formatError` /
 * `rootValue` / `fieldResolver` are bypassed. Use the plugin options (`formatError`,
 * `onErrors`, `rootValue`, `includeStacktraceInErrorResponses`) when needed.
 */
export function createApolloServerPlugin(options: ApolloServerPluginOptions = {}) {
  let currentSchema: GraphQLSchema | undefined;
  const {
    formatError,
    onErrors,
    rootValue,
    includeStacktraceInErrorResponses = false,
    status400ForVariableCoercionErrors = true,
  } = options;
  const hasRootValueFn = typeof rootValue === "function";

  const buildErrorResponse = (result: ExecutionResult): any => {
    const isVariableCoercionError = result.data === undefined;
    const { formattedErrors, httpStatus, httpHeaders } = formatGraphQLErrors(
      result.errors!,
      formatError,
      includeStacktraceInErrorResponses,
    );

    let finalStatus = httpStatus;
    if (status400ForVariableCoercionErrors && isVariableCoercionError && !finalStatus) {
      finalStatus = 400;
    }

    return {
      http: {
        status: finalStatus,
        headers: httpHeaders ?? EMPTY_HEADERS,
      },
      body: {
        kind: "single",
        singleResult: {
          ...(result.data !== undefined ? { data: result.data } : {}),
          errors: formattedErrors,
        },
      },
    };
  };

  const toApolloResponse = (requestContext: any, result: ExecutionResult): any => {
    if (!result.errors || result.errors.length === 0) {
      return {
        http: EMPTY_HTTP_HEAD,
        body: {
          kind: "single",
          singleResult: result,
        },
      };
    }

    // eslint-disable-next-line no-param-reassign
    requestContext.errors = result.errors;

    if (onErrors) {
      const hookResult = onErrors(result.errors, requestContext);
      if (isPromiseLike(hookResult)) {
        return hookResult.then(() => buildErrorResponse(result));
      }
    }

    return buildErrorResponse(result);
  };

  const requestListener = {
    responseForOperation(requestContext: any): Promise<any> {
      const schema = requestContext.schema ?? currentSchema;
      const { document, operation, operationName, contextValue, request } = requestContext;

      if (!schema || !document || !operation) {
        return null as any;
      }

      // Let Apollo Server handle @defer / @stream incremental delivery
      if (hasIncrementalDirectives(document)) {
        return null as any;
      }

      // Only handle standard query / mutation operations
      if (
        operation.kind !== Kind.OPERATION_DEFINITION ||
        (operation.operation !== "query" && operation.operation !== "mutation")
      ) {
        return null as any;
      }

      const resolvedRootValue = hasRootValueFn
        ? (rootValue as (doc: DocumentNode) => unknown)(document)
        : rootValue;

      const resultOrPromise = executeCompiledDirect(
        schema,
        document,
        resolvedRootValue,
        contextValue,
        request?.variables,
        operationName,
      );

      if (isPromiseLike(resultOrPromise)) {
        return resultOrPromise.then(result => toApolloResponse(requestContext, result));
      }

      return toApolloResponse(requestContext, resultOrPromise);
    },
  };

  const cachedRequestListenerPromise = Promise.resolve(requestListener);

  return {
    async serverWillStart(service: any) {
      currentSchema = service.schema;
      return {
        schemaDidLoadOrUpdate(schemaContext: any) {
          currentSchema = schemaContext.apiSchema;
        },
      };
    },
    requestDidStart() {
      return cachedRequestListenerPromise;
    },
  };
}
