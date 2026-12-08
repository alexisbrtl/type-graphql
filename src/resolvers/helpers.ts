import { GraphQLScalarType } from "graphql";
import { AuthMiddleware, IS_TRUSTED_MIDDLEWARE } from "@/helpers/auth-middleware";
import { compileTargetConverter, convertToType, isScalarOrSimpleTarget } from "@/helpers/types";
import { type ClassMetadata, type ParamMetadata } from "@/metadata/definitions";
import { type ValidateSettings } from "@/schema/build-context";
import {
  type AuthChecker,
  type AuthMode,
  type ClassType,
  type ResolverData,
  type ValidatorFn,
} from "@/typings";
import { type Middleware, type MiddlewareClass, type MiddlewareFn } from "@/typings/middleware";
import { type IOCContainer } from "@/utils/container";
import { isPromiseLike } from "@/utils/isPromiseLike";
import {
  compileArgsConverter,
  compileValueConverter,
  convertArgToInstance,
  convertArgsToInstance,
} from "./convert-args";
import { compileArgValidator, validateArg } from "./validate-arg";

type ParamExtractor = (
  root: any,
  args: any,
  context: any,
  info: any,
  resolverData: ResolverData<any> | undefined,
) => any;

export interface CompiledParamsInvoker {
  invoke: (
    targetInstance: any,
    method: Function,
    root: any,
    args: any,
    context: any,
    info: any,
    resolverData: ResolverData<any> | undefined,
  ) => any;
  paramCount: number;
  syncSingleExtractor?: ParamExtractor;
  syncTwoExtractors?: [ParamExtractor, ParamExtractor];
  needsResolverData: boolean;
  needsInfo: boolean;
  needsArgs: boolean;
  rootTarget?: Function;
  rootConverter?: (data: any) => any;
  isSingleRootParam?: boolean;
  directRootSimpleArgName?: string;
  hasOtherRootUsage?: boolean;
}

export function compileParamsInvoker(
  params: ParamMetadata[],
  globalValidate: ValidateSettings,
  globalValidateFn: ValidatorFn | undefined,
  inputTypesMap: Map<any, ClassMetadata>,
  argumentTypesMap: Map<any, ClassMetadata>,
  compiledInputConverters: Map<any, ((value: any) => any) | null>,
): CompiledParamsInvoker {
  if (params.length === 0) {
    return {
      invoke: (targetInstance, method) => method.call(targetInstance),
      paramCount: 0,
      needsResolverData: false,
      needsInfo: false,
      needsArgs: false,
    };
  }

  const sortedParams = [...params].sort((a, b) => a.index - b.index);
  let needsResolverData = false;
  let needsInfo = false;
  let needsArgs = false;
  let canBeAsync = false;
  let sharedRootTarget: Function | undefined;
  let sharedRootConverter: ((data: any) => any) | undefined;
  let hasOtherRootUsage = false;
  let isSingleRootParam = false;
  let simpleArgAt1: string | undefined;
  let rootAt0 = false;

  const extractors: ParamExtractor[] = sortedParams.map(paramInfo => {
    switch (paramInfo.kind) {
      case "args": {
        needsArgs = true;
        const argsTarget = paramInfo.getType() as ClassType;
        const converter = compileArgsConverter(
          argsTarget,
          inputTypesMap,
          argumentTypesMap,
          compiledInputConverters,
        );
        const validator = compileArgValidator(
          globalValidate,
          paramInfo.validateSettings,
          globalValidateFn,
          paramInfo.validateFn,
        );
        if (!validator) {
          return (_root, args) => converter(args);
        }
        canBeAsync = true;
        if (paramInfo.validateFn || globalValidateFn) {
          needsResolverData = true;
          needsInfo = true;
        }
        return (_root, args, _context, _info, resolverData) =>
          validator(converter(args), argsTarget, resolverData!);
      }

      case "arg": {
        needsArgs = true;
        const argName = paramInfo.name;
        const argTarget = paramInfo.getType();
        const converter = compileValueConverter(argTarget, inputTypesMap, compiledInputConverters);
        const validator = compileArgValidator(
          globalValidate,
          paramInfo.validateSettings,
          globalValidateFn,
          paramInfo.validateFn,
        );
        if (!converter && !validator) {
          if (paramInfo.index === 1) {
            simpleArgAt1 = argName;
          }
          return (_root, args) => args[argName];
        }
        if (converter && !validator) {
          return (_root, args) => converter(args[argName]);
        }
        canBeAsync = true;
        if (paramInfo.validateFn || globalValidateFn) {
          needsResolverData = true;
          needsInfo = true;
        }
        if (!converter) {
          return (_root, args, _context, _info, resolverData) =>
            validator!(args[argName], argTarget, resolverData!);
        }
        return (_root, args, _context, _info, resolverData) =>
          validator!(converter(args[argName]), argTarget, resolverData!);
      }

      case "context": {
        const { propertyName } = paramInfo;
        if (propertyName) {
          return (_root, _args, context) => context[propertyName];
        }
        return (_root, _args, context) => context;
      }

      case "root": {
        const { propertyName, getType } = paramInfo;
        if (!getType) {
          hasOtherRootUsage = true;
          if (propertyName) {
            return root => root[propertyName];
          }
          return root => root;
        }
        const rootTarget = getType();
        if (isScalarOrSimpleTarget(rootTarget) || rootTarget instanceof GraphQLScalarType) {
          hasOtherRootUsage = true;
          if (propertyName) {
            return root => root[propertyName];
          }
          return root => root;
        }
        const fastConvert = compileTargetConverter(rootTarget as Function);
        if (propertyName) {
          hasOtherRootUsage = true;
          return root => fastConvert(root[propertyName]);
        }
        if (sharedRootTarget === undefined) {
          sharedRootTarget = rootTarget as Function;
          sharedRootConverter = fastConvert;
        } else if (sharedRootTarget !== rootTarget) {
          hasOtherRootUsage = true;
        }
        if (paramInfo.index === 0) {
          rootAt0 = true;
        }
        return root => fastConvert(root);
      }

      case "info":
        needsInfo = true;
        return (_root, _args, _context, info) => info;

      case "custom": {
        needsResolverData = true;
        needsInfo = true;
        needsArgs = true;
        canBeAsync = true;
        const customResolver = paramInfo.resolver;
        if (paramInfo.options.arg) {
          const { arg } = paramInfo.options;
          const argName = arg.name;
          const argTarget = arg.getType();
          const converter = compileValueConverter(
            argTarget,
            inputTypesMap,
            compiledInputConverters,
          );
          const validator = compileArgValidator(
            globalValidate,
            arg.validateSettings,
            globalValidateFn,
            arg.validateFn,
          );
          if (!validator) {
            return (_root, _args, _context, _info, resolverData) => customResolver(resolverData!);
          }
          return (_root, args, _context, _info, resolverData) => {
            const rawVal = converter ? converter(args[argName]) : args[argName];
            const validated = validator(rawVal, argTarget, resolverData!);
            if (isPromiseLike(validated)) {
              return validated.then(() => customResolver(resolverData!));
            }
            return customResolver(resolverData!);
          };
        }
        return (_root, _args, _context, _info, resolverData) => customResolver(resolverData!);
      }

      default:
        return () => undefined;
    }
  });

  const count = extractors.length;
  const rootMeta =
    !hasOtherRootUsage && sharedRootTarget !== undefined
      ? { rootTarget: sharedRootTarget, rootConverter: sharedRootConverter }
      : { hasOtherRootUsage: hasOtherRootUsage || undefined };

  if (count === 1) {
    const e0 = extractors[0];
    isSingleRootParam = !hasOtherRootUsage && sharedRootTarget !== undefined;
    if (!canBeAsync) {
      return {
        invoke: (targetInstance, method, root, args, context, info, resolverData) =>
          method.call(targetInstance, e0(root, args, context, info, resolverData)),
        paramCount: 1,
        syncSingleExtractor: e0,
        needsResolverData,
        needsInfo,
        needsArgs,
        ...rootMeta,
        isSingleRootParam: isSingleRootParam || undefined,
      };
    }
    return {
      invoke: (targetInstance, method, root, args, context, info, resolverData) => {
        const p0 = e0(root, args, context, info, resolverData);
        if (isPromiseLike(p0)) {
          return p0.then(v0 => method.call(targetInstance, v0));
        }
        return method.call(targetInstance, p0);
      },
      paramCount: 1,
      needsResolverData,
      needsInfo,
      needsArgs,
      ...rootMeta,
    };
  }

  if (count === 2) {
    const e0 = extractors[0];
    const e1 = extractors[1];
    if (!canBeAsync) {
      const directRootSimpleArgName =
        !hasOtherRootUsage &&
        sharedRootTarget !== undefined &&
        rootAt0 &&
        simpleArgAt1 !== undefined
          ? simpleArgAt1
          : undefined;
      return {
        invoke: (targetInstance, method, root, args, context, info, resolverData) =>
          method.call(
            targetInstance,
            e0(root, args, context, info, resolverData),
            e1(root, args, context, info, resolverData),
          ),
        paramCount: 2,
        syncTwoExtractors: [e0, e1],
        needsResolverData,
        needsInfo,
        needsArgs,
        ...rootMeta,
        directRootSimpleArgName,
      };
    }
    return {
      invoke: (targetInstance, method, root, args, context, info, resolverData) => {
        const p0 = e0(root, args, context, info, resolverData);
        const p1 = e1(root, args, context, info, resolverData);
        if (isPromiseLike(p0) || isPromiseLike(p1)) {
          return Promise.all([p0, p1]).then(([v0, v1]) => method.call(targetInstance, v0, v1));
        }
        return method.call(targetInstance, p0, p1);
      },
      paramCount: 2,
      needsResolverData,
      needsInfo,
      needsArgs,
      ...rootMeta,
    };
  }

  if (count === 3) {
    const e0 = extractors[0];
    const e1 = extractors[1];
    const e2 = extractors[2];
    if (!canBeAsync) {
      return {
        invoke: (targetInstance, method, root, args, context, info, resolverData) =>
          method.call(
            targetInstance,
            e0(root, args, context, info, resolverData),
            e1(root, args, context, info, resolverData),
            e2(root, args, context, info, resolverData),
          ),
        paramCount: 3,
        needsResolverData,
        needsInfo,
        needsArgs,
        ...rootMeta,
      };
    }
    return {
      invoke: (targetInstance, method, root, args, context, info, resolverData) => {
        const p0 = e0(root, args, context, info, resolverData);
        const p1 = e1(root, args, context, info, resolverData);
        const p2 = e2(root, args, context, info, resolverData);
        if (isPromiseLike(p0) || isPromiseLike(p1) || isPromiseLike(p2)) {
          return Promise.all([p0, p1, p2]).then(([v0, v1, v2]) =>
            method.call(targetInstance, v0, v1, v2),
          );
        }
        return method.call(targetInstance, p0, p1, p2);
      },
      paramCount: 3,
      needsResolverData,
      needsInfo,
      needsArgs,
      ...rootMeta,
    };
  }

  if (!canBeAsync) {
    return {
      invoke: (targetInstance, method, root, args, context, info, resolverData) => {
        const paramValues = new Array(count);
        for (let i = 0; i < count; i += 1) {
          paramValues[i] = extractors[i](root, args, context, info, resolverData);
        }
        return method.apply(targetInstance, paramValues);
      },
      paramCount: count,
      needsResolverData,
      needsInfo,
      needsArgs,
      ...rootMeta,
    };
  }

  return {
    invoke: (targetInstance, method, root, args, context, info, resolverData) => {
      const paramValues = new Array(count);
      let hasPromise = false;
      for (let i = 0; i < count; i += 1) {
        const val = extractors[i](root, args, context, info, resolverData);
        paramValues[i] = val;
        if (isPromiseLike(val)) {
          hasPromise = true;
        }
      }
      if (hasPromise) {
        return Promise.all(paramValues).then(resolved => method.apply(targetInstance, resolved));
      }
      return method.apply(targetInstance, paramValues);
    },
    paramCount: count,
    needsResolverData,
    needsInfo,
    needsArgs,
    ...rootMeta,
  };
}

export function getParams(
  params: ParamMetadata[],
  resolverData: ResolverData<any>,
  globalValidate: ValidateSettings,
  globalValidateFn: ValidatorFn | undefined,
): Promise<any[]> | any[] {
  const paramValues = [...params]
    .sort((a, b) => a.index - b.index)
    // eslint-disable-next-line array-callback-return, consistent-return
    .map(paramInfo => {
      switch (paramInfo.kind) {
        case "args":
          return validateArg(
            convertArgsToInstance(paramInfo, resolverData.args),
            paramInfo.getType(),
            resolverData,
            globalValidate,
            paramInfo.validateSettings,
            globalValidateFn,
            paramInfo.validateFn,
          );

        case "arg":
          return validateArg(
            convertArgToInstance(paramInfo, resolverData.args),
            paramInfo.getType(),
            resolverData,
            globalValidate,
            paramInfo.validateSettings,
            globalValidateFn,
            paramInfo.validateFn,
          );

        case "context":
          if (paramInfo.propertyName) {
            return resolverData.context[paramInfo.propertyName];
          }
          return resolverData.context;

        case "root": {
          const rootValue = paramInfo.propertyName
            ? resolverData.root[paramInfo.propertyName]
            : resolverData.root;

          if (!paramInfo.getType) {
            return rootValue;
          }
          return convertToType(paramInfo.getType(), rootValue);
        }

        case "info":
          return resolverData.info;

        case "custom":
          if (paramInfo.options.arg) {
            const arg = paramInfo.options.arg!;
            const validated = validateArg(
              convertArgToInstance(arg, resolverData.args),
              arg.getType(),
              resolverData,
              globalValidate,
              arg.validateSettings,
              globalValidateFn,
              arg.validateFn,
            );
            if (isPromiseLike(validated)) {
              return validated.then(() => paramInfo.resolver(resolverData));
            }
            return paramInfo.resolver(resolverData);
          }
          return paramInfo.resolver(resolverData);

        // no default
      }
    });

  if (paramValues.some(isPromiseLike)) {
    return Promise.all(paramValues);
  }
  return paramValues;
}

export function applyAuthChecker(
  middlewares: Array<Middleware<any>>,
  authChecker: AuthChecker<any, any> | undefined,
  container: IOCContainer,
  authMode: AuthMode,
  roles: any[] | undefined,
) {
  if (authChecker && roles) {
    middlewares.unshift(AuthMiddleware(authChecker, container, authMode, roles));
  }
}

export type CompiledMiddlewareChain = (
  resolverData: ResolverData<any>,
  resolverHandlerFunction: () => any,
) => any;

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
        let nextCalled = false;
        let nextResult: any;
        const next = (): any => {
          if (nextCalled) {
            throw new Error("next() called multiple times");
          }
          nextCalled = true;
          const innerRes = inner(resolverData, finalHandler);
          if (isPromiseLike(innerRes)) {
            return innerRes.then(val => {
              nextResult = val;
              return val;
            });
          }
          nextResult = innerRes;
          return innerRes;
        };
        const result = cachedInstance.use(resolverData, next);
        if (isPromiseLike(result)) {
          return result.then(val => (val !== undefined ? val : nextResult));
        }
        return result !== undefined ? result : nextResult;
      };
    }

    return (resolverData, finalHandler) => {
      let nextCalled = false;
      let nextResult: any;
      const next = (): any => {
        if (nextCalled) {
          throw new Error("next() called multiple times");
        }
        nextCalled = true;
        const innerRes = inner(resolverData, finalHandler);
        if (isPromiseLike(innerRes)) {
          return innerRes.then(val => {
            nextResult = val;
            return val;
          });
        }
        nextResult = innerRes;
        return innerRes;
      };
      const instanceOrPromise = container.getInstance(MiddlewareCls, resolverData);
      if (isPromiseLike(instanceOrPromise)) {
        return instanceOrPromise.then(instance => {
          const result = instance.use(resolverData, next);
          if (isPromiseLike(result)) {
            return result.then(val => (val !== undefined ? val : nextResult));
          }
          return result !== undefined ? result : nextResult;
        });
      }
      const result = instanceOrPromise.use(resolverData, next);
      if (isPromiseLike(result)) {
        return result.then(val => (val !== undefined ? val : nextResult));
      }
      return result !== undefined ? result : nextResult;
    };
  }

  // Function middleware
  const middlewareFn = middleware as MiddlewareFn<any>;
  return (resolverData, finalHandler) => {
    let nextCalled = false;
    let nextResult: any;
    const next = (): any => {
      if (nextCalled) {
        throw new Error("next() called multiple times");
      }
      nextCalled = true;
      const innerRes = inner(resolverData, finalHandler);
      if (isPromiseLike(innerRes)) {
        return innerRes.then(val => {
          nextResult = val;
          return val;
        });
      }
      nextResult = innerRes;
      return innerRes;
    };
    const result = middlewareFn(resolverData, next);
    if (isPromiseLike(result)) {
      return result.then(val => (val !== undefined ? val : nextResult));
    }
    return result !== undefined ? result : nextResult;
  };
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

export function applyMiddlewares(
  container: IOCContainer,
  resolverData: ResolverData<any>,
  middlewares: Array<Middleware<any>>,
  resolverHandlerFunction: () => any,
): any {
  if (middlewares.length === 0) {
    return resolverHandlerFunction();
  }
  const chain = compileMiddlewareChain(container, middlewares)!;
  return chain(resolverData, resolverHandlerFunction);
}
