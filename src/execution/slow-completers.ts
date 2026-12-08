import {
  type ExecutionResult,
  type FieldNode,
  type GraphQLAbstractType,
  type GraphQLEnumType,
  GraphQLError,
  type GraphQLObjectType,
  type GraphQLScalarType,
  defaultTypeResolver,
  isObjectType,
  locatedError,
} from "graphql";
import { TYPE_GRAPHQL_SIMPLE_RESOLVE_TYPE } from "@/schema/utils";
import { isPromiseLike } from "@/utils/isPromiseLike";
import {
  AsyncBatch,
  DEFER_BATCH,
  type ListExecFn,
  NON_NULL_ERR,
  type ObjectExecFn,
  executeSerialFields,
  finalizeAsyncDynamicObject,
  finalizeAsyncList,
  handleListItemNonNull,
  handleListItemNullable,
  setObjectProp,
  suppressRejections,
} from "./async-batch";
import {
  type InfoTemplate,
  type ListIdxArg,
  type PathSpec,
  buildInfo,
  buildPathArray,
  snapshotListIdx,
  toMutableListIdx,
} from "./path-info";
import { EMPTY_ARGS, cloneArgValue, getArgs } from "./variables-args";

export function recordError(
  rawError: unknown,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  errors: GraphQLError[],
  isNonNull: boolean,
): any {
  errors.push(locatedError(rawError, fieldNodes, buildPathArray(pathSpec, listIdx)));
  return isNonNull ? NON_NULL_ERR : null;
}

export function recordNonNullError(
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  errors: GraphQLError[],
): typeof NON_NULL_ERR {
  const err = new GraphQLError(
    `Cannot return null for non-nullable field ${parentTypeName}.${fieldName}.`,
  );
  errors.push(locatedError(err, fieldNodes, buildPathArray(pathSpec, listIdx)));
  return NON_NULL_ERR;
}

export function buildExecutionResponse(data: any, errors: GraphQLError[]): ExecutionResult {
  const finalData = data === NON_NULL_ERR ? null : data;
  return errors.length === 0 ? { data: finalData } : { errors, data: finalData };
}

/**
 * Shared cold-path driver for default-resolver function invocation and async Promise unwrapping.
 * Used only when a field falls off the compiled hot path (functions, Promises, Errors, custom types).
 */
function resolveDefaultAndAsync(
  rawVal: any,
  isNonNull: boolean,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  errors: GraphQLError[],
  isDefaultResolver: boolean,
  src: any,
  args: any,
  ctx: any,
  infoTpl: InfoTemplate | null,
  rootVal: any,
  vars: any,
  listDepth: number,
  completeSync: (val: any, resolvedListIdx: ListIdxArg) => any,
): any {
  let val = rawVal;
  if (isDefaultResolver && typeof val === "function") {
    try {
      const info = buildInfo(infoTpl!, rootVal, vars, listIdx);
      val = val.call(src, args, ctx, info);
    } catch (err) {
      return recordError(err, fieldNodes, pathSpec, listIdx, errors, isNonNull);
    }
  }

  if (isPromiseLike(val)) {
    const savedListIdx =
      pathSpec.staticPathArray === null ? snapshotListIdx(listIdx, listDepth) : null;
    return val.then(
      resolved => completeSync(resolved, savedListIdx),
      err => recordError(err, fieldNodes, pathSpec, savedListIdx, errors, isNonNull),
    );
  }

  return completeSync(val, listIdx);
}

export function completeScalarSync(
  scalarType: GraphQLScalarType,
  val: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  errors: GraphQLError[],
): any {
  if (val instanceof Error) {
    return recordError(val, fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }
  if (val == null) {
    if (isNonNull) {
      return recordNonNullError(parentTypeName, fieldName, fieldNodes, pathSpec, listIdx, errors);
    }
    return null;
  }
  try {
    const serialized = scalarType.serialize(val);
    if (serialized == null) {
      if (isNonNull) {
        return recordNonNullError(parentTypeName, fieldName, fieldNodes, pathSpec, listIdx, errors);
      }
      return null;
    }
    return serialized;
  } catch (err) {
    return recordError(err, fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }
}

export function completeScalarSlow(
  scalarType: GraphQLScalarType,
  rawVal: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  errors: GraphQLError[],
  isDefaultResolver: boolean,
  src: any,
  args: any,
  ctx: any,
  infoTpl: InfoTemplate | null,
  rootVal: any,
  vars: any,
  listDepth: number,
): any {
  return resolveDefaultAndAsync(
    rawVal,
    isNonNull,
    fieldNodes,
    pathSpec,
    listIdx,
    errors,
    isDefaultResolver,
    src,
    args,
    ctx,
    infoTpl,
    rootVal,
    vars,
    listDepth,
    (val, idx) =>
      completeScalarSync(
        scalarType,
        val,
        isNonNull,
        parentTypeName,
        fieldName,
        fieldNodes,
        pathSpec,
        idx,
        errors,
      ),
  );
}

function completeEnumSync(
  enumType: GraphQLEnumType,
  enumValueMap: Map<unknown, string>,
  val: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  errors: GraphQLError[],
): any {
  if (val instanceof Error) {
    return recordError(val, fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }
  if (val == null) {
    if (isNonNull) {
      return recordNonNullError(parentTypeName, fieldName, fieldNodes, pathSpec, listIdx, errors);
    }
    return null;
  }
  const mapped = enumValueMap.get(val);
  if (mapped !== undefined) {
    return mapped;
  }
  try {
    return enumType.serialize(val);
  } catch (err) {
    return recordError(err, fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }
}

export function completeEnumSlow(
  enumType: GraphQLEnumType,
  enumValueMap: Map<unknown, string>,
  rawVal: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  errors: GraphQLError[],
  isDefaultResolver: boolean,
  src: any,
  args: any,
  ctx: any,
  infoTpl: InfoTemplate | null,
  rootVal: any,
  vars: any,
  listDepth: number,
): any {
  return resolveDefaultAndAsync(
    rawVal,
    isNonNull,
    fieldNodes,
    pathSpec,
    listIdx,
    errors,
    isDefaultResolver,
    src,
    args,
    ctx,
    infoTpl,
    rootVal,
    vars,
    listDepth,
    (val, idx) =>
      completeEnumSync(
        enumType,
        enumValueMap,
        val,
        isNonNull,
        parentTypeName,
        fieldName,
        fieldNodes,
        pathSpec,
        idx,
        errors,
      ),
  );
}

function runObjectExec(
  execObjFn: ObjectExecFn,
  val: any,
  isNonNull: boolean,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  listIdx: ListIdxArg,
): any {
  const result = execObjFn(val, ctx, rootVal, vars, errors, listIdx, undefined);
  if (result === NON_NULL_ERR) {
    return isNonNull ? NON_NULL_ERR : null;
  }
  if (isPromiseLike(result) && !isNonNull) {
    return result.then(resolved => (resolved === NON_NULL_ERR ? null : resolved));
  }
  return result;
}

export function completeObjectSync(
  objectType: GraphQLObjectType,
  execObjFn: ObjectExecFn,
  val: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  infoTpl: InfoTemplate | null,
  listDepth: number,
): any {
  if (val instanceof Error) {
    return recordError(val, fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }
  if (val == null) {
    if (isNonNull) {
      return recordNonNullError(parentTypeName, fieldName, fieldNodes, pathSpec, listIdx, errors);
    }
    return null;
  }

  if (objectType.isTypeOf) {
    let isTypeOfResult: boolean | Promise<boolean>;
    try {
      const info = buildInfo(infoTpl!, rootVal, vars, listIdx);
      isTypeOfResult = objectType.isTypeOf(val, ctx, info);
    } catch (err) {
      return recordError(err, fieldNodes, pathSpec, listIdx, errors, isNonNull);
    }
    if (isPromiseLike(isTypeOfResult)) {
      const savedListIdx =
        pathSpec.staticPathArray === null ? snapshotListIdx(listIdx, listDepth) : null;
      return isTypeOfResult.then(
        ok => {
          if (!ok) {
            return recordError(
              new GraphQLError(
                `Expected value of type "${objectType.name}" but got: ${String(val)}.`,
              ),
              fieldNodes,
              pathSpec,
              savedListIdx,
              errors,
              isNonNull,
            );
          }
          return runObjectExec(execObjFn, val, isNonNull, ctx, rootVal, vars, errors, savedListIdx);
        },
        err => recordError(err, fieldNodes, pathSpec, savedListIdx, errors, isNonNull),
      );
    }
    if (!isTypeOfResult) {
      return recordError(
        new GraphQLError(`Expected value of type "${objectType.name}" but got: ${String(val)}.`),
        fieldNodes,
        pathSpec,
        listIdx,
        errors,
        isNonNull,
      );
    }
  }

  return runObjectExec(execObjFn, val, isNonNull, ctx, rootVal, vars, errors, listIdx);
}

export function completeObjectSlow(
  objectType: GraphQLObjectType,
  execObjFn: ObjectExecFn,
  rawVal: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  isDefaultResolver: boolean,
  src: any,
  args: any,
  infoTpl: InfoTemplate | null,
  listDepth: number,
): any {
  return resolveDefaultAndAsync(
    rawVal,
    isNonNull,
    fieldNodes,
    pathSpec,
    listIdx,
    errors,
    isDefaultResolver,
    src,
    args,
    ctx,
    infoTpl,
    rootVal,
    vars,
    listDepth,
    (val, idx) =>
      completeObjectSync(
        objectType,
        execObjFn,
        val,
        isNonNull,
        parentTypeName,
        fieldName,
        fieldNodes,
        pathSpec,
        idx,
        ctx,
        rootVal,
        vars,
        errors,
        infoTpl,
        listDepth,
      ),
  );
}

function finishAbstractTypeName(
  abstractType: GraphQLAbstractType,
  possibleTypeFns: Record<string, ObjectExecFn>,
  resolvedTypeName: unknown,
  val: any,
  isNonNull: boolean,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  infoTpl: InfoTemplate,
): any {
  if (typeof resolvedTypeName !== "string") {
    return recordError(
      new GraphQLError(
        `Abstract type "${abstractType.name}" must resolve to an Object type at runtime for field ${pathSpec.types[pathSpec.types.length - 1] ?? ""}.${String(pathSpec.keys[pathSpec.keys.length - 1] ?? "")}. Either the "${abstractType.name}" type should provide a "resolveType" function or each possible type should provide an "isTypeOf" function.`,
      ),
      fieldNodes,
      pathSpec,
      listIdx,
      errors,
      isNonNull,
    );
  }
  const execFn = possibleTypeFns[resolvedTypeName];
  if (execFn === undefined) {
    const runtimeType = infoTpl.schema.getType(resolvedTypeName);
    let message: string;
    if (runtimeType == null) {
      message = `Abstract type "${abstractType.name}" was resolved to a type "${resolvedTypeName}" that does not exist inside the schema.`;
    } else if (!isObjectType(runtimeType)) {
      message = `Abstract type "${abstractType.name}" was resolved to a non-object type "${resolvedTypeName}".`;
    } else {
      message = `Runtime Object type "${resolvedTypeName}" is not a possible type for "${abstractType.name}".`;
    }
    return recordError(new GraphQLError(message), fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }
  return runObjectExec(execFn, val, isNonNull, ctx, rootVal, vars, errors, listIdx);
}

function completeAbstractSync(
  abstractType: GraphQLAbstractType,
  possibleTypeFns: Record<string, ObjectExecFn>,
  val: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  infoTpl: InfoTemplate,
  listDepth: number,
): any {
  if (val instanceof Error) {
    return recordError(val, fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }
  if (val == null) {
    if (isNonNull) {
      return recordNonNullError(parentTypeName, fieldName, fieldNodes, pathSpec, listIdx, errors);
    }
    return null;
  }

  let resolvedType: any;
  try {
    if (abstractType.resolveType) {
      if ((abstractType.resolveType as any)[TYPE_GRAPHQL_SIMPLE_RESOLVE_TYPE]) {
        resolvedType = (abstractType.resolveType as any)(val);
      } else {
        const info = buildInfo(infoTpl, rootVal, vars, listIdx);
        resolvedType = abstractType.resolveType(val, ctx, info, abstractType);
      }
    } else {
      const info = buildInfo(infoTpl, rootVal, vars, listIdx);
      resolvedType = defaultTypeResolver(val, ctx, info, abstractType);
    }
  } catch (err) {
    return recordError(err, fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }

  if (isPromiseLike(resolvedType)) {
    const savedListIdx =
      pathSpec.staticPathArray === null ? snapshotListIdx(listIdx, listDepth) : null;
    return resolvedType.then(
      typeName =>
        finishAbstractTypeName(
          abstractType,
          possibleTypeFns,
          typeName,
          val,
          isNonNull,
          fieldNodes,
          pathSpec,
          savedListIdx,
          ctx,
          rootVal,
          vars,
          errors,
          infoTpl,
        ),
      err => recordError(err, fieldNodes, pathSpec, savedListIdx, errors, isNonNull),
    );
  }

  return finishAbstractTypeName(
    abstractType,
    possibleTypeFns,
    resolvedType,
    val,
    isNonNull,
    fieldNodes,
    pathSpec,
    listIdx,
    ctx,
    rootVal,
    vars,
    errors,
    infoTpl,
  );
}

export function completeAbstract(
  abstractType: GraphQLAbstractType,
  possibleTypeFns: Record<string, ObjectExecFn>,
  rawVal: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  isDefaultResolver: boolean,
  src: any,
  args: any,
  infoTpl: InfoTemplate,
  listDepth: number,
): any {
  return resolveDefaultAndAsync(
    rawVal,
    isNonNull,
    fieldNodes,
    pathSpec,
    listIdx,
    errors,
    isDefaultResolver,
    src,
    args,
    ctx,
    infoTpl,
    rootVal,
    vars,
    listDepth,
    (val, idx) =>
      completeAbstractSync(
        abstractType,
        possibleTypeFns,
        val,
        isNonNull,
        parentTypeName,
        fieldName,
        fieldNodes,
        pathSpec,
        idx,
        ctx,
        rootVal,
        vars,
        errors,
        infoTpl,
        listDepth,
      ),
  );
}

export function completeListSync(
  execListItems: ListExecFn,
  val: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
): any {
  if (val instanceof Error) {
    return recordError(val, fieldNodes, pathSpec, listIdx, errors, isNonNull);
  }
  if (val == null) {
    if (isNonNull) {
      return recordNonNullError(parentTypeName, fieldName, fieldNodes, pathSpec, listIdx, errors);
    }
    return null;
  }

  let items: any[];
  if (Array.isArray(val)) {
    items = val;
  } else if (typeof val === "object" && typeof val[Symbol.iterator] === "function") {
    try {
      items = Array.from(val);
    } catch (err) {
      return recordError(err, fieldNodes, pathSpec, listIdx, errors, isNonNull);
    }
  } else {
    return recordError(
      new GraphQLError(
        `Expected Iterable, but did not find one for field "${parentTypeName}.${fieldName}".`,
      ),
      fieldNodes,
      pathSpec,
      listIdx,
      errors,
      isNonNull,
    );
  }

  const mutableIdx = toMutableListIdx(listIdx);
  const result = execListItems(items, ctx, rootVal, vars, errors, mutableIdx, undefined);
  if (result === NON_NULL_ERR) {
    return isNonNull ? NON_NULL_ERR : null;
  }
  if (isPromiseLike(result) && !isNonNull) {
    return result.then(resolved => (resolved === NON_NULL_ERR ? null : resolved));
  }
  return result;
}

export function completeListSlow(
  execListItems: ListExecFn,
  rawVal: any,
  isNonNull: boolean,
  parentTypeName: string,
  fieldName: string,
  fieldNodes: readonly FieldNode[],
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  isDefaultResolver: boolean,
  src: any,
  args: any,
  infoTpl: InfoTemplate | null,
  listDepth: number,
): any {
  return resolveDefaultAndAsync(
    rawVal,
    isNonNull,
    fieldNodes,
    pathSpec,
    listIdx,
    errors,
    isDefaultResolver,
    src,
    args,
    ctx,
    infoTpl,
    rootVal,
    vars,
    listDepth,
    (val, idx) =>
      completeListSync(
        execListItems,
        val,
        isNonNull,
        parentTypeName,
        fieldName,
        fieldNodes,
        pathSpec,
        idx,
        ctx,
        rootVal,
        vars,
        errors,
      ),
  );
}

/**
 * Runtime helpers exposed to generated query functions as `h`.
 * Destructuring headers are derived automatically from `Object.keys(runtimeHelpers)`.
 */
export const runtimeHelpers = {
  NON_NULL_ERR,
  EMPTY_ARGS,
  DEFER_BATCH,
  AsyncBatch,
  handleListItemNonNull,
  handleListItemNullable,
  isPromise: isPromiseLike,
  snapshotListIdx,
  toMutableListIdx,
  suppressRejections,
  buildInfo,
  recordError,
  recordNonNullError,
  completeScalarSync,
  completeScalarSlow,
  completeEnumSlow,
  completeObjectSync,
  completeObjectSlow,
  completeAbstract,
  completeListSync,
  completeListSlow,
  finalizeAsyncDynamicObject,
  finalizeAsyncList,
  executeSerialFields,
  setObjectProp,
  cloneArgValue,
  getArgs,
};

export type RuntimeHelpers = typeof runtimeHelpers;

const RUNTIME_HELPER_DESTRUCTURING = `const { ${Object.keys(runtimeHelpers).join(", ")} } = h;`;

export function getRuntimeHelperDestructuring(): string {
  return RUNTIME_HELPER_DESTRUCTURING;
}
