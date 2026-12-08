import { type GraphQLFieldResolver } from "graphql";
import { AuthMiddleware } from "@/helpers/auth-middleware";
import { compileTargetConverter } from "@/helpers/types";
import {
  type BaseResolverMetadata,
  type FieldMetadata,
  type FieldResolverMetadata,
} from "@/metadata/definitions";
import { BuildContext } from "@/schema/build-context";
import { type ResolverData } from "@/typings";
import { type IOCContainer } from "@/utils/container";
import { isPromiseLike } from "@/utils/isPromiseLike";
import { compileParamsInvoker } from "./helpers";
import {
  applyAuthChecker,
  compileBasicFieldMiddlewareResolver,
  compileMiddlewareChain,
} from "./middleware-chain";
import { type RootConversion, attachResolverPlan } from "./resolver-plan";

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
    const initTarget = () => {
      cachedInstance = container.getDefaultInstance(target);
      cachedMethod = cachedInstance[methodName];
    };

    if (middlewareChain === undefined) {
      if (!needsResolverData) {
        if (invoker.paramCount === 0) {
          return attachResolverPlan(
            () => {
              if (cachedInstance === undefined) {
                initTarget();
              }
              return cachedMethod!.call(cachedInstance);
            },
            {
              strategy: "handler",
              hasMiddlewares: false,
              needsInfo: false,
              needsArgs: false,
            },
          );
        }

        if (invoker.syncSingleExtractor !== undefined) {
          const e0 = invoker.syncSingleExtractor;
          const resolver: GraphQLFieldResolver<any, any, any> = (root, args, context, info) => {
            if (cachedInstance === undefined) {
              initTarget();
            }
            return cachedMethod!.call(cachedInstance, e0(root, args, context, info, undefined));
          };
          if (invoker.isSingleRootParam && invoker.rootConversion !== undefined) {
            return attachResolverPlan(resolver, {
              strategy: "direct-root",
              rootConversion: invoker.rootConversion,
              invoke: (convertedRoot: any) => {
                if (cachedInstance === undefined) {
                  initTarget();
                }
                return cachedMethod!.call(cachedInstance, convertedRoot);
              },
            });
          }
          return attachResolverPlan(resolver, {
            strategy: "handler",
            hasMiddlewares: false,
            needsInfo: invoker.needsInfo,
            needsArgs: invoker.needsArgs,
            rootConversion: invoker.rootConversion,
          });
        }

        if (invoker.syncTwoExtractors !== undefined) {
          const [e0, e1] = invoker.syncTwoExtractors;
          const resolver: GraphQLFieldResolver<any, any, any> = (root, args, context, info) => {
            if (cachedInstance === undefined) {
              initTarget();
            }
            return cachedMethod!.call(
              cachedInstance,
              e0(root, args, context, info, undefined),
              e1(root, args, context, info, undefined),
            );
          };
          if (
            invoker.directRootSimpleArgName !== undefined &&
            invoker.rootConversion !== undefined
          ) {
            return attachResolverPlan(resolver, {
              strategy: "direct-root-arg",
              rootConversion: invoker.rootConversion,
              argName: invoker.directRootSimpleArgName,
              invoke: (convertedRoot: any, argValue: any) => {
                if (cachedInstance === undefined) {
                  initTarget();
                }
                return cachedMethod!.call(cachedInstance, convertedRoot, argValue);
              },
            });
          }
          return attachResolverPlan(resolver, {
            strategy: "handler",
            hasMiddlewares: false,
            needsInfo: invoker.needsInfo,
            needsArgs: invoker.needsArgs,
            rootConversion: invoker.rootConversion,
          });
        }

        return attachResolverPlan(
          (root, args, context, info) => {
            if (cachedInstance === undefined) {
              initTarget();
            }
            return invoke(cachedInstance, cachedMethod!, root, args, context, info, undefined);
          },
          {
            strategy: "handler",
            hasMiddlewares: false,
            needsInfo: invoker.needsInfo,
            needsArgs: invoker.needsArgs,
            rootConversion: invoker.rootConversion,
          },
        );
      }

      return attachResolverPlan(
        (root, args, context, info) => {
          if (cachedInstance === undefined) {
            initTarget();
          }
          const resolverData: ResolverData<any> = { root, args, context, info };
          return invoke(cachedInstance, cachedMethod!, root, args, context, info, resolverData);
        },
        {
          strategy: "handler",
          hasMiddlewares: false,
          needsInfo: true,
          needsArgs: true,
        },
      );
    }

    return attachResolverPlan(
      (root, args, context, info) => {
        if (cachedInstance === undefined) {
          initTarget();
        }
        const resolverData: ResolverData<any> = { root, args, context, info };
        return middlewareChain(resolverData, () =>
          invoke(cachedInstance, cachedMethod!, root, args, context, info, resolverData),
        );
      },
      {
        strategy: "handler",
        hasMiddlewares: true,
        needsInfo: true,
        needsArgs: true,
      },
    );
  }

  // Custom IOC container path
  if (middlewareChain === undefined) {
    return attachResolverPlan(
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
        strategy: "handler",
        hasMiddlewares: false,
        needsInfo: true,
        needsArgs: true,
      },
    );
  }

  return attachResolverPlan(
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
      strategy: "handler",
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
  const rootConversion: RootConversion = { target: targetType, convert: convertRoot };

  if (isGetter) {
    if (middlewareChain === undefined) {
      return attachResolverPlan(root => convertRoot(root)[methodName], {
        strategy: "internal-getter",
        fieldName: methodName,
        rootConversion,
      });
    }

    return attachResolverPlan(
      (root, args, context, info) => {
        const resolverData: ResolverData<any> = { root, args, context, info };
        const targetInstance: any = convertRoot(root);
        return middlewareChain(resolverData, () => targetInstance[methodName]);
      },
      {
        strategy: "handler",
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
        (invoker.rootConversion === undefined || invoker.rootConversion.target === targetType);

      const resolver: GraphQLFieldResolver<any, any, any> = (root, args, context, info) => {
        const targetInstance: any = convertRoot(root);
        const handlerOrGetterValue = targetInstance[methodName];
        if (typeof handlerOrGetterValue !== "function") {
          return handlerOrGetterValue;
        }
        return invoke(targetInstance, handlerOrGetterValue, root, args, context, info, undefined);
      };

      if (canShareConvertedRoot && invoker.paramCount === 0) {
        return attachResolverPlan(resolver, {
          strategy: "direct-root",
          rootConversion,
          invoke: (targetInstance: any) => {
            const handlerOrGetterValue = targetInstance[methodName];
            if (typeof handlerOrGetterValue !== "function") {
              return handlerOrGetterValue;
            }
            return handlerOrGetterValue.call(targetInstance);
          },
        });
      }

      return attachResolverPlan(resolver, {
        strategy: "handler",
        hasMiddlewares: false,
        needsInfo: invoker.needsInfo,
        needsArgs: invoker.needsArgs,
        rootConversion: canShareConvertedRoot ? rootConversion : undefined,
      });
    }

    return attachResolverPlan(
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
        strategy: "handler",
        hasMiddlewares: false,
        needsInfo: true,
        needsArgs: true,
      },
    );
  }

  return attachResolverPlan(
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
      strategy: "handler",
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
    return attachResolverPlan(root => root[fieldName], {
      strategy: "basic-property",
      fieldName,
    });
  }

  return attachResolverPlan(
    compileBasicFieldMiddlewareResolver(container, middlewares, fieldName),
    {
      strategy: "handler",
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
