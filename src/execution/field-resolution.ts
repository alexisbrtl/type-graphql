import {
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLField,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
  isAbstractType,
  isNonNullType,
  isObjectType,
} from "graphql";
import { type CompiledResolverMeta, TYPE_GRAPHQL_RESOLVER_META } from "@/resolvers/create";
import { type InfoTemplate, type PathSpec } from "./path-info";
import { type CollectedField, propAccess, unwrapOutputType } from "./selection-collector";
import { prepareFieldArguments, tryCompileSingleArgValue } from "./variables-args";

export interface ConvertedRootBinding {
  varName: string;
  converterRef: string;
}

export interface CodegenContext {
  readonly schema: GraphQLSchema;
  readonly operation: OperationDefinitionNode;
  readonly fragments: Record<string, FragmentDefinitionNode>;
  readonly nonNullOpVars: ReadonlySet<string>;
  readonly fnBodies: string[];
  addRef: (val: any) => string;
  nextFnName: (prefix: string) => string;
  compileObjectType: (
    objectType: GraphQLObjectType,
    selectionSets: readonly SelectionSetNode[],
    parentPathKeys: Array<string | null>,
    parentPathTypes: Array<string | undefined>,
    listDepth: number,
  ) => string;
  compileListType: (
    itemType: GraphQLOutputType,
    parentTypeName: string,
    fieldName: string,
    fieldNodes: FieldNode[],
    fieldNodesRef: string,
    parentPathKeys: Array<string | null>,
    parentPathTypes: Array<string | undefined>,
    listDepth: number,
    infoTplRef: string | null,
  ) => string;
}

export interface FieldResolutionResult {
  code: string;
  isDefaultResolver: boolean;
  argsExpr: string;
  infoTplRef: string | null;
  fieldNodesRef: string;
  pathSpecRef: string;
}

function emitTryCatchField(opts: {
  varName: string;
  okVarName: string;
  isNonNull: boolean;
  fieldNodesRef: string;
  pathSpecRef: string;
  suppressPrefix: string;
  preTryLines?: string[];
  tryBodyLines: string[];
}): string {
  const {
    varName,
    okVarName,
    isNonNull,
    fieldNodesRef,
    pathSpecRef,
    suppressPrefix,
    preTryLines,
    tryBodyLines,
  } = opts;

  const lines: string[] = [`let ${varName};`];
  if (preTryLines) {
    for (const line of preTryLines) {
      if (line) {
        lines.push(line);
      }
    }
  }
  if (!isNonNull) {
    lines.push(`let ${okVarName} = true;`);
  }
  lines.push(`try {`);
  for (const line of tryBodyLines) {
    if (line) {
      lines.push(`  ${line}`);
    }
  }
  lines.push(`} catch (err) {`);
  if (isNonNull) {
    lines.push(
      `  ${suppressPrefix}return recordError(err, ${fieldNodesRef}, ${pathSpecRef}, listIdx, errors, true);`,
    );
  } else {
    lines.push(`  ${okVarName} = false;`);
    lines.push(
      `  ${varName} = recordError(err, ${fieldNodesRef}, ${pathSpecRef}, listIdx, errors, false);`,
    );
  }
  lines.push(`}`);
  return lines.join("\n");
}

export function emitFieldResolution(
  ctx: CodegenContext,
  fieldDef: GraphQLField<any, any>,
  parentType: GraphQLObjectType,
  collected: CollectedField,
  pathSpec: PathSpec,
  listDepth: number,
  varName: string,
  okVarName: string,
  priorAsyncVars: string[] = [],
  convertedRootMap?: Map<Function, ConvertedRootBinding>,
): FieldResolutionResult {
  const { fieldName, fieldNodes } = collected;
  const isNonNull = isNonNullType(fieldDef.type);
  const fieldNodesRef = ctx.addRef(fieldNodes);
  const pathSpecRef = ctx.addRef(pathSpec);
  const resolveFn = fieldDef.resolve;
  const meta: CompiledResolverMeta | undefined = resolveFn
    ? (resolveFn as any)[TYPE_GRAPHQL_RESOLVER_META]
    : undefined;

  const unwrapped = unwrapOutputType(fieldDef.type);
  const needsInfoTpl =
    resolveFn === undefined ||
    meta === undefined ||
    meta.needsInfo ||
    isAbstractType(unwrapped) ||
    (isObjectType(unwrapped) && Boolean(unwrapped.isTypeOf));

  const infoTplRef = needsInfoTpl
    ? ctx.addRef({
        fieldName,
        fieldNodes,
        returnType: fieldDef.type,
        parentType,
        pathSpec,
        schema: ctx.schema,
        fragments: ctx.fragments,
        operation: ctx.operation,
      } satisfies InfoTemplate)
    : null;

  const fieldNode = fieldNodes[0];
  const { argsExpr, argsDeclCode, argsSetupCode } = prepareFieldArguments(
    fieldDef,
    fieldNode,
    meta,
    varName,
    ctx.nonNullOpVars,
    val => ctx.addRef(val),
  );

  const suppressPrefix =
    priorAsyncVars.length > 0
      ? `if (hasAsync) suppressRejections([${priorAsyncVars.join(", ")}]); `
      : "";

  const baseTryOpts = {
    varName,
    okVarName,
    isNonNull,
    fieldNodesRef,
    pathSpecRef,
    suppressPrefix,
  };

  // Case 1: TypeGraphQL basic property field with NO middlewares
  if (meta && meta.kind === "basic" && !meta.hasMiddlewares) {
    return {
      code: emitTryCatchField({
        ...baseTryOpts,
        tryBodyLines: [`${varName} = ${propAccess("src", meta.fieldName!)};`],
      }),
      isDefaultResolver: false,
      argsExpr,
      infoTplRef,
      fieldNodesRef,
      pathSpecRef,
    };
  }

  // Case 2: No resolve function (simpleResolvers: true or raw graphql-js)
  if (resolveFn === undefined) {
    return {
      code: emitTryCatchField({
        ...baseTryOpts,
        preTryLines: [argsDeclCode],
        tryBodyLines: [
          argsSetupCode,
          `${varName} = src != null ? ${propAccess("src", fieldName)} : undefined;`,
        ],
      }),
      isDefaultResolver: true,
      argsExpr,
      infoTplRef,
      fieldNodesRef,
      pathSpecRef,
    };
  }

  const convertedRootInfo =
    meta && !meta.hasMiddlewares && meta.rootTarget && convertedRootMap
      ? convertedRootMap.get(meta.rootTarget)
      : undefined;

  const ensureConvertedRootLine = convertedRootInfo
    ? `if (${convertedRootInfo.varName} === undefined) ${convertedRootInfo.varName} = ${convertedRootInfo.converterRef}(src);`
    : "";

  // Case 2b: Internal @ObjectType getter with NO middlewares (direct read on deduplicated root)
  if (
    meta &&
    meta.kind === "internal" &&
    meta.isGetter &&
    !meta.hasMiddlewares &&
    convertedRootInfo
  ) {
    return {
      code: emitTryCatchField({
        ...baseTryOpts,
        tryBodyLines: [
          ensureConvertedRootLine,
          `${varName} = ${propAccess(convertedRootInfo.varName, meta.fieldName!)};`,
        ],
      }),
      isDefaultResolver: false,
      argsExpr,
      infoTplRef,
      fieldNodesRef,
      pathSpecRef,
    };
  }

  // Case 2c: Direct 1-param @Root() handler or 0-param internal method with NO middlewares
  if (meta && meta.directRootInvoke && !meta.hasMiddlewares && convertedRootInfo) {
    const directRef = ctx.addRef(meta.directRootInvoke);
    return {
      code: emitTryCatchField({
        ...baseTryOpts,
        tryBodyLines: [
          ensureConvertedRootLine,
          `${varName} = ${directRef}(${convertedRootInfo.varName});`,
        ],
      }),
      isDefaultResolver: false,
      argsExpr,
      infoTplRef,
      fieldNodesRef,
      pathSpecRef,
    };
  }

  // Case 2d: Direct 2-param (@Root(), @Arg(simpleName)) handler with NO middlewares (zero args object alloc)
  if (
    meta &&
    meta.directRootArgInvoke &&
    meta.directArgName &&
    !meta.hasMiddlewares &&
    convertedRootInfo
  ) {
    const directArgExpr = tryCompileSingleArgValue(
      fieldDef,
      fieldNode,
      meta.directArgName,
      ctx.nonNullOpVars,
      val => ctx.addRef(val),
    );
    if (directArgExpr !== null) {
      const directRef = ctx.addRef(meta.directRootArgInvoke);
      return {
        code: emitTryCatchField({
          ...baseTryOpts,
          tryBodyLines: [
            ensureConvertedRootLine,
            `${varName} = ${directRef}(${convertedRootInfo.varName}, ${directArgExpr});`,
          ],
        }),
        isDefaultResolver: false,
        argsExpr: "EMPTY_ARGS",
        infoTplRef,
        fieldNodesRef,
        pathSpecRef,
      };
    }
  }

  const resolveRef = ctx.addRef(resolveFn);
  const srcExpr = convertedRootInfo ? convertedRootInfo.varName : "src";

  // Case 3: Compiled TypeGraphQL resolver that does NOT need info
  if (meta && !meta.needsInfo) {
    return {
      code: emitTryCatchField({
        ...baseTryOpts,
        preTryLines: [argsDeclCode],
        tryBodyLines: [
          ensureConvertedRootLine,
          argsSetupCode,
          `${varName} = ${resolveRef}(${srcExpr}, ${meta.needsArgs ? argsExpr : "EMPTY_ARGS"}, ctx, undefined);`,
        ],
      }),
      isDefaultResolver: false,
      argsExpr,
      infoTplRef,
      fieldNodesRef,
      pathSpecRef,
    };
  }

  // Case 4: Resolver needing full GraphQLResolveInfo
  const listIdxArg = listDepth === 0 ? "null" : "listIdx";
  return {
    code: emitTryCatchField({
      ...baseTryOpts,
      preTryLines: [argsDeclCode],
      tryBodyLines: [
        ensureConvertedRootLine,
        argsSetupCode,
        `${varName} = ${resolveRef}(${srcExpr}, ${argsExpr}, ctx, buildInfo(${infoTplRef!}, rootVal, vars, ${listIdxArg}));`,
      ],
    }),
    isDefaultResolver: false,
    argsExpr,
    infoTplRef,
    fieldNodesRef,
    pathSpecRef,
  };
}
