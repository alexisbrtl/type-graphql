import { type GraphQLFieldResolver } from "graphql";
import { AuthMiddleware, IS_TRUSTED_MIDDLEWARE } from "@/helpers/auth-middleware";
import { type AuthChecker, type AuthMode, type ResolverData } from "@/typings";
import { type Middleware, type MiddlewareClass, type MiddlewareFn } from "@/typings/middleware";
import { type IOCContainer } from "@/utils/container";
import { isPromiseLike } from "@/utils/isPromiseLike";

export type CompiledMiddlewareChain = (
  resolverData: ResolverData<any>,
  resolverHandlerFunction: () => any,
) => any;

export function applyAuthChecker(
  middlewares: Array<Middleware<any>>,
  authChecker: AuthChecker<any, any> | undefined,
  container: IOCContainer,
  authMode: AuthMode,
  roles: any[] | undefined,
): void {
  if (authChecker && roles) {
    middlewares.unshift(AuthMiddleware(authChecker, container, authMode, roles));
  }
}

/**
 * Lightweight Promise-compatible thenable returned by `next()` on synchronous completions.
 * Avoids allocating a full V8 JSPromise on the `return next()` fast path (unwrapped by identity
 * check in the guarded step runner), while supporting `.then()`, `.catch()`, `.finally()`, and
 * `await next()` transparently.
 */
class SyncNext {
  readonly value: any;

  constructor(value: any) {
    this.value = value;
  }

  then(onFulfilled?: any, onRejected?: any): Promise<any> {
    return Promise.resolve(this.value).then(onFulfilled, onRejected);
  }

  catch(onRejected?: any): Promise<any> {
    return Promise.resolve(this.value).catch(onRejected);
  }

  finally(onFinally?: any): Promise<any> {
    return Promise.resolve(this.value).finally(onFinally);
  }
}

/**
 * Zero-extra-closure runners for a single chain step (function vs class middleware),
 * kept monomorphic for V8 while enforcing TypeGraphQL's `next()` double-call guard
 * and sync-first fallback semantics.
 */
function runGuardedFnStep(
  mwFn: MiddlewareFn<any>,
  resolverData: ResolverData<any>,
  inner: CompiledMiddlewareChain,
  finalHandler: () => any,
): any {
  let nextCalled = false;
  let nextResult: any;
  let syncNext: SyncNext | undefined;
  const next = (): Promise<any> => {
    if (nextCalled) {
      throw new Error("next() called multiple times");
    }
    nextCalled = true;
    let innerRes: any;
    try {
      innerRes = inner(resolverData, finalHandler);
    } catch (err) {
      return Promise.reject(err);
    }
    if (isPromiseLike(innerRes)) {
      const p = innerRes instanceof Promise ? innerRes : Promise.resolve(innerRes);
      return p.then(val => {
        nextResult = val;
        return val;
      });
    }
    nextResult = innerRes;
    syncNext = new SyncNext(innerRes);
    return syncNext as unknown as Promise<any>;
  };
  const result: any = mwFn(resolverData, next);
  if (result === syncNext && syncNext !== undefined) {
    return nextResult;
  }
  if (isPromiseLike(result)) {
    return result.then(val => (val !== undefined ? val : nextResult));
  }
  return result !== undefined ? result : nextResult;
}

function runGuardedClassStep(
  instance: any,
  resolverData: ResolverData<any>,
  inner: CompiledMiddlewareChain,
  finalHandler: () => any,
): any {
  let nextCalled = false;
  let nextResult: any;
  let syncNext: SyncNext | undefined;
  const next = (): Promise<any> => {
    if (nextCalled) {
      throw new Error("next() called multiple times");
    }
    nextCalled = true;
    let innerRes: any;
    try {
      innerRes = inner(resolverData, finalHandler);
    } catch (err) {
      return Promise.reject(err);
    }
    if (isPromiseLike(innerRes)) {
      const p = innerRes instanceof Promise ? innerRes : Promise.resolve(innerRes);
      return p.then(val => {
        nextResult = val;
        return val;
      });
    }
    nextResult = innerRes;
    syncNext = new SyncNext(innerRes);
    return syncNext as unknown as Promise<any>;
  };
  const result = instance.use(resolverData, next);
  if (result === syncNext && syncNext !== undefined) {
    return nextResult;
  }
  if (isPromiseLike(result)) {
    return result.then(val => (val !== undefined ? val : nextResult));
  }
  return result !== undefined ? result : nextResult;
}

/**
 * Zero-extra-closure runner for a single function middleware wrapping a basic property read.
 */
function runGuardedBasicField(
  fn: MiddlewareFn<any>,
  root: any,
  args: any,
  context: any,
  info: any,
  fieldName: string,
): any {
  const resolverData: ResolverData<any> = { root, args, context, info };
  let nextCalled = false;
  let nextResult: any;
  let syncNext: SyncNext | undefined;
  const result: any = fn(resolverData, () => {
    if (nextCalled) {
      throw new Error("next() called multiple times");
    }
    nextCalled = true;
    let val: any;
    try {
      val = root[fieldName];
    } catch (err) {
      return Promise.reject(err);
    }
    if (isPromiseLike(val)) {
      const p = val instanceof Promise ? val : Promise.resolve(val);
      return p.then(v => {
        nextResult = v;
        return v;
      });
    }
    nextResult = val;
    syncNext = new SyncNext(val);
    return syncNext as unknown as Promise<any>;
  });
  if (result === syncNext && syncNext !== undefined) {
    return nextResult;
  }
  if (isPromiseLike(result)) {
    return result.then(val => (val !== undefined ? val : nextResult));
  }
  return result !== undefined ? result : nextResult;
}

function wrapSingleMiddleware(
  container: IOCContainer,
  middleware: Middleware<any>,
  inner: CompiledMiddlewareChain,
): CompiledMiddlewareChain {
  // Fast path for internal trusted middlewares (e.g. AuthMiddleware)
  if ((middleware as any)[IS_TRUSTED_MIDDLEWARE]) {
    const trustedFn = middleware as MiddlewareFn<any>;
    return (resolverData, finalHandler) =>
      trustedFn(resolverData, () => inner(resolverData, finalHandler));
  }

  // Class middleware (detected once at schema build time)
  if (middleware.prototype !== undefined) {
    const MiddlewareCls = middleware as MiddlewareClass<any>;
    if (container.isDefaultContainer) {
      let cachedInstance: any;
      return (resolverData, finalHandler) => {
        if (cachedInstance === undefined) {
          cachedInstance = container.getDefaultInstance(MiddlewareCls);
        }
        return runGuardedClassStep(cachedInstance, resolverData, inner, finalHandler);
      };
    }

    return (resolverData, finalHandler) => {
      const instanceOrPromise = container.getInstance(MiddlewareCls, resolverData);
      if (isPromiseLike(instanceOrPromise)) {
        return instanceOrPromise.then(instance =>
          runGuardedClassStep(instance, resolverData, inner, finalHandler),
        );
      }
      return runGuardedClassStep(instanceOrPromise, resolverData, inner, finalHandler);
    };
  }

  // Function middleware
  const middlewareFn = middleware as MiddlewareFn<any>;
  return (resolverData, finalHandler) =>
    runGuardedFnStep(middlewareFn, resolverData, inner, finalHandler);
}

const terminalChain: CompiledMiddlewareChain = (_resolverData, finalHandler) => finalHandler();

export function compileMiddlewareChain(
  container: IOCContainer,
  middlewares: Array<Middleware<any>>,
): CompiledMiddlewareChain | undefined {
  if (middlewares.length === 0) {
    return undefined;
  }

  let chain: CompiledMiddlewareChain = terminalChain;
  for (let i = middlewares.length - 1; i >= 0; i -= 1) {
    chain = wrapSingleMiddleware(container, middlewares[i], chain);
  }
  return chain;
}

/**
 * Compiles a GraphQL field resolver for a basic property field with one or more middlewares,
 * keeping specialized single-middleware fast paths while sharing middleware semantics.
 */
export function compileBasicFieldMiddlewareResolver(
  container: IOCContainer,
  middlewares: Array<Middleware<any>>,
  fieldName: string,
): GraphQLFieldResolver<any, any, any> {
  if (middlewares.length === 1) {
    const mw0 = middlewares[0];
    if ((mw0 as any)[IS_TRUSTED_MIDDLEWARE]) {
      const trustedFn = mw0 as MiddlewareFn<any>;
      return (root, args, context, info) =>
        trustedFn({ root, args, context, info }, () => root[fieldName]);
    }
    if (mw0.prototype === undefined) {
      const fn0 = mw0 as MiddlewareFn<any>;
      return (root, args, context, info) =>
        runGuardedBasicField(fn0, root, args, context, info, fieldName);
    }
  }

  const middlewareChain = compileMiddlewareChain(container, middlewares)!;
  return (root, args, context, info) => {
    const resolverData: ResolverData<any> = { root, args, context, info };
    return middlewareChain(resolverData, () => root[fieldName]);
  };
}
