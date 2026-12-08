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
import { type ResolverExecutionPlan, getResolverPlan } from "@/resolvers/resolver-plan";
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
  const plan: ResolverExecutionPlan | undefined = getResolverPlan(resolveFn);

  const unwrapped = unwrapOutputType(fieldDef.type);
  const planNeedsInfo = plan === undefined || (plan.strategy === "handler" && plan.needsInfo);
  const needsInfoTpl =
    resolveFn === undefined ||
    planNeedsInfo ||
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
  const hasMiddlewares = plan === undefined || (plan.strategy === "handler" && plan.hasMiddlewares);
  const { argsExpr, argsDeclCode, argsSetupCode } = prepareFieldArguments(
    fieldDef,
    fieldNode,
    hasMiddlewares,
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

  // No resolve function (simpleResolvers: true or raw graphql-js)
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
    plan && plan.strategy !== "basic-property" && plan.rootConversion && convertedRootMap
      ? convertedRootMap.get(plan.rootConversion.target)
      : undefined;

  const ensureConvertedRootLine = convertedRootInfo
    ? `if (${convertedRootInfo.varName} === undefined) ${convertedRootInfo.varName} = ${convertedRootInfo.converterRef}(src);`
    : "";

  if (plan !== undefined) {
    switch (plan.strategy) {
      case "basic-property":
        return {
          code: emitTryCatchField({
            ...baseTryOpts,
            tryBodyLines: [`${varName} = ${propAccess("src", plan.fieldName)};`],
          }),
          isDefaultResolver: false,
          argsExpr,
          infoTplRef,
          fieldNodesRef,
          pathSpecRef,
        };

      case "internal-getter":
        if (convertedRootInfo) {
          return {
            code: emitTryCatchField({
              ...baseTryOpts,
              tryBodyLines: [
                ensureConvertedRootLine,
                `${varName} = ${propAccess(convertedRootInfo.varName, plan.fieldName)};`,
              ],
            }),
            isDefaultResolver: false,
            argsExpr,
            infoTplRef,
            fieldNodesRef,
            pathSpecRef,
          };
        }
        break;

      case "direct-root":
        if (convertedRootInfo) {
          const directRef = ctx.addRef(plan.invoke);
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
        break;

      case "direct-root-arg":
        if (convertedRootInfo) {
          const directArgExpr = tryCompileSingleArgValue(
            fieldDef,
            fieldNode,
            plan.argName,
            ctx.nonNullOpVars,
            val => ctx.addRef(val),
          );
          if (directArgExpr !== null) {
            const directRef = ctx.addRef(plan.invoke);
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
        break;

      case "handler":
        if (!plan.needsInfo) {
          const resolveRef = ctx.addRef(resolveFn);
          const srcExpr = convertedRootInfo ? convertedRootInfo.varName : "src";
          return {
            code: emitTryCatchField({
              ...baseTryOpts,
              preTryLines: [argsDeclCode],
              tryBodyLines: [
                ensureConvertedRootLine,
                argsSetupCode,
                `${varName} = ${resolveRef}(${srcExpr}, ${plan.needsArgs ? argsExpr : "EMPTY_ARGS"}, ctx, undefined);`,
              ],
            }),
            isDefaultResolver: false,
            argsExpr,
            infoTplRef,
            fieldNodesRef,
            pathSpecRef,
          };
        }
        break;

      // no default
    }
  }

  // Fallback for direct-root-arg with non-compilable arg or any handler needing full GraphQLResolveInfo
  const resolveRef = ctx.addRef(resolveFn);
  const srcExpr = convertedRootInfo ? convertedRootInfo.varName : "src";
  if (plan !== undefined && !planNeedsInfo) {
    return {
      code: emitTryCatchField({
        ...baseTryOpts,
        preTryLines: [argsDeclCode],
        tryBodyLines: [
          ensureConvertedRootLine,
          argsSetupCode,
          `${varName} = ${resolveRef}(${srcExpr}, ${argsExpr}, ctx, undefined);`,
        ],
      }),
      isDefaultResolver: false,
      argsExpr,
      infoTplRef,
      fieldNodesRef,
      pathSpecRef,
    };
  }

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
