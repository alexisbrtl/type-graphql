import { type GraphQLFieldResolver } from "graphql";
import { AuthMiddleware, IS_TRUSTED_MIDDLEWARE } from "@/helpers/auth-middleware";
import { compileTargetConverter } from "@/helpers/types";
import {
  type BaseResolverMetadata,
  type FieldMetadata,
  type FieldResolverMetadata,
} from "@/metadata/definitions";
import { BuildContext } from "@/schema/build-context";
import { type ResolverData } from "@/typings";
import { type MiddlewareFn } from "@/typings/middleware";
import { type IOCContainer } from "@/utils/container";
import { isPromiseLike } from "@/utils/isPromiseLike";
import { applyAuthChecker, compileMiddlewareChain, compileParamsInvoker } from "./helpers";

export const TYPE_GRAPHQL_RESOLVER_META = Symbol("TypeGraphQLResolverMeta");

export const TYPE_GRAPHQL_SIMPLE_RESOLVE_TYPE = Symbol("TypeGraphQLSimpleResolveType");

export interface CompiledResolverMeta {
  kind: "basic" | "handler" | "internal";
  fieldName?: string;
  isGetter?: boolean;
  hasMiddlewares: boolean;
  needsInfo: boolean;
  needsArgs: boolean;
  rootTarget?: Function;
  rootConverter?: (data: any) => any;
  directRootInvoke?: (convertedRoot: any) => any;
  directRootArgInvoke?: (convertedRoot: any, argValue: any) => any;
  directArgName?: string;
}

function getPropertyDescriptorInChain(
  proto: any,
  propertyName: string,
): PropertyDescriptor | undefined {
  let current = proto;
  while (current && current !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(current, propertyName);
    if (desc !== undefined) {
      return desc;
    }
    current = Object.getPrototypeOf(current);
  }
  return undefined;
}

function attachMeta(
  resolver: GraphQLFieldResolver<any, any, any>,
  meta: CompiledResolverMeta,
): GraphQLFieldResolver<any, any, any> {
  // eslint-disable-next-line no-param-reassign
  (resolver as any)[TYPE_GRAPHQL_RESOLVER_META] = meta;
  return resolver;
}

export function createHandlerResolver(
  resolverMetadata: BaseResolverMetadata,
): GraphQLFieldResolver<any, any, any> {
  const {
    validate: globalValidate,
    validateFn,
    authChecker,
    authMode,
    globalMiddlewares,
    container,
    inputTypesMap,
    argumentTypesMap,
    compiledInputConverters,
  } = BuildContext;
  const middlewares = globalMiddlewares.concat(resolverMetadata.middlewares!);
  applyAuthChecker(middlewares, authChecker, container, authMode, resolverMetadata.roles);

  const middlewareChain = compileMiddlewareChain(container, middlewares);
  const invoker = compileParamsInvoker(
    resolverMetadata.params!,
    globalValidate,
    validateFn,
    inputTypesMap,
    argumentTypesMap,
    compiledInputConverters,
  );
  const { target, methodName } = resolverMetadata;
  const { invoke, needsResolverData } = invoker;

  if (container.isDefaultContainer) {
    let cachedInstance: any;
    let cachedMethod: Function | undefined;

    if (middlewareChain === undefined) {
      if (!needsResolverData) {
        if (invoker.paramCount === 0) {
          return attachMeta(
            () => {
              if (cachedInstance === undefined) {
                cachedInstance = container.getDefaultInstance(target);
                cachedMethod = cachedInstance[methodName];
              }
              return cachedMethod!.call(cachedInstance);
            },
            {
              kind: "handler",
              hasMiddlewares: false,
              needsInfo: false,
              needsArgs: false,
            },
          );
        }

        if (invoker.syncSingleExtractor !== undefined) {
          const e0 = invoker.syncSingleExtractor;
          const directRootInvoke = invoker.isSingleRootParam
            ? (convertedRoot: any) => {
                if (cachedInstance === undefined) {
                  cachedInstance = container.getDefaultInstance(target);
                  cachedMethod = cachedInstance[methodName];
                }
                return cachedMethod!.call(cachedInstance, convertedRoot);
              }
            : undefined;
          return attachMeta(
            (root, args, context, info) => {
              if (cachedInstance === undefined) {
                cachedInstance = container.getDefaultInstance(target);
                cachedMethod = cachedInstance[methodName];
              }
              return cachedMethod!.call(cachedInstance, e0(root, args, context, info, undefined));
            },
            {
              kind: "handler",
              hasMiddlewares: false,
              needsInfo: invoker.needsInfo,
              needsArgs: invoker.needsArgs,
              rootTarget: invoker.rootTarget,
              rootConverter: invoker.rootConverter,
              directRootInvoke,
            },
          );
        }

        if (invoker.syncTwoExtractors !== undefined) {
          const [e0, e1] = invoker.syncTwoExtractors;
          const directRootArgInvoke =
            invoker.directRootSimpleArgName !== undefined
              ? (convertedRoot: any, argValue: any) => {
                  if (cachedInstance === undefined) {
                    cachedInstance = container.getDefaultInstance(target);
                    cachedMethod = cachedInstance[methodName];
                  }
                  return cachedMethod!.call(cachedInstance, convertedRoot, argValue);
                }
              : undefined;
          return attachMeta(
            (root, args, context, info) => {
              if (cachedInstance === undefined) {
                cachedInstance = container.getDefaultInstance(target);
                cachedMethod = cachedInstance[methodName];
              }
              return cachedMethod!.call(
                cachedInstance,
                e0(root, args, context, info, undefined),
                e1(root, args, context, info, undefined),
              );
            },
            {
              kind: "handler",
              hasMiddlewares: false,
              needsInfo: invoker.needsInfo,
              needsArgs: invoker.needsArgs,
              rootTarget: invoker.rootTarget,
              rootConverter: invoker.rootConverter,
              directRootArgInvoke,
              directArgName: invoker.directRootSimpleArgName,
            },
          );
        }

        return attachMeta(
          (root, args, context, info) => {
            if (cachedInstance === undefined) {
              cachedInstance = container.getDefaultInstance(target);
              cachedMethod = cachedInstance[methodName];
            }
            return invoke(cachedInstance, cachedMethod!, root, args, context, info, undefined);
          },
          {
            kind: "handler",
            hasMiddlewares: false,
            needsInfo: invoker.needsInfo,
            needsArgs: invoker.needsArgs,
            rootTarget: invoker.rootTarget,
            rootConverter: invoker.rootConverter,
          },
        );
      }

      return attachMeta(
        (root, args, context, info) => {
          if (cachedInstance === undefined) {
            cachedInstance = container.getDefaultInstance(target);
            cachedMethod = cachedInstance[methodName];
          }
          const resolverData: ResolverData<any> = { root, args, context, info };
          return invoke(cachedInstance, cachedMethod!, root, args, context, info, resolverData);
        },
        {
          kind: "handler",
          hasMiddlewares: false,
          needsInfo: true,
          needsArgs: true,
        },
      );
    }

    return attachMeta(
      (root, args, context, info) => {
        if (cachedInstance === undefined) {
          cachedInstance = container.getDefaultInstance(target);
          cachedMethod = cachedInstance[methodName];
        }
        const resolverData: ResolverData<any> = { root, args, context, info };
        return middlewareChain(resolverData, () =>
          invoke(cachedInstance, cachedMethod!, root, args, context, info, resolverData),
        );
      },
      {
        kind: "handler",
        hasMiddlewares: true,
        needsInfo: true,
        needsArgs: true,
      },
    );
  }

  // Custom IOC container path
  if (middlewareChain === undefined) {
    return attachMeta(
      (root, args, context, info) => {
        const resolverData: ResolverData<any> = { root, args, context, info };
        const targetInstanceOrPromise: Promise<any> | any = container.getInstance(
          target,
          resolverData,
        );
        if (isPromiseLike(targetInstanceOrPromise)) {
          return targetInstanceOrPromise.then(targetInstance =>
            invoke(
              targetInstance,
              targetInstance[methodName],
              root,
              args,
              context,
              info,
              resolverData,
            ),
          );
        }
        return invoke(
          targetInstanceOrPromise,
          targetInstanceOrPromise[methodName],
          root,
          args,
          context,
          info,
          resolverData,
        );
      },
      {
        kind: "handler",
        hasMiddlewares: false,
        needsInfo: true,
        needsArgs: true,
      },
    );
  }

  return attachMeta(
    (root, args, context, info) => {
      const resolverData: ResolverData<any> = { root, args, context, info };
      const targetInstanceOrPromise: Promise<any> | any = container.getInstance(
        target,
        resolverData,
      );
      if (isPromiseLike(targetInstanceOrPromise)) {
        return targetInstanceOrPromise.then(targetInstance =>
          middlewareChain(resolverData, () =>
            invoke(
              targetInstance,
              targetInstance[methodName],
              root,
              args,
              context,
              info,
              resolverData,
            ),
          ),
        );
      }
      return middlewareChain(resolverData, () =>
        invoke(
          targetInstanceOrPromise,
          targetInstanceOrPromise[methodName],
          root,
          args,
          context,
          info,
          resolverData,
        ),
      );
    },
    {
      kind: "handler",
      hasMiddlewares: true,
      needsInfo: true,
      needsArgs: true,
    },
  );
}

export function createAdvancedFieldResolver(
  fieldResolverMetadata: FieldResolverMetadata,
): GraphQLFieldResolver<any, any, any> {
  if (fieldResolverMetadata.kind === "external") {
    return createHandlerResolver(fieldResolverMetadata);
  }

  const targetType = fieldResolverMetadata.getObjectType!();
  const {
    validate: globalValidate,
    validateFn,
    authChecker,
    authMode,
    globalMiddlewares,
    container,
    inputTypesMap,
    argumentTypesMap,
    compiledInputConverters,
  } = BuildContext;
  const middlewares = globalMiddlewares.concat(fieldResolverMetadata.middlewares!);
  applyAuthChecker(middlewares, authChecker, container, authMode, fieldResolverMetadata.roles);

  const middlewareChain = compileMiddlewareChain(container, middlewares);
  const { methodName } = fieldResolverMetadata;
  const descriptor = getPropertyDescriptorInChain(targetType.prototype, methodName);
  const isGetter = descriptor !== undefined && typeof descriptor.get === "function";
  const convertRoot = compileTargetConverter(targetType);

  if (isGetter) {
    if (middlewareChain === undefined) {
      return attachMeta(root => convertRoot(root)[methodName], {
        kind: "internal",
        fieldName: methodName,
        isGetter: true,
        hasMiddlewares: false,
        needsInfo: false,
        needsArgs: false,
        rootTarget: targetType,
        rootConverter: convertRoot,
      });
    }

    return attachMeta(
      (root, args, context, info) => {
        const resolverData: ResolverData<any> = { root, args, context, info };
        const targetInstance: any = convertRoot(root);
        return middlewareChain(resolverData, () => targetInstance[methodName]);
      },
      {
        kind: "internal",
        hasMiddlewares: true,
        needsInfo: true,
        needsArgs: true,
      },
    );
  }

  const invoker = compileParamsInvoker(
    fieldResolverMetadata.params!,
    globalValidate,
    validateFn,
    inputTypesMap,
    argumentTypesMap,
    compiledInputConverters,
  );
  const { invoke, needsResolverData } = invoker;

  if (middlewareChain === undefined) {
    if (!needsResolverData) {
      const canShareConvertedRoot =
        !invoker.hasOtherRootUsage &&
        (invoker.rootTarget === undefined || invoker.rootTarget === targetType);
      const directRootInvoke =
        invoker.paramCount === 0
          ? (targetInstance: any) => {
              const handlerOrGetterValue = targetInstance[methodName];
              if (typeof handlerOrGetterValue !== "function") {
                return handlerOrGetterValue;
              }
              return handlerOrGetterValue.call(targetInstance);
            }
          : undefined;
      return attachMeta(
        (root, args, context, info) => {
          const targetInstance: any = convertRoot(root);
          const handlerOrGetterValue = targetInstance[methodName];
          if (typeof handlerOrGetterValue !== "function") {
            return handlerOrGetterValue;
          }
          return invoke(targetInstance, handlerOrGetterValue, root, args, context, info, undefined);
        },
        {
          kind: "internal",
          hasMiddlewares: false,
          needsInfo: invoker.needsInfo,
          needsArgs: invoker.needsArgs,
          rootTarget: canShareConvertedRoot ? targetType : undefined,
          rootConverter: canShareConvertedRoot ? convertRoot : undefined,
          directRootInvoke,
        },
      );
    }

    return attachMeta(
      (root, args, context, info) => {
        const resolverData: ResolverData<any> = { root, args, context, info };
        const targetInstance: any = convertRoot(root);
        const handlerOrGetterValue = targetInstance[methodName];
        if (typeof handlerOrGetterValue !== "function") {
          return handlerOrGetterValue;
        }
        return invoke(
          targetInstance,
          handlerOrGetterValue,
          root,
          args,
          context,
          info,
          resolverData,
        );
      },
      {
        kind: "internal",
        hasMiddlewares: false,
        needsInfo: true,
        needsArgs: true,
      },
    );
  }

  return attachMeta(
    (root, args, context, info) => {
      const resolverData: ResolverData<any> = { root, args, context, info };
      const targetInstance: any = convertRoot(root);
      return middlewareChain(resolverData, () => {
        const handlerOrGetterValue = targetInstance[methodName];
        if (typeof handlerOrGetterValue !== "function") {
          return handlerOrGetterValue;
        }
        return invoke(
          targetInstance,
          handlerOrGetterValue,
          root,
          args,
          context,
          info,
          resolverData,
        );
      });
    },
    {
      kind: "internal",
      hasMiddlewares: true,
      needsInfo: true,
      needsArgs: true,
    },
  );
}

export function createBasicFieldResolver(
  fieldMetadata: FieldMetadata,
): GraphQLFieldResolver<any, any, any> {
  const { authChecker, authMode, globalMiddlewares, container } = BuildContext;
  const middlewares = globalMiddlewares.concat(fieldMetadata.middlewares!);
  applyAuthChecker(middlewares, authChecker, container, authMode, fieldMetadata.roles);

  const fieldName = fieldMetadata.name;

  if (middlewares.length === 0) {
    return attachMeta(root => root[fieldName], {
      kind: "basic",
      fieldName,
      hasMiddlewares: false,
      needsInfo: false,
      needsArgs: false,
    });
  }

  // Fast specialized paths for single middleware on basic fields (very common: single global middleware or @Authorized)
  if (middlewares.length === 1) {
    const mw0 = middlewares[0];
    if ((mw0 as any)[IS_TRUSTED_MIDDLEWARE]) {
      const trustedFn = mw0 as MiddlewareFn<any>;
      return attachMeta(
        (root, args, context, info) =>
          trustedFn({ root, args, context, info }, () => root[fieldName]),
        {
          kind: "basic",
          fieldName,
          hasMiddlewares: true,
          needsInfo: true,
          needsArgs: true,
        },
      );
    }
    if (mw0.prototype === undefined) {
      const fn0 = mw0 as MiddlewareFn<any>;
      return attachMeta(
        (root, args, context, info) => {
          const resolverData: ResolverData<any> = { root, args, context, info };
          let nextCalled = false;
          let nextResult: any;
          const result = fn0(resolverData, () => {
            if (nextCalled) {
              throw new Error("next() called multiple times");
            }
            nextCalled = true;
            const val = root[fieldName];
            if (isPromiseLike(val)) {
              return val.then(v => {
                nextResult = v;
                return v;
              });
            }
            nextResult = val;
            return val;
          });
          if (isPromiseLike(result)) {
            return result.then(val => (val !== undefined ? val : nextResult));
          }
          return result !== undefined ? result : nextResult;
        },
        {
          kind: "basic",
          fieldName,
          hasMiddlewares: true,
          needsInfo: true,
          needsArgs: true,
        },
      );
    }
  }

  const middlewareChain = compileMiddlewareChain(container, middlewares)!;
  return attachMeta(
    (root, args, context, info) => {
      const resolverData: ResolverData<any> = { root, args, context, info };
      return middlewareChain(resolverData, () => root[fieldName]);
    },
    {
      kind: "basic",
      fieldName,
      hasMiddlewares: true,
      needsInfo: true,
      needsArgs: true,
    },
  );
}

export function wrapResolverWithAuthChecker(
  resolver: GraphQLFieldResolver<any, any>,
  container: IOCContainer,
  roles: any[] | undefined,
): GraphQLFieldResolver<any, any> {
  const { authChecker, authMode } = BuildContext;
  if (!authChecker || !roles) {
    return resolver;
  }

  const authMiddleware = AuthMiddleware(authChecker, container, authMode, roles);
  return (root, args, context, info) => {
    const resolverData: ResolverData<any> = { root, args, context, info };
    return authMiddleware(resolverData, () => resolver(root, args, context, info) as any);
  };
}
