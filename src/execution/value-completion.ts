import {
  type FieldNode,
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  type GraphQLObjectType,
  type GraphQLOutputType,
  GraphQLString,
  type SelectionSetNode,
  isAbstractType,
  isEnumType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
} from "graphql";
import { TYPE_GRAPHQL_SIMPLE_RESOLVE_TYPE } from "@/schema/utils";
import { emitBatchChildDispatch, emitPropAssign, emitWrappedBatchHandlerCode } from "./async-batch";
import { type CodegenContext } from "./field-resolution";
import { type InfoTemplate, buildPathSpec } from "./path-info";

export interface DirectAsyncCollector {
  responseKey: string;
  decls: string[];
  handlers: string[];
}

export interface ValueCompletionOptions {
  varName: string;
  outputType: GraphQLOutputType;
  parentTypeName: string;
  fieldName: string;
  fieldNodes: FieldNode[];
  fieldNodesRef: string;
  pathKeys: Array<string | null>;
  pathTypes: Array<string | undefined>;
  pathSpecRef: string;
  listDepth: number;
  isDefaultResolver: boolean;
  argsExpr: string;
  infoTplRef: string | null;
  hasAsyncVar: string;
  onNonNullErr: string;
  inBatchList?: boolean;
  directAsync?: DirectAsyncCollector;
}

interface NormalizedCompletionContext extends ValueCompletionOptions {
  isNonNull: boolean;
  innerType: GraphQLOutputType;
  parentNameLit: string;
  fieldNameLit: string;
  listIdxArg: string;
  infoArg: string;
  assignOut: (valExpr: string) => string;
  outKeyLit: string;
  emitWrappedHandler: () => string;
  pushWrappedPromiseHandler: (isBranch?: boolean) => void;
}

function emitScalarCompletion(ctx: CodegenContext, c: NormalizedCompletionContext): string {
  const {
    varName,
    innerType,
    isNonNull,
    parentNameLit,
    fieldNameLit,
    fieldNodesRef,
    pathSpecRef,
    listIdxArg,
    isDefaultResolver,
    argsExpr,
    infoArg,
    listDepth,
    hasAsyncVar,
    onNonNullErr,
    directAsync,
    assignOut,
    pushWrappedPromiseHandler,
  } = c;

  const scalarRef = ctx.addRef(innerType);
  let fastCheck: string | null = null;
  let fastCheckV: string | null = null;
  if (innerType === GraphQLString || innerType === GraphQLID) {
    fastCheck = `typeof ${varName} === "string"`;
    fastCheckV = `typeof v === "string"`;
  } else if (innerType === GraphQLBoolean) {
    fastCheck = `typeof ${varName} === "boolean"`;
    fastCheckV = `typeof v === "boolean"`;
  } else if (innerType === GraphQLInt) {
    fastCheck = `typeof ${varName} === "number" && (${varName} | 0) === ${varName}`;
    fastCheckV = `typeof v === "number" && (v | 0) === v`;
  } else if (innerType === GraphQLFloat) {
    fastCheck = `typeof ${varName} === "number" && Number.isFinite(${varName})`;
    fastCheckV = `typeof v === "number" && Number.isFinite(v)`;
  }

  const slowCall = `${varName} = completeScalarSlow(${scalarRef}, ${varName}, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors, ${isDefaultResolver}, src, ${argsExpr}, ctx, ${infoArg}, rootVal, vars, ${listDepth});`;

  if (directAsync && !isDefaultResolver && fastCheck !== null && fastCheckV !== null) {
    const hName = ctx.nextFnName("hs");
    ctx.fnBodies.push(
      [
        `function ${hName}(b, out, v, rej, savedIdx) {`,
        `  if (rej) {`,
        `    const c = recordError(v, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors, ${isNonNull});`,
        `    if (c === NON_NULL_ERR) { b.fail(out); } else { ${assignOut("null")}; }`,
        `  } else if (${fastCheckV}) {`,
        `    ${assignOut("v")};`,
        `  } else {`,
        `    const c = completeScalarSync(${scalarRef}, v, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors);`,
        `    if (c === NON_NULL_ERR) { b.fail(out); } else { ${assignOut("c")}; }`,
        `  }`,
        `}`,
      ].join("\n"),
    );
    directAsync.handlers.push(
      `if (isPromise(${varName})) b.push(${varName}, out, ${hName}, savedIdx);`,
    );

    if (isNonNull) {
      return [
        `if (!(${fastCheck})) {`,
        `  if (isPromise(${varName})) {`,
        `    ${hasAsyncVar} = true;`,
        `  } else {`,
        `    ${varName} = completeScalarSync(${scalarRef}, ${varName}, true, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors);`,
        `    if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`,
        `  }`,
        `}`,
      ].join("\n");
    }
    return [
      `if (${varName} == null) {`,
      `  ${varName} = null;`,
      `} else if (!(${fastCheck})) {`,
      `  if (isPromise(${varName})) {`,
      `    ${hasAsyncVar} = true;`,
      `  } else {`,
      `    ${varName} = completeScalarSync(${scalarRef}, ${varName}, false, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors);`,
      `  }`,
      `}`,
    ].join("\n");
  }

  pushWrappedPromiseHandler();

  if (fastCheck !== null) {
    if (isNonNull) {
      return [
        `if (!(${fastCheck})) {`,
        `  ${slowCall}`,
        `  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`,
        `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
        `}`,
      ].join("\n");
    }
    return [
      `if (${varName} == null) {`,
      `  ${varName} = null;`,
      `} else if (!(${fastCheck})) {`,
      `  ${slowCall}`,
      `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
      `}`,
    ].join("\n");
  }

  if (isNonNull) {
    return [
      `${slowCall}`,
      `if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`,
      `if (isPromise(${varName})) ${hasAsyncVar} = true;`,
    ].join("\n");
  }
  return [
    `if (${varName} == null) {`,
    `  ${varName} = null;`,
    `} else {`,
    `  ${slowCall}`,
    `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
    `}`,
  ].join("\n");
}

function emitEnumCompletion(ctx: CodegenContext, c: NormalizedCompletionContext): string {
  const {
    varName,
    innerType,
    isNonNull,
    parentNameLit,
    fieldNameLit,
    fieldNodesRef,
    pathSpecRef,
    listIdxArg,
    isDefaultResolver,
    argsExpr,
    infoArg,
    listDepth,
    hasAsyncVar,
    onNonNullErr,
    pushWrappedPromiseHandler,
  } = c;

  if (!isEnumType(innerType)) {
    return "";
  }
  const enumRef = ctx.addRef(innerType);
  const enumMap = new Map<unknown, string>();
  for (const enumVal of innerType.getValues()) {
    enumMap.set(enumVal.value, enumVal.name);
  }
  const enumMapRef = ctx.addRef(enumMap);
  const slowCall = `${varName} = completeEnumSlow(${enumRef}, ${enumMapRef}, ${varName}, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors, ${isDefaultResolver}, src, ${argsExpr}, ctx, ${infoArg}, rootVal, vars, ${listDepth});`;

  pushWrappedPromiseHandler();

  if (isNonNull) {
    return [
      `const ${varName}_em = ${enumMapRef}.get(${varName});`,
      `if (${varName}_em !== undefined) {`,
      `  ${varName} = ${varName}_em;`,
      `} else {`,
      `  ${slowCall}`,
      `  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`,
      `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
      `}`,
    ].join("\n");
  }
  return [
    `if (${varName} == null) {`,
    `  ${varName} = null;`,
    `} else {`,
    `  const ${varName}_em = ${enumMapRef}.get(${varName});`,
    `  if (${varName}_em !== undefined) {`,
    `    ${varName} = ${varName}_em;`,
    `  } else {`,
    `    ${slowCall}`,
    `    if (isPromise(${varName})) ${hasAsyncVar} = true;`,
    `  }`,
    `}`,
  ].join("\n");
}

function emitObjectCompletion(ctx: CodegenContext, c: NormalizedCompletionContext): string {
  const {
    varName,
    innerType,
    isNonNull,
    parentNameLit,
    fieldNameLit,
    fieldNodes,
    fieldNodesRef,
    pathKeys,
    pathTypes,
    pathSpecRef,
    listIdxArg,
    isDefaultResolver,
    argsExpr,
    infoArg,
    listDepth,
    hasAsyncVar,
    onNonNullErr,
    inBatchList,
    directAsync,
    assignOut,
    outKeyLit,
    emitWrappedHandler,
    pushWrappedPromiseHandler,
  } = c;

  if (!isObjectType(innerType)) {
    return "";
  }

  const subSelectionSets: SelectionSetNode[] = [];
  for (const node of fieldNodes) {
    if (node.selectionSet) {
      subSelectionSets.push(node.selectionSet);
    }
  }
  const objFnName = ctx.compileObjectType(
    innerType,
    subSelectionSets,
    pathKeys,
    pathTypes,
    listDepth,
  );
  if (!objFnName) {
    return "";
  }
  const objTypeRef = ctx.addRef(innerType);
  const slowCall = `${varName} = completeObjectSlow(${objTypeRef}, ${objFnName}, ${varName}, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, ctx, rootVal, vars, errors, ${isDefaultResolver}, src, ${argsExpr}, ${infoArg}, ${listDepth});`;

  if (innerType.isTypeOf) {
    pushWrappedPromiseHandler(true);
    return [
      `${slowCall}`,
      ...(isNonNull ? [`if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
      `if (isPromise(${varName})) ${hasAsyncVar} = true;`,
    ].join("\n");
  }

  const nullBranch = isNonNull
    ? `recordNonNullError(${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors); ${onNonNullErr}`
    : `${varName} = null;`;
  const nonNullBubbleBranch = isNonNull ? onNonNullErr : `${varName} = null;`;
  const objCheck = `typeof ${varName} === "object" && typeof ${varName}.then !== "function" && !(${varName} instanceof Error)`;

  if (directAsync && !isDefaultResolver) {
    const rawFlag = `${varName}_raw`;
    const batchedFlag = `${varName}_batched`;
    directAsync.decls.push(`let ${rawFlag} = false;`);
    directAsync.decls.push(`let ${batchedFlag} = false;`);
    const hWrap = emitWrappedHandler();
    const hObj = ctx.nextFnName("ho");
    const resolvedNullBranch = isNonNull
      ? `recordNonNullError(${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors); b.fail(out);`
      : `${assignOut("null")};`;

    ctx.fnBodies.push(
      [
        `function ${hObj}(b, out, v, rej, savedIdx) {`,
        `  if (rej) {`,
        `    const c = recordError(v, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors, ${isNonNull});`,
        `    if (c === NON_NULL_ERR) { b.fail(out); } else { ${assignOut("null")}; }`,
        `    return;`,
        `  }`,
        `  if (v == null) {`,
        `    ${resolvedNullBranch}`,
        `    return;`,
        `  }`,
        `  if (typeof v === "object" && typeof v.then !== "function" && !(v instanceof Error)) {`,
        `    const before = b.promises.length;`,
        `    const c = ${objFnName}(v, b.ctx, b.rootVal, b.vars, b.errors, savedIdx, b);`,
        `    if (c === NON_NULL_ERR) {`,
        isNonNull ? `      b.fail(out);` : `      ${assignOut("null")};`,
        `    } else if (isPromise(c)) {`,
        `      b.pushBranch(c, out, ${hWrap}, savedIdx);`,
        `    } else {`,
        `      ${assignOut("c")};`,
        `      if (b.promises.length > before) b.link(c, out, ${outKeyLit}, ${isNonNull});`,
        `    }`,
        `    return;`,
        `  }`,
        `  const c = completeObjectSync(${objTypeRef}, ${objFnName}, v, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.ctx, b.rootVal, b.vars, b.errors, ${infoArg}, ${listDepth});`,
        `  if (isPromise(c)) {`,
        `    b.pushBranch(c, out, ${hWrap}, savedIdx);`,
        `  } else if (c === NON_NULL_ERR) {`,
        isNonNull ? `    b.fail(out);` : `    ${assignOut("null")};`,
        `  } else {`,
        `    ${assignOut("c")};`,
        `  }`,
        `}`,
      ].join("\n"),
    );

    directAsync.handlers.push(
      [
        `if (${rawFlag}) {`,
        `  b.pushBranch(${varName}, out, ${hObj}, savedIdx);`,
        `} else if (${batchedFlag}) {`,
        `  b.link(${varName}, out, ${outKeyLit}, ${isNonNull});`,
        `} else if (isPromise(${varName})) {`,
        `  b.pushBranch(${varName}, out, ${hWrap}, savedIdx);`,
        `}`,
      ].join("\n"),
    );

    return [
      `if (${varName} == null) {`,
      `  ${nullBranch}`,
      `} else if (${objCheck}) {`,
      ...emitBatchChildDispatch({
        varName,
        callExpr: b => `${objFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxArg}, ${b})`,
        nonNullBubbleBranch,
        hasAsyncVar,
        isNonNull,
        skipDeferBatch: listDepth === 0,
        batchedFlag,
      }),
      `} else if (isPromise(${varName})) {`,
      `  ${rawFlag} = true;`,
      `  ${hasAsyncVar} = true;`,
      `} else {`,
      `  ${slowCall}`,
      ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
      `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
      `}`,
    ].join("\n");
  }

  if (inBatchList) {
    return [
      `if (${varName} == null) {`,
      `  ${nullBranch}`,
      `} else if (${objCheck}) {`,
      ...emitBatchChildDispatch({
        varName,
        callExpr: b => `${objFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxArg}, ${b})`,
        nonNullBubbleBranch,
        hasAsyncVar,
        isNonNull,
        inBatchList: true,
      }),
      `} else {`,
      `  ${slowCall}`,
      ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
      `  if (isPromise(${varName})) hasLegacyAsync = true;`,
      `}`,
    ].join("\n");
  }

  pushWrappedPromiseHandler(true);
  const asyncNullableWrap = isNonNull
    ? ""
    : `${varName} = ${varName}.then(r => (r === NON_NULL_ERR ? null : r));\n    `;

  return [
    `if (${varName} == null) {`,
    `  ${nullBranch}`,
    `} else if (${objCheck}) {`,
    `  ${varName} = ${objFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxArg}, undefined);`,
    `  if (${varName} === NON_NULL_ERR) {`,
    `    ${nonNullBubbleBranch}`,
    `  } else if (isPromise(${varName})) {`,
    `    ${asyncNullableWrap}${hasAsyncVar} = true;`,
    `  }`,
    `} else {`,
    `  ${slowCall}`,
    ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
    `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
    `}`,
  ].join("\n");
}

function emitAbstractCompletion(ctx: CodegenContext, c: NormalizedCompletionContext): string {
  const {
    varName,
    outputType,
    innerType,
    isNonNull,
    parentTypeName,
    parentNameLit,
    fieldName,
    fieldNameLit,
    fieldNodes,
    fieldNodesRef,
    pathKeys,
    pathTypes,
    pathSpecRef,
    listIdxArg,
    isDefaultResolver,
    argsExpr,
    infoTplRef,
    listDepth,
    hasAsyncVar,
    onNonNullErr,
    pushWrappedPromiseHandler,
  } = c;

  if (!isAbstractType(innerType)) {
    return "";
  }

  pushWrappedPromiseHandler(true);
  const subSelectionSets: SelectionSetNode[] = [];
  for (const node of fieldNodes) {
    if (node.selectionSet) {
      subSelectionSets.push(node.selectionSet);
    }
  }
  const possibleTypes = ctx.schema.getPossibleTypes(innerType);
  const possibleFnMapEntries: string[] = [];
  for (const concreteType of possibleTypes) {
    const objFnName = ctx.compileObjectType(
      concreteType,
      subSelectionSets,
      pathKeys,
      pathTypes,
      listDepth,
    );
    if (!objFnName) {
      return "";
    }
    possibleFnMapEntries.push(`${JSON.stringify(concreteType.name)}: ${objFnName}`);
  }
  const possibleMapVar = ctx.nextFnName("ptm");
  ctx.fnBodies.push(`const ${possibleMapVar} = { ${possibleFnMapEntries.join(", ")} };`);
  const abstractRef = ctx.addRef(innerType);
  const slowInfoRef =
    infoTplRef ??
    ctx.addRef({
      fieldName,
      fieldNodes,
      returnType: outputType,
      parentType: ctx.schema.getType(parentTypeName) as GraphQLObjectType,
      pathSpec: buildPathSpec(pathKeys, pathTypes),
      schema: ctx.schema,
      fragments: ctx.fragments,
      operation: ctx.operation,
    } satisfies InfoTemplate);

  const hasSimpleResolveType =
    innerType.resolveType !== undefined &&
    Boolean((innerType.resolveType as any)[TYPE_GRAPHQL_SIMPLE_RESOLVE_TYPE]);

  const nullBranch = isNonNull
    ? `recordNonNullError(${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors); ${onNonNullErr}`
    : `${varName} = null;`;

  if (hasSimpleResolveType) {
    const resolveTypeRef = ctx.addRef(innerType.resolveType);
    const nonNullBubbleBranch = isNonNull ? onNonNullErr : `${varName} = null;`;
    const asyncNullableWrap = isNonNull
      ? ""
      : `${varName} = ${varName}.then(r => (r === NON_NULL_ERR ? null : r));\n      `;
    return [
      `if (${varName} == null) {`,
      `  ${nullBranch}`,
      `} else if (typeof ${varName} === "object" && typeof ${varName}.then !== "function" && !(${varName} instanceof Error)) {`,
      `  let ${varName}_tn;`,
      `  try {`,
      `    ${varName}_tn = ${resolveTypeRef}(${varName});`,
      `  } catch (err) {`,
      `    ${varName} = recordError(err, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors, ${isNonNull});`,
      ...(isNonNull ? [`    if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
      `    ${varName}_tn = null;`,
      `  }`,
      `  if (${varName}_tn !== null) {`,
      `    const ${varName}_fn = ${possibleMapVar}[${varName}_tn];`,
      `    if (${varName}_fn !== undefined) {`,
      `      ${varName} = ${varName}_fn(${varName}, ctx, rootVal, vars, errors, ${listIdxArg}, undefined);`,
      `      if (${varName} === NON_NULL_ERR) {`,
      `        ${nonNullBubbleBranch}`,
      `      } else if (isPromise(${varName})) {`,
      `        ${asyncNullableWrap}${hasAsyncVar} = true;`,
      `      }`,
      `    } else {`,
      `      ${varName} = completeAbstract(${abstractRef}, ${possibleMapVar}, ${varName}, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, ctx, rootVal, vars, errors, false, src, ${argsExpr}, ${slowInfoRef}, ${listDepth});`,
      ...(isNonNull ? [`      if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
      `      if (isPromise(${varName})) ${hasAsyncVar} = true;`,
      `    }`,
      `  }`,
      `} else {`,
      `  ${varName} = completeAbstract(${abstractRef}, ${possibleMapVar}, ${varName}, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, ctx, rootVal, vars, errors, ${isDefaultResolver}, src, ${argsExpr}, ${slowInfoRef}, ${listDepth});`,
      ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
      `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
      `}`,
    ].join("\n");
  }

  return [
    `if (${varName} == null) {`,
    `  ${nullBranch}`,
    `} else {`,
    `  ${varName} = completeAbstract(${abstractRef}, ${possibleMapVar}, ${varName}, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, ctx, rootVal, vars, errors, ${isDefaultResolver}, src, ${argsExpr}, ${slowInfoRef}, ${listDepth});`,
    ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
    `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
    `}`,
  ].join("\n");
}

function emitListCompletion(ctx: CodegenContext, c: NormalizedCompletionContext): string {
  const {
    varName,
    innerType,
    isNonNull,
    parentTypeName,
    parentNameLit,
    fieldName,
    fieldNameLit,
    fieldNodes,
    fieldNodesRef,
    pathKeys,
    pathTypes,
    pathSpecRef,
    listIdxArg,
    isDefaultResolver,
    argsExpr,
    infoTplRef,
    infoArg,
    listDepth,
    hasAsyncVar,
    onNonNullErr,
    inBatchList,
    directAsync,
    assignOut,
    outKeyLit,
    emitWrappedHandler,
    pushWrappedPromiseHandler,
  } = c;

  if (!isListType(innerType)) {
    return "";
  }

  const listFnName = ctx.compileListType(
    innerType.ofType,
    parentTypeName,
    fieldName,
    fieldNodes,
    fieldNodesRef,
    pathKeys,
    pathTypes,
    listDepth,
    infoTplRef,
  );
  if (!listFnName) {
    return "";
  }
  const listIdxPass = listDepth === 0 ? "[]" : "listIdx";
  const slowCall = `${varName} = completeListSlow(${listFnName}, ${varName}, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, ctx, rootVal, vars, errors, ${isDefaultResolver}, src, ${argsExpr}, ${infoArg}, ${listDepth});`;

  const nullBranch = isNonNull
    ? `recordNonNullError(${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors); ${onNonNullErr}`
    : `${varName} = null;`;
  const nonNullBubbleBranch = isNonNull ? onNonNullErr : `${varName} = null;`;

  if (directAsync && !isDefaultResolver) {
    const rawFlag = `${varName}_raw`;
    const batchedFlag = `${varName}_batched`;
    directAsync.decls.push(`let ${rawFlag} = false;`);
    directAsync.decls.push(`let ${batchedFlag} = false;`);
    const hWrap = emitWrappedHandler();
    const hList = ctx.nextFnName("hl");
    const asyncListIdxPass = listDepth === 0 ? "[]" : "toMutableListIdx(savedIdx)";

    ctx.fnBodies.push(
      [
        `function ${hList}(b, out, v, rej, savedIdx) {`,
        `  if (rej) {`,
        `    const c = recordError(v, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors, ${isNonNull});`,
        `    if (c === NON_NULL_ERR) { b.fail(out); } else { ${assignOut("null")}; }`,
        `    return;`,
        `  }`,
        `  if (Array.isArray(v)) {`,
        `    const before = b.promises.length;`,
        `    const c = ${listFnName}(v, b.ctx, b.rootVal, b.vars, b.errors, ${asyncListIdxPass}, b);`,
        `    if (c === NON_NULL_ERR) {`,
        isNonNull ? `      b.fail(out);` : `      ${assignOut("null")};`,
        `    } else if (isPromise(c)) {`,
        `      b.pushBranch(c, out, ${hWrap}, savedIdx);`,
        `    } else {`,
        `      ${assignOut("c")};`,
        `      if (b.promises.length > before) b.link(c, out, ${outKeyLit}, ${isNonNull});`,
        `    }`,
        `    return;`,
        `  }`,
        `  const c = completeListSync(${listFnName}, v, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.ctx, b.rootVal, b.vars, b.errors);`,
        `  if (isPromise(c)) {`,
        `    b.pushBranch(c, out, ${hWrap}, savedIdx);`,
        `  } else if (c === NON_NULL_ERR) {`,
        isNonNull ? `    b.fail(out);` : `    ${assignOut("null")};`,
        `  } else {`,
        `    ${assignOut("c")};`,
        `  }`,
        `}`,
      ].join("\n"),
    );

    directAsync.handlers.push(
      [
        `if (${rawFlag}) {`,
        `  b.pushBranch(${varName}, out, ${hList}, savedIdx);`,
        `} else if (${batchedFlag}) {`,
        `  b.link(${varName}, out, ${outKeyLit}, ${isNonNull});`,
        `} else if (isPromise(${varName})) {`,
        `  b.pushBranch(${varName}, out, ${hWrap}, savedIdx);`,
        `}`,
      ].join("\n"),
    );

    return [
      `if (Array.isArray(${varName})) {`,
      ...emitBatchChildDispatch({
        varName,
        callExpr: b =>
          `${listFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxPass}, ${b})`,
        nonNullBubbleBranch,
        hasAsyncVar,
        isNonNull,
        batchedFlag,
      }),
      `} else if (${varName} == null) {`,
      `  ${nullBranch}`,
      `} else if (isPromise(${varName})) {`,
      `  ${rawFlag} = true;`,
      `  ${hasAsyncVar} = true;`,
      `} else {`,
      `  ${slowCall}`,
      ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
      `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
      `}`,
    ].join("\n");
  }

  if (inBatchList) {
    return [
      `if (Array.isArray(${varName})) {`,
      ...emitBatchChildDispatch({
        varName,
        callExpr: b =>
          `${listFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxPass}, ${b})`,
        nonNullBubbleBranch,
        hasAsyncVar,
        isNonNull,
        inBatchList: true,
      }),
      `} else if (${varName} == null) {`,
      `  ${nullBranch}`,
      `} else {`,
      `  ${slowCall}`,
      ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
      `  if (isPromise(${varName})) hasLegacyAsync = true;`,
      `}`,
    ].join("\n");
  }

  pushWrappedPromiseHandler(true);
  const asyncNullableWrap = isNonNull
    ? ""
    : `${varName} = ${varName}.then(r => (r === NON_NULL_ERR ? null : r));\n    `;

  return [
    `if (Array.isArray(${varName})) {`,
    `  ${varName} = ${listFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxPass}, undefined);`,
    `  if (${varName} === NON_NULL_ERR) {`,
    `    ${nonNullBubbleBranch}`,
    `  } else if (isPromise(${varName})) {`,
    `    ${asyncNullableWrap}${hasAsyncVar} = true;`,
    `  }`,
    `} else if (${varName} == null) {`,
    `  ${nullBranch}`,
    `} else {`,
    `  ${slowCall}`,
    ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
    `  if (isPromise(${varName})) ${hasAsyncVar} = true;`,
    `}`,
  ].join("\n");
}

export function emitValueCompletion(ctx: CodegenContext, opts: ValueCompletionOptions): string {
  const { outputType } = opts;
  const isNonNull = isNonNullType(outputType);
  const innerType = isNonNull ? outputType.ofType : outputType;
  const responseKey = opts.directAsync ? opts.directAsync.responseKey : "";
  const assignOut = (valExpr: string) => emitPropAssign("out", responseKey, valExpr);

  const emitWrappedHandler = (): string => {
    const hName = ctx.nextFnName("hw");
    ctx.fnBodies.push(emitWrappedBatchHandlerCode(hName, responseKey, isNonNull));
    return hName;
  };

  const pushWrappedPromiseHandler = (isBranch = false) => {
    if (!opts.directAsync) {
      return;
    }
    const hName = emitWrappedHandler();
    const pushMethod = isBranch ? "pushBranch" : "push";
    opts.directAsync.handlers.push(
      `if (isPromise(${opts.varName})) b.${pushMethod}(${opts.varName}, out, ${hName}, savedIdx);`,
    );
  };

  const normalized: NormalizedCompletionContext = {
    ...opts,
    isNonNull,
    innerType,
    parentNameLit: JSON.stringify(opts.parentTypeName),
    fieldNameLit: JSON.stringify(opts.fieldName),
    listIdxArg: opts.listDepth === 0 ? "null" : "listIdx",
    infoArg: opts.infoTplRef ?? "null",
    assignOut,
    outKeyLit: opts.directAsync ? JSON.stringify(opts.directAsync.responseKey) : "",
    emitWrappedHandler,
    pushWrappedPromiseHandler,
  };

  if (isScalarType(innerType)) {
    return emitScalarCompletion(ctx, normalized);
  }
  if (isEnumType(innerType)) {
    return emitEnumCompletion(ctx, normalized);
  }
  if (isObjectType(innerType)) {
    return emitObjectCompletion(ctx, normalized);
  }
  if (isAbstractType(innerType)) {
    return emitAbstractCompletion(ctx, normalized);
  }
  if (isListType(innerType)) {
    return emitListCompletion(ctx, normalized);
  }
  return "";
}
