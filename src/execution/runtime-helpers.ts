import {
  type ExecutionResult,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLAbstractType,
  type GraphQLEnumType,
  GraphQLError,
  type GraphQLField,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLScalarType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type ResponsePath,
  defaultTypeResolver,
  getArgumentValues,
  getVariableValues,
  isObjectType,
  locatedError,
} from "graphql";
import { TYPE_GRAPHQL_SIMPLE_RESOLVE_TYPE } from "@/resolvers/create";
import { isPromiseLike } from "@/utils/isPromiseLike";

export const NON_NULL_ERR = Symbol("TypeGraphQLNonNullError");

export const DEFER_BATCH = 1;

export type BatchHandler = (
  batch: AsyncBatch,
  target: any,
  value: any,
  rejected: boolean,
  savedIdx: ListIdxArg,
) => void;

export class AsyncBatch {
  promises: any[] = [];

  targets: any[] = [];

  handlers: BatchHandler[] = [];

  indices: ListIdxArg[] = [];

  linkChild: any[] = [];

  linkParent: any[] = [];

  linkKey: Array<string | number> = [];

  linkNonNull: boolean[] = [];

  private linkMap: Map<any, number> | null = null;

  private linkIndexedCount = 0;

  value: any = undefined;

  rootOut: any = undefined;

  rootFailed = false;

  ctx: any;

  rootVal: any;

  vars: any;

  errors: GraphQLError[];

  constructor(ctx: any, rootVal: any, vars: any, errors: GraphQLError[]) {
    this.ctx = ctx;
    this.rootVal = rootVal;
    this.vars = vars;
    this.errors = errors;
  }

  push(promise: any, target: any, handler: BatchHandler, savedIdx: ListIdxArg): void {
    this.promises.push(promise);
    this.targets.push(target);
    this.handlers.push(handler);
    this.indices.push(savedIdx);
  }

  link(child: any, parent: any, key: string | number, isNonNull: boolean): void {
    this.linkChild.push(child);
    this.linkParent.push(parent);
    this.linkKey.push(key);
    this.linkNonNull.push(isNonNull);
  }

  fail(node: any): void {
    if (this.linkMap === null) {
      this.linkMap = new Map();
    }
    const totalLinks = this.linkChild.length;
    while (this.linkIndexedCount < totalLinks) {
      this.linkMap.set(this.linkChild[this.linkIndexedCount], this.linkIndexedCount);
      this.linkIndexedCount += 1;
    }

    let current = node;
    while (current !== undefined) {
      if (current === this.rootOut) {
        this.rootFailed = true;
        return;
      }
      const idx = this.linkMap.get(current);
      if (idx === undefined) {
        return;
      }
      const parent = this.linkParent[idx];
      if (!this.linkNonNull[idx]) {
        parent[this.linkKey[idx]] = null;
        return;
      }
      current = parent;
    }
  }

  async drain(rootOut: any): Promise<any> {
    this.rootOut = rootOut;
    while (this.promises.length > 0) {
      const waveP = this.promises;
      const waveT = this.targets;
      const waveH = this.handlers;
      const waveI = this.indices;
      const len = waveP.length;
      this.promises = [];
      this.targets = [];
      this.handlers = [];
      this.indices = [];

      if (len === 1) {
        let val: any;
        let rejected = false;
        try {
          // eslint-disable-next-line no-await-in-loop
          val = await waveP[0];
        } catch (err) {
          val = err;
          rejected = true;
        }
        waveH[0](this, waveT[0], val, rejected, waveI[0]);
      } else {
        let resolved: any[] | undefined;
        try {
          // eslint-disable-next-line no-await-in-loop
          resolved = await Promise.all(waveP);
        } catch {
          // Error path only: settle in actual resolution/rejection order to match graphql-js error ordering
          // eslint-disable-next-line no-await-in-loop
          await new Promise<void>(resolve => {
            const state = { rem: len };
            for (let k = 0; k < len; k += 1) {
              const idx = k;
              Promise.resolve(waveP[idx]).then(
                v => {
                  waveH[idx](this, waveT[idx], v, false, waveI[idx]);
                  state.rem -= 1;
                  if (state.rem === 0) {
                    resolve();
                  }
                },
                err => {
                  waveH[idx](this, waveT[idx], err, true, waveI[idx]);
                  state.rem -= 1;
                  if (state.rem === 0) {
                    resolve();
                  }
                },
              );
            }
          });
        }
        if (resolved !== undefined) {
          for (let k = 0; k < len; k += 1) {
            waveH[k](this, waveT[k], resolved[k], false, waveI[k]);
          }
        }
      }
    }
    return this.rootFailed ? NON_NULL_ERR : rootOut;
  }
}

export function handleListItemNonNull(
  batch: AsyncBatch,
  target: any,
  value: any,
  _rejected: boolean,
  idx: ListIdxArg,
): void {
  if (value === NON_NULL_ERR) {
    batch.fail(target);
  } else {
    // eslint-disable-next-line no-param-reassign
    target[idx as number] = value;
  }
}

export function handleListItemNullable(
  _batch: AsyncBatch,
  target: any,
  value: any,
  _rejected: boolean,
  idx: ListIdxArg,
): void {
  // eslint-disable-next-line no-param-reassign
  target[idx as number] = value === NON_NULL_ERR ? null : value;
}

export const EMPTY_ARGS: Record<string, any> = Object.freeze(Object.create(null));

export type ListIdxArg = number | number[] | null;

export interface PathSpec {
  keys: Array<string | null>;
  types: Array<string | undefined>;
  staticPathArray: ReadonlyArray<string | number> | null;
  staticResponsePath: ResponsePath | null;
  prefixResponsePath: ResponsePath | undefined;
  singleListTailLen: number;
  tailKey0: string | undefined;
  tailType0: string | undefined;
  tailKey1: string | undefined;
  tailType1: string | undefined;
}

export interface InfoTemplate {
  fieldName: string;
  fieldNodes: readonly FieldNode[];
  returnType: GraphQLOutputType;
  parentType: GraphQLObjectType;
  pathSpec: PathSpec;
  schema: GraphQLSchema;
  fragments: Record<string, FragmentDefinitionNode>;
  operation: OperationDefinitionNode;
}

export type ObjectExecFn = (
  src: any,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  listIdx: ListIdxArg,
  batch?: any,
) => any;

export type ListExecFn = (
  arr: any[],
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  listIdx: number[],
  batch?: any,
) => any;

export interface SerialFieldEntry {
  responseKey: string;
  isNonNull: boolean;
  shouldInclude?: (vars: Record<string, any>) => boolean;
  exec: ObjectExecFn;
}

function noop() {
  // empty rejection suppressor
}

export function suppressRejections(values: any[]): void {
  for (const val of values) {
    if (isPromiseLike(val)) {
      val.then(noop, noop);
    }
  }
}

export function snapshotListIdx(listIdx: ListIdxArg, listDepth: number): ListIdxArg {
  if (listDepth === 0 || listIdx === null) {
    return null;
  }
  if (typeof listIdx === "number") {
    return listIdx;
  }
  if (listDepth === 1) {
    return listIdx[0];
  }
  return listIdx.slice(0, listDepth);
}

export function toMutableListIdx(listIdx: ListIdxArg): number[] {
  if (listIdx === null) {
    return [];
  }
  if (typeof listIdx === "number") {
    return [listIdx];
  }
  return listIdx;
}

export function buildPathArray(pathSpec: PathSpec, listIdx: ListIdxArg): Array<string | number> {
  if (pathSpec.staticPathArray !== null) {
    return pathSpec.staticPathArray as Array<string | number>;
  }
  const { keys } = pathSpec;
  const out = new Array<string | number>(keys.length);
  if (typeof listIdx === "number") {
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      out[i] = k === null ? listIdx : k;
    }
    return out;
  }
  let li = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (k === null) {
      out[i] = listIdx![li];
      li += 1;
    } else {
      out[i] = k;
    }
  }
  return out;
}

export function buildResponsePath(
  pathSpec: PathSpec,
  listIdx: ListIdxArg,
): ResponsePath | undefined {
  if (pathSpec.staticResponsePath !== null) {
    return pathSpec.staticResponsePath;
  }
  const { singleListTailLen } = pathSpec;
  if (singleListTailLen >= 0) {
    const idx = typeof listIdx === "number" ? listIdx : listIdx![0];
    const idxNode: ResponsePath = {
      prev: pathSpec.prefixResponsePath,
      key: idx,
      typename: undefined,
    };
    if (singleListTailLen === 0) {
      return idxNode;
    }
    if (singleListTailLen === 1) {
      return { prev: idxNode, key: pathSpec.tailKey0!, typename: pathSpec.tailType0 };
    }
    if (singleListTailLen === 2) {
      return {
        prev: { prev: idxNode, key: pathSpec.tailKey0!, typename: pathSpec.tailType0 },
        key: pathSpec.tailKey1!,
        typename: pathSpec.tailType1,
      };
    }
  }
  const { keys, types } = pathSpec;
  let prev: ResponsePath | undefined;
  if (typeof listIdx === "number") {
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      prev =
        k === null
          ? { prev, key: listIdx, typename: undefined }
          : { prev, key: k, typename: types[i] };
    }
    return prev;
  }
  let li = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (k === null) {
      prev = { prev, key: listIdx![li], typename: undefined };
      li += 1;
    } else {
      prev = { prev, key: k, typename: types[i] };
    }
  }
  return prev;
}

export function buildInfo(
  tpl: InfoTemplate,
  rootValue: unknown,
  variableValues: Record<string, unknown>,
  listIdx: ListIdxArg,
) {
  return {
    fieldName: tpl.fieldName,
    fieldNodes: tpl.fieldNodes,
    returnType: tpl.returnType,
    parentType: tpl.parentType,
    path: buildResponsePath(tpl.pathSpec, listIdx)!,
    schema: tpl.schema,
    fragments: tpl.fragments,
    rootValue,
    operation: tpl.operation,
    variableValues,
  };
}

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
      resolved =>
        completeScalarSync(
          scalarType,
          resolved,
          isNonNull,
          parentTypeName,
          fieldName,
          fieldNodes,
          pathSpec,
          savedListIdx,
          errors,
        ),
      err => recordError(err, fieldNodes, pathSpec, savedListIdx, errors, isNonNull),
    );
  }

  return completeScalarSync(
    scalarType,
    val,
    isNonNull,
    parentTypeName,
    fieldName,
    fieldNodes,
    pathSpec,
    listIdx,
    errors,
  );
}

export function completeEnumSync(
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
      resolved =>
        completeEnumSync(
          enumType,
          enumValueMap,
          resolved,
          isNonNull,
          parentTypeName,
          fieldName,
          fieldNodes,
          pathSpec,
          savedListIdx,
          errors,
        ),
      err => recordError(err, fieldNodes, pathSpec, savedListIdx, errors, isNonNull),
    );
  }

  return completeEnumSync(
    enumType,
    enumValueMap,
    val,
    isNonNull,
    parentTypeName,
    fieldName,
    fieldNodes,
    pathSpec,
    listIdx,
    errors,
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
      resolved =>
        completeObjectSync(
          objectType,
          execObjFn,
          resolved,
          isNonNull,
          parentTypeName,
          fieldName,
          fieldNodes,
          pathSpec,
          savedListIdx,
          ctx,
          rootVal,
          vars,
          errors,
          infoTpl,
          listDepth,
        ),
      err => recordError(err, fieldNodes, pathSpec, savedListIdx, errors, isNonNull),
    );
  }

  return completeObjectSync(
    objectType,
    execObjFn,
    val,
    isNonNull,
    parentTypeName,
    fieldName,
    fieldNodes,
    pathSpec,
    listIdx,
    ctx,
    rootVal,
    vars,
    errors,
    infoTpl,
    listDepth,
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
  let val = rawVal;
  if (isDefaultResolver && typeof val === "function") {
    try {
      const info = buildInfo(infoTpl, rootVal, vars, listIdx);
      val = val.call(src, args, ctx, info);
    } catch (err) {
      return recordError(err, fieldNodes, pathSpec, listIdx, errors, isNonNull);
    }
  }

  if (isPromiseLike(val)) {
    const savedListIdx =
      pathSpec.staticPathArray === null ? snapshotListIdx(listIdx, listDepth) : null;
    return val.then(
      resolved =>
        completeAbstractSync(
          abstractType,
          possibleTypeFns,
          resolved,
          isNonNull,
          parentTypeName,
          fieldName,
          fieldNodes,
          pathSpec,
          savedListIdx,
          ctx,
          rootVal,
          vars,
          errors,
          infoTpl,
          listDepth,
        ),
      err => recordError(err, fieldNodes, pathSpec, savedListIdx, errors, isNonNull),
    );
  }

  return completeAbstractSync(
    abstractType,
    possibleTypeFns,
    val,
    isNonNull,
    parentTypeName,
    fieldName,
    fieldNodes,
    pathSpec,
    listIdx,
    ctx,
    rootVal,
    vars,
    errors,
    infoTpl,
    listDepth,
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

  const res = execListItems(items, ctx, rootVal, vars, errors, toMutableListIdx(listIdx));
  if (res === NON_NULL_ERR) {
    return isNonNull ? NON_NULL_ERR : null;
  }
  if (isPromiseLike(res) && !isNonNull) {
    return res.then(resolved => (resolved === NON_NULL_ERR ? null : resolved));
  }
  return res;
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
      resolved =>
        completeListSync(
          execListItems,
          resolved,
          isNonNull,
          parentTypeName,
          fieldName,
          fieldNodes,
          pathSpec,
          savedListIdx,
          ctx,
          rootVal,
          vars,
          errors,
        ),
      err => recordError(err, fieldNodes, pathSpec, savedListIdx, errors, isNonNull),
    );
  }

  return completeListSync(
    execListItems,
    val,
    isNonNull,
    parentTypeName,
    fieldName,
    fieldNodes,
    pathSpec,
    listIdx,
    ctx,
    rootVal,
    vars,
    errors,
  );
}

export function finalizeAsyncDynamicObject(
  keys: string[],
  values: any[],
  nonNulls: boolean[],
): Promise<any> {
  return new Promise(resolve => {
    const out: Record<string, any> = {};
    const len = values.length;
    const state = { remaining: 0, failed: false };

    for (let i = 0; i < len; i += 1) {
      const v = values[i];
      if (isPromiseLike(v)) {
        state.remaining += 1;
        const key = keys[i];
        const isNN = nonNulls[i];
        v.then(resolved => {
          if (resolved === NON_NULL_ERR) {
            if (isNN) {
              state.failed = true;
            } else {
              out[key] = null;
            }
          } else {
            out[key] = resolved;
          }
          state.remaining -= 1;
          if (state.remaining === 0) {
            resolve(state.failed ? NON_NULL_ERR : out);
          }
        });
      } else {
        out[keys[i]] = v;
      }
    }

    if (state.remaining === 0) {
      resolve(out);
    }
  });
}

export function finalizeAsyncList(arr: any[], itemNonNull: boolean): Promise<any> {
  return Promise.all(arr).then(resolved => {
    const len = resolved.length;
    if (itemNonNull) {
      for (let i = 0; i < len; i += 1) {
        if (resolved[i] === NON_NULL_ERR) {
          return NON_NULL_ERR;
        }
      }
      return resolved;
    }
    for (let i = 0; i < len; i += 1) {
      if (resolved[i] === NON_NULL_ERR) {
        // eslint-disable-next-line no-param-reassign
        resolved[i] = null;
      }
    }
    return resolved;
  });
}

export function executeSerialFields(
  entries: SerialFieldEntry[],
  src: any,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
): any {
  const out: Record<string, any> = {};
  const len = entries.length;

  const runFrom = (startIndex: number): any => {
    for (let i = startIndex; i < len; i += 1) {
      const entry = entries[i];
      if (!entry.shouldInclude || entry.shouldInclude(vars)) {
        const val = entry.exec(src, ctx, rootVal, vars, errors, null);
        if (val === NON_NULL_ERR) {
          return NON_NULL_ERR;
        }
        if (isPromiseLike(val)) {
          return val.then(resolved => {
            if (resolved === NON_NULL_ERR) {
              if (entry.isNonNull) {
                return NON_NULL_ERR;
              }
              out[entry.responseKey] = null;
            } else {
              out[entry.responseKey] = resolved;
            }
            return runFrom(i + 1);
          });
        }
        out[entry.responseKey] = val;
      }
    }
    return out;
  };

  return runFrom(0);
}

export function buildExecutionResponse(data: any, errors: GraphQLError[]): ExecutionResult {
  const finalData = data === NON_NULL_ERR ? null : data;
  return errors.length === 0 ? { data: finalData } : { errors, data: finalData };
}

export function getArgs(
  fieldDef: GraphQLField<any, any>,
  fieldNode: FieldNode,
  variableValues: Record<string, unknown>,
): Record<string, any> {
  return getArgumentValues(fieldDef, fieldNode, variableValues);
}

export function coerceVariables(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode,
  rawVariableValues: Record<string, unknown> | null | undefined,
) {
  return getVariableValues(schema, operation.variableDefinitions ?? [], rawVariableValues ?? {});
}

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
  completeEnumSync,
  completeEnumSlow,
  completeObjectSync,
  completeObjectSlow,
  completeAbstract,
  completeListSync,
  completeListSlow,
  finalizeAsyncDynamicObject,
  finalizeAsyncList,
  executeSerialFields,
  buildExecutionResponse,
  getArgs,
  coerceVariables,
};

export type RuntimeHelpers = typeof runtimeHelpers;
