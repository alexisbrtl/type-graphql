import {
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type ResponsePath,
} from "graphql";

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

export function buildPathSpec(
  keys: Array<string | null>,
  types: Array<string | undefined>,
): PathSpec {
  let listCount = 0;
  let firstListPos = -1;
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] === null) {
      if (firstListPos === -1) {
        firstListPos = i;
      }
      listCount += 1;
    }
  }
  if (listCount > 0) {
    let prefixResponsePath: ResponsePath | undefined;
    for (let i = 0; i < firstListPos; i += 1) {
      prefixResponsePath = {
        prev: prefixResponsePath,
        key: keys[i] as string,
        typename: types[i],
      };
    }
    const tailLen = keys.length - firstListPos - 1;
    const isSingleFastTail = listCount === 1 && tailLen <= 2;
    return {
      keys,
      types,
      staticPathArray: null,
      staticResponsePath: null,
      prefixResponsePath,
      singleListTailLen: isSingleFastTail ? tailLen : -1,
      tailKey0: isSingleFastTail && tailLen >= 1 ? (keys[firstListPos + 1] as string) : undefined,
      tailType0: isSingleFastTail && tailLen >= 1 ? types[firstListPos + 1] : undefined,
      tailKey1: isSingleFastTail && tailLen >= 2 ? (keys[firstListPos + 2] as string) : undefined,
      tailType1: isSingleFastTail && tailLen >= 2 ? types[firstListPos + 2] : undefined,
    };
  }

  const staticPathArray = keys as string[];
  let prev: ResponsePath | undefined;
  for (let i = 0; i < keys.length; i += 1) {
    prev = {
      prev,
      key: keys[i] as string,
      typename: types[i],
    };
  }
  return {
    keys,
    types,
    staticPathArray,
    staticResponsePath: prev ?? null,
    prefixResponsePath: undefined,
    singleListTailLen: -1,
    tailKey0: undefined,
    tailType0: undefined,
    tailKey1: undefined,
    tailType1: undefined,
  };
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
