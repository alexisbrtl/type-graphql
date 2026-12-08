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
   */
  rootValue?: unknown | ((document: DocumentNode) => unknown);
  /**
   * Optional error formatter matching Apollo Server's `formatError` signature.
   */
  formatError?: (formattedError: GraphQLFormattedError, error: unknown) => GraphQLFormattedError;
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

function formatGraphQLErrors(
  errors: readonly GraphQLError[],
  formatError: ApolloServerPluginOptions["formatError"],
  isVariableCoercionError: boolean,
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
      extensions.code = isVariableCoercionError ? "BAD_USER_INPUT" : "INTERNAL_SERVER_ERROR";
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
 */
export function createApolloServerPlugin(options: ApolloServerPluginOptions = {}) {
  let currentSchema: GraphQLSchema | undefined;
  const { formatError, rootValue, status400ForVariableCoercionErrors = true } = options;
  const hasRootValueFn = typeof rootValue === "function";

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

    const isVariableCoercionError = result.data === undefined;
    // eslint-disable-next-line no-param-reassign
    requestContext.errors = result.errors;

    const { formattedErrors, httpStatus, httpHeaders } = formatGraphQLErrors(
      result.errors,
      formatError,
      isVariableCoercionError,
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
