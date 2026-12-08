import { GraphQLScalarType } from "graphql";
import { compileTargetConverter, isScalarOrSimpleTarget } from "@/helpers/types";
import { type ClassMetadata, type ParamMetadata } from "@/metadata/definitions";
import { type ValidateSettings } from "@/schema/build-context";
import { type ClassType, type ResolverData, type ValidatorFn } from "@/typings";
import { isPromiseLike } from "@/utils/isPromiseLike";
import { compileArgsConverter, compileValueConverter } from "./convert-args";
import { type RootConversion } from "./resolver-plan";
import { compileArgValidator } from "./validate-arg";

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
  rootConversion?: RootConversion;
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
  let sharedRootConversion: RootConversion | undefined;
  let hasOtherRootUsage = false;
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
        if (sharedRootConversion === undefined) {
          sharedRootConversion = { target: rootTarget as Function, convert: fastConvert };
        } else if (sharedRootConversion.target !== rootTarget) {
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
    !hasOtherRootUsage && sharedRootConversion !== undefined
      ? { rootConversion: sharedRootConversion }
      : { hasOtherRootUsage: hasOtherRootUsage || undefined };

  if (count === 1) {
    const e0 = extractors[0];
    const isSingleRootParam = !hasOtherRootUsage && sharedRootConversion !== undefined;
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
        sharedRootConversion !== undefined &&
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
        let p1: any;
        try {
          p1 = e1(root, args, context, info, resolverData);
        } catch (err) {
          if (isPromiseLike(p0)) {
            p0.then(
              () => undefined,
              () => undefined,
            );
          }
          throw err;
        }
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
        let p1: any;
        let p2: any;
        try {
          p1 = e1(root, args, context, info, resolverData);
          p2 = e2(root, args, context, info, resolverData);
        } catch (err) {
          if (isPromiseLike(p0)) {
            p0.then(
              () => undefined,
              () => undefined,
            );
          }
          if (isPromiseLike(p1)) {
            p1.then(
              () => undefined,
              () => undefined,
            );
          }
          throw err;
        }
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
        let val: any;
        try {
          val = extractors[i](root, args, context, info, resolverData);
        } catch (err) {
          if (hasPromise) {
            for (let j = 0; j < i; j += 1) {
              if (isPromiseLike(paramValues[j])) {
                paramValues[j].then(
                  () => undefined,
                  () => undefined,
                );
              }
            }
          }
          throw err;
        }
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
