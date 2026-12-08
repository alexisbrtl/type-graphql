import {
  type ArgumentNode,
  type DirectiveNode,
  type DocumentNode,
  type ExecutionResult,
  type FieldNode,
  type FragmentDefinitionNode,
  GraphQLBoolean,
  GraphQLError,
  type GraphQLField,
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  GraphQLString,
  Kind,
  type OperationDefinitionNode,
  type ResponsePath,
  type SelectionSetNode,
  type ValueNode,
  assertValidSchema,
  getArgumentValues,
  execute as graphqlExecute,
  isAbstractType,
  isEnumType,
  isInputType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  typeFromAST,
  valueFromAST,
} from "graphql";
import {
  type CompiledResolverMeta,
  TYPE_GRAPHQL_RESOLVER_META,
  TYPE_GRAPHQL_SIMPLE_RESOLVE_TYPE,
} from "@/resolvers/create";
import { type MaybePromise } from "@/typings";
import { isPromiseLike } from "@/utils/isPromiseLike";
import {
  EMPTY_ARGS,
  type InfoTemplate,
  type ObjectExecFn,
  type PathSpec,
  type RuntimeHelpers,
  buildExecutionResponse,
  coerceVariables,
  runtimeHelpers,
} from "./runtime-helpers";

export interface CompiledExecutionArgs {
  rootValue?: unknown;
  contextValue?: unknown;
  variableValues?: Record<string, unknown> | null;
}

export const EXECUTE_POSITIONAL = Symbol("TypeGraphQLExecutePositional");
export const EXECUTE_SYNC_POSITIONAL = Symbol("TypeGraphQLExecuteSyncPositional");

export interface CompiledQuery {
  execute: (args?: CompiledExecutionArgs) => MaybePromise<ExecutionResult>;
  executeSync: (args?: CompiledExecutionArgs) => ExecutionResult;
  [EXECUTE_POSITIONAL]?: (
    rootValue: unknown,
    contextValue: unknown,
    variableValues: Record<string, unknown> | null | undefined,
  ) => MaybePromise<ExecutionResult>;
  [EXECUTE_SYNC_POSITIONAL]?: (
    rootValue: unknown,
    contextValue: unknown,
    variableValues: Record<string, unknown> | null | undefined,
  ) => ExecutionResult;
}

export interface CompiledQueryError {
  errors: readonly GraphQLError[];
}

export function isCompiledQuery(
  result: CompiledQuery | CompiledQueryError,
): result is CompiledQuery {
  return "execute" in result;
}

interface VarCondition {
  varName: string;
  negate: boolean;
}

interface CollectedField {
  responseKey: string;
  fieldName: string;
  fieldNodes: FieldNode[];
  /** Empty array = always included. Otherwise OR of AND-groups. */
  conditionGroups: VarCondition[][];
  hasConditionalSubSelectionMerge: boolean;
}

const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propAccess(objExpr: string, propName: string): string {
  if (VALID_IDENTIFIER_RE.test(propName)) {
    return `${objExpr}.${propName}`;
  }
  return `${objExpr}[${JSON.stringify(propName)}]`;
}

function objLiteralKey(key: string): string {
  if (key === "__proto__") {
    return '["__proto__"]';
  }
  return JSON.stringify(key);
}

function unwrapOutputType(type: GraphQLOutputType): GraphQLOutputType {
  let current = type;
  while (isNonNullType(current) || isListType(current)) {
    current = current.ofType;
  }
  return current;
}

function valueNodeHasVariable(node: ValueNode): boolean {
  switch (node.kind) {
    case Kind.VARIABLE:
      return true;
    case Kind.LIST:
      for (const value of node.values) {
        if (valueNodeHasVariable(value)) {
          return true;
        }
      }
      return false;
    case Kind.OBJECT:
      for (const field of node.fields) {
        if (valueNodeHasVariable(field.value)) {
          return true;
        }
      }
      return false;
    default:
      return false;
  }
}

function fieldHasVariableArgs(fieldNode: FieldNode): boolean {
  const args = fieldNode.arguments;
  if (!args || args.length === 0) {
    return false;
  }
  for (const arg of args) {
    if (valueNodeHasVariable(arg.value)) {
      return true;
    }
  }
  return false;
}

function getDirectiveConditions(
  directives: readonly DirectiveNode[] | undefined,
): VarCondition[] | null {
  // Returns null if statically NEVER included; empty array if ALWAYS included; non-empty array of AND-conditions otherwise
  if (!directives || directives.length === 0) {
    return [];
  }
  const conditions: VarCondition[] = [];
  for (const dir of directives) {
    const dirName = dir.name.value;
    if (dirName === "skip" || dirName === "include") {
      const ifArg: ArgumentNode | undefined = dir.arguments?.find(a => a.name.value === "if");
      if (ifArg) {
        const isSkip = dirName === "skip";
        if (ifArg.value.kind === Kind.BOOLEAN) {
          const boolVal = ifArg.value.value;
          if ((isSkip && boolVal) || (!isSkip && !boolVal)) {
            return null;
          }
        } else if (ifArg.value.kind === Kind.VARIABLE) {
          conditions.push({
            varName: ifArg.value.name.value,
            negate: isSkip,
          });
        }
      }
    }
  }
  return conditions;
}

function conditionsEqual(a: VarCondition[], b: VarCondition[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].varName !== b[i].varName || a[i].negate !== b[i].negate) {
      return false;
    }
  }
  return true;
}

function emitConditionExpr(conditionGroups: VarCondition[][]): string {
  if (conditionGroups.length === 0) {
    return "true";
  }
  return conditionGroups
    .map(group => {
      if (group.length === 0) {
        return "true";
      }
      return `(${group
        .map(c => {
          const access = `vars[${JSON.stringify(c.varName)}]`;
          return c.negate ? `!${access}` : `Boolean(${access})`;
        })
        .join(" && ")})`;
    })
    .join(" || ");
}

function buildPathSpec(keys: Array<string | null>, types: Array<string | undefined>): PathSpec {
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

function doesFragmentTypeApply(
  schema: GraphQLSchema,
  objectType: GraphQLObjectType,
  typeConditionName: string | undefined,
): boolean {
  if (!typeConditionName) {
    return true;
  }
  const conditionalType = schema.getType(typeConditionName);
  if (!conditionalType) {
    return false;
  }
  if (conditionalType === objectType) {
    return true;
  }
  if (isAbstractType(conditionalType)) {
    return schema.isSubType(conditionalType, objectType);
  }
  return false;
}

function combineConditions(
  inheritedConditions: VarCondition[],
  directiveConditions: VarCondition[],
): VarCondition[] {
  if (inheritedConditions.length === 0) {
    return directiveConditions;
  }
  if (directiveConditions.length === 0) {
    return inheritedConditions;
  }
  return [...inheritedConditions, ...directiveConditions];
}

function compileVariableCoercer(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode,
):
  | ((rawVars: Record<string, unknown> | null | undefined) => Record<string, unknown> | null)
  | null {
  const varDefs = operation.variableDefinitions;
  if (!varDefs || varDefs.length === 0) {
    return null;
  }

  const refs: any[] = [];
  const lines: string[] = [];
  let hasOptionalOmitted = false;
  const entries: Array<{ name: string; varId: string }> = [];

  for (let i = 0; i < varDefs.length; i += 1) {
    const varDef = varDefs[i];
    const varName = varDef.variable.name.value;
    const varType = typeFromAST(schema, varDef.type);
    if (!varType || !isInputType(varType)) {
      return null;
    }
    const isNonNull = isNonNullType(varType);
    const innerType = isNonNull ? varType.ofType : varType;
    if (
      innerType !== GraphQLString &&
      innerType !== GraphQLInt &&
      innerType !== GraphQLFloat &&
      innerType !== GraphQLBoolean &&
      innerType !== GraphQLID
    ) {
      return null;
    }

    const hasDefault = varDef.defaultValue !== undefined;
    const defaultVal = hasDefault ? valueFromAST(varDef.defaultValue, varType) : undefined;
    if (!isNonNull && !hasDefault) {
      hasOptionalOmitted = true;
    }

    const varId = `v${i}`;
    const propExpr = propAccess("rawVars", varName);
    lines.push(`let ${varId} = rawVars != null ? ${propExpr} : undefined;`);
    lines.push(`if (${varId} === undefined) {`);
    if (hasDefault) {
      const defRefIdx = refs.length;
      refs.push(defaultVal);
      lines.push(`  ${varId} = refs[${defRefIdx}];`);
    } else if (isNonNull) {
      lines.push(`  return null;`);
    }
    lines.push(`} else if (${varId} === null) {`);
    if (isNonNull) {
      lines.push(`  return null;`);
    }
    lines.push(`} else {`);
    if (innerType === GraphQLString) {
      lines.push(`  if (typeof ${varId} !== "string") return null;`);
    } else if (innerType === GraphQLBoolean) {
      lines.push(`  if (typeof ${varId} !== "boolean") return null;`);
    } else if (innerType === GraphQLInt) {
      lines.push(`  if (typeof ${varId} !== "number" || (${varId} | 0) !== ${varId}) return null;`);
    } else if (innerType === GraphQLFloat) {
      lines.push(`  if (typeof ${varId} !== "number" || !Number.isFinite(${varId})) return null;`);
    } else if (innerType === GraphQLID) {
      lines.push(`  if (typeof ${varId} !== "string") {`);
      lines.push(`    if (typeof ${varId} === "number" && Number.isInteger(${varId})) {`);
      lines.push(`      ${varId} = String(${varId});`);
      lines.push(`    } else { return null; }`);
      lines.push(`  }`);
    }
    lines.push(`}`);

    entries.push({ name: varName, varId });
  }

  if (!hasOptionalOmitted) {
    const props = entries.map(e => `${objLiteralKey(e.name)}: ${e.varId}`).join(", ");
    lines.push(`return { ${props} };`);
  } else {
    lines.push(`const out = {};`);
    for (const e of entries) {
      lines.push(`if (${e.varId} !== undefined) out[${JSON.stringify(e.name)}] = ${e.varId};`);
    }
    lines.push(`return out;`);
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const factory = new Function(
      "refs",
      `"use strict"; return function(rawVars) {\n${lines.join("\n")}\n};`,
    ) as (
      r: any[],
    ) => (rawVars: Record<string, unknown> | null | undefined) => Record<string, unknown> | null;
    return factory(refs);
  } catch {
    return null;
  }
}

class QueryCompiler {
  private refs: any[] = [];

  private fnBodies: string[] = [];

  private fnCounter = 0;

  private needsFallback = false;

  private readonly nonNullOpVars: Set<string>;

  constructor(
    private readonly schema: GraphQLSchema,
    private readonly operation: OperationDefinitionNode,
    private readonly fragments: Record<string, FragmentDefinitionNode>,
  ) {
    this.nonNullOpVars = new Set<string>();
    if (operation.variableDefinitions) {
      for (const varDef of operation.variableDefinitions) {
        if (varDef.type.kind === Kind.NON_NULL_TYPE || varDef.defaultValue !== undefined) {
          this.nonNullOpVars.add(varDef.variable.name.value);
        }
      }
    }
  }

  private addRef(val: any): string {
    const idx = this.refs.length;
    this.refs.push(val);
    return `r${idx}`;
  }

  private nextFnName(prefix: string): string {
    const idx = this.fnCounter;
    this.fnCounter += 1;
    return `${prefix}_${idx}`;
  }

  private collectFields(
    objectType: GraphQLObjectType,
    selectionSets: readonly SelectionSetNode[],
  ): CollectedField[] {
    const fieldsMap = new Map<string, CollectedField>();
    const visitedFragments = new Set<string>();

    const visitSelectionSet = (
      selectionSet: SelectionSetNode,
      inheritedConditions: VarCondition[],
    ) => {
      for (const selection of selectionSet.selections) {
        const directiveConditions = getDirectiveConditions(selection.directives);
        if (directiveConditions !== null) {
          const combinedConditions = combineConditions(inheritedConditions, directiveConditions);

          if (selection.kind === Kind.FIELD) {
            const responseKey = selection.alias ? selection.alias.value : selection.name.value;
            const fieldName = selection.name.value;
            const existing = fieldsMap.get(responseKey);
            if (!existing) {
              fieldsMap.set(responseKey, {
                responseKey,
                fieldName,
                fieldNodes: [selection],
                conditionGroups: combinedConditions.length === 0 ? [] : [combinedConditions],
                hasConditionalSubSelectionMerge: false,
              });
            } else {
              if (
                selection.selectionSet &&
                (existing.conditionGroups.length > 0 || combinedConditions.length > 0)
              ) {
                const sameCondition =
                  existing.conditionGroups.length === 1 &&
                  combinedConditions.length > 0 &&
                  conditionsEqual(existing.conditionGroups[0], combinedConditions);
                if (!sameCondition) {
                  existing.hasConditionalSubSelectionMerge = true;
                }
              }
              existing.fieldNodes.push(selection);
              if (combinedConditions.length === 0) {
                existing.conditionGroups = [];
              } else if (existing.conditionGroups.length > 0) {
                existing.conditionGroups.push(combinedConditions);
              }
            }
          } else if (selection.kind === Kind.INLINE_FRAGMENT) {
            const typeName = selection.typeCondition?.name.value;
            if (doesFragmentTypeApply(this.schema, objectType, typeName)) {
              visitSelectionSet(selection.selectionSet, combinedConditions);
            }
          } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
            const fragName = selection.name.value;
            const fragKey =
              combinedConditions.length === 0
                ? fragName
                : `${fragName}:${combinedConditions
                    .map(c => `${c.negate ? "!" : ""}${c.varName}`)
                    .join("&")}`;
            if (!visitedFragments.has(fragKey)) {
              visitedFragments.add(fragKey);
              const fragment = this.fragments[fragName];
              if (fragment) {
                const fragType = typeFromAST(this.schema, fragment.typeCondition);
                if (
                  fragType === objectType ||
                  (fragType &&
                    isAbstractType(fragType) &&
                    this.schema.isSubType(fragType, objectType))
                ) {
                  visitSelectionSet(fragment.selectionSet, combinedConditions);
                }
              }
            }
          }
        }
      }
    };

    for (const selectionSet of selectionSets) {
      visitSelectionSet(selectionSet, []);
    }

    return Array.from(fieldsMap.values());
  }

  private tryCompileVariableArgs(
    fieldDef: GraphQLField<any, any>,
    fieldNode: FieldNode,
  ): string | null {
    const argNodesMap = new Map<string, ArgumentNode>();
    if (fieldNode.arguments) {
      for (const argNode of fieldNode.arguments) {
        argNodesMap.set(argNode.name.value, argNode);
      }
    }

    const literalProps: string[] = [];

    for (const argDef of fieldDef.args) {
      const argNode = argNodesMap.get(argDef.name);
      if (!argNode) {
        if (argDef.defaultValue !== undefined) {
          const defRef = this.addRef(argDef.defaultValue);
          literalProps.push(`${objLiteralKey(argDef.name)}: ${defRef}`);
        } else if (isNonNullType(argDef.type)) {
          return null;
        }
      } else if (!valueNodeHasVariable(argNode.value)) {
        const val = valueFromAST(argNode.value, argDef.type);
        if (val === undefined && isNonNullType(argDef.type)) {
          return null;
        }
        if (val !== undefined) {
          const valRef = this.addRef(val);
          literalProps.push(`${objLiteralKey(argDef.name)}: ${valRef}`);
        }
      } else if (argNode.value.kind === Kind.VARIABLE) {
        const varName = argNode.value.name.value;
        const varGuaranteedPresent = this.nonNullOpVars.has(varName);
        if (isNonNullType(argDef.type) && !varGuaranteedPresent) {
          return null;
        }
        const varExpr = propAccess("vars", varName);
        if (argDef.defaultValue !== undefined) {
          const defRef = this.addRef(argDef.defaultValue);
          literalProps.push(
            `${objLiteralKey(argDef.name)}: ${varExpr} !== undefined ? ${varExpr} : ${defRef}`,
          );
        } else if (varGuaranteedPresent) {
          literalProps.push(`${objLiteralKey(argDef.name)}: ${varExpr}`);
        } else {
          // Optional variable without default: fall back so omitted key isn't set to undefined
          return null;
        }
      } else {
        // Complex ListValue / ObjectValue with nested variables
        return null;
      }
    }

    return `{ ${literalProps.join(", ")} }`;
  }

  private tryCompileSingleArgValue(
    fieldDef: GraphQLField<any, any>,
    fieldNode: FieldNode,
    argName: string,
  ): string | null {
    if (fieldDef.args.length !== 1 || fieldDef.args[0].name !== argName) {
      return null;
    }
    const argDef = fieldDef.args[0];
    const argNode = fieldNode.arguments?.find(a => a.name.value === argName);
    if (!argNode) {
      if (argDef.defaultValue !== undefined) {
        return this.addRef(argDef.defaultValue);
      }
      if (isNonNullType(argDef.type)) {
        return null;
      }
      return "undefined";
    }
    if (!valueNodeHasVariable(argNode.value)) {
      const val = valueFromAST(argNode.value, argDef.type);
      if (val === undefined && isNonNullType(argDef.type)) {
        return null;
      }
      return val === undefined ? "undefined" : this.addRef(val);
    }
    if (argNode.value.kind === Kind.VARIABLE) {
      const varName = argNode.value.name.value;
      const varGuaranteedPresent = this.nonNullOpVars.has(varName);
      if (isNonNullType(argDef.type) && !varGuaranteedPresent) {
        return null;
      }
      const varAccess = `vars[${JSON.stringify(varName)}]`;
      if (argDef.defaultValue !== undefined) {
        const defRef = this.addRef(argDef.defaultValue);
        return `(${varAccess} !== undefined ? ${varAccess} : ${defRef})`;
      }
      return varAccess;
    }
    return null;
  }

  private emitFieldResolution(
    fieldDef: GraphQLField<any, any>,
    parentType: GraphQLObjectType,
    collected: CollectedField,
    pathSpec: PathSpec,
    listDepth: number,
    varName: string,
    okVarName: string,
    priorAsyncVars: string[] = [],
    convertedRootMap?: Map<Function, { varName: string; converterRef: string }>,
  ): {
    code: string;
    isDefaultResolver: boolean;
    argsExpr: string;
    infoTplRef: string | null;
    fieldNodesRef: string;
    pathSpecRef: string;
  } {
    const { fieldName, fieldNodes } = collected;
    const isNonNull = isNonNullType(fieldDef.type);
    const fieldNodesRef = this.addRef(fieldNodes);
    const pathSpecRef = this.addRef(pathSpec);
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
      ? this.addRef({
          fieldName,
          fieldNodes,
          returnType: fieldDef.type,
          parentType,
          pathSpec,
          schema: this.schema,
          fragments: this.fragments,
          operation: this.operation,
        } satisfies InfoTemplate)
      : null;

    const hasSchemaArgs = fieldDef.args.length > 0;
    const fieldNode = fieldNodes[0];
    let argsExpr = "EMPTY_ARGS";
    let argsDeclCode = "";
    let argsSetupCode = "";

    if (hasSchemaArgs) {
      let useRuntimeArgs = fieldHasVariableArgs(fieldNode);
      let staticArgs: Record<string, any> | undefined;
      if (!useRuntimeArgs) {
        try {
          staticArgs = getArgumentValues(fieldDef, fieldNode, {});
        } catch {
          useRuntimeArgs = true;
        }
      }
      if (useRuntimeArgs) {
        const compiledVarArgs = this.tryCompileVariableArgs(fieldDef, fieldNode);
        if (compiledVarArgs !== null) {
          argsExpr = `${varName}_args`;
          argsDeclCode = `let ${argsExpr};\n`;
          argsSetupCode = `${argsExpr} = ${compiledVarArgs};\n`;
        } else {
          const fieldDefRef = this.addRef(fieldDef);
          const fieldNodeRef = this.addRef(fieldNode);
          argsExpr = `${varName}_args`;
          argsDeclCode = `let ${argsExpr};\n`;
          argsSetupCode = `${argsExpr} = getArgs(${fieldDefRef}, ${fieldNodeRef}, vars);\n`;
        }
      } else {
        const staticKeys = Object.keys(staticArgs!);
        if (staticKeys.length === 0) {
          argsExpr = meta && !meta.hasMiddlewares ? "EMPTY_ARGS" : "{}";
        } else if (meta && !meta.hasMiddlewares) {
          argsExpr = this.addRef(staticArgs);
        } else {
          const staticArgsRef = this.addRef(staticArgs);
          argsExpr = `{ ...${staticArgsRef} }`;
        }
      }
    } else if (meta === undefined || meta.hasMiddlewares) {
      argsExpr = "{}";
    }

    const lines: string[] = [];
    const suppressPrefix =
      priorAsyncVars.length > 0
        ? `if (hasAsync) suppressRejections([${priorAsyncVars.join(", ")}]); `
        : "";

    // Case 1: TypeGraphQL basic property field with NO middlewares
    if (meta && meta.kind === "basic" && !meta.hasMiddlewares) {
      const propExpr = propAccess("src", meta.fieldName!);
      lines.push(`let ${varName};`);
      if (!isNonNull) {
        lines.push(`let ${okVarName} = true;`);
      }
      lines.push(`try {`);
      lines.push(`  ${varName} = ${propExpr};`);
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
      return {
        code: lines.join("\n"),
        isDefaultResolver: false,
        argsExpr,
        infoTplRef,
        fieldNodesRef,
        pathSpecRef,
      };
    }

    // Case 2: No resolve function (simpleResolvers: true or raw graphql-js)
    if (resolveFn === undefined) {
      const propExpr = propAccess("src", fieldName);
      lines.push(`let ${varName};`);
      if (argsDeclCode) {
        lines.push(argsDeclCode.trim());
      }
      if (!isNonNull) {
        lines.push(`let ${okVarName} = true;`);
      }
      lines.push(`try {`);
      if (argsSetupCode) {
        lines.push(`  ${argsSetupCode.trim()}`);
      }
      lines.push(`  ${varName} = src != null ? ${propExpr} : undefined;`);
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
      return {
        code: lines.join("\n"),
        isDefaultResolver: true,
        argsExpr,
        infoTplRef,
        fieldNodesRef,
        pathSpecRef,
      };
    }

    // Case 2b: Internal @ObjectType getter with NO middlewares (direct property read on deduplicated converted root)
    const convertedRootInfo =
      meta && !meta.hasMiddlewares && meta.rootTarget && convertedRootMap
        ? convertedRootMap.get(meta.rootTarget)
        : undefined;

    if (
      meta &&
      meta.kind === "internal" &&
      meta.isGetter &&
      !meta.hasMiddlewares &&
      convertedRootInfo
    ) {
      const propExpr = propAccess(convertedRootInfo.varName, meta.fieldName!);
      lines.push(`let ${varName};`);
      if (!isNonNull) {
        lines.push(`let ${okVarName} = true;`);
      }
      lines.push(`try {`);
      lines.push(
        `  if (${convertedRootInfo.varName} === undefined) ${convertedRootInfo.varName} = ${convertedRootInfo.converterRef}(src);`,
      );
      lines.push(`  ${varName} = ${propExpr};`);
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
      return {
        code: lines.join("\n"),
        isDefaultResolver: false,
        argsExpr,
        infoTplRef,
        fieldNodesRef,
        pathSpecRef,
      };
    }

    // Case 2c: Direct 1-param @Root() handler or 0-param internal method with NO middlewares
    if (meta && meta.directRootInvoke && !meta.hasMiddlewares && convertedRootInfo) {
      const directRef = this.addRef(meta.directRootInvoke);
      lines.push(`let ${varName};`);
      if (!isNonNull) {
        lines.push(`let ${okVarName} = true;`);
      }
      lines.push(`try {`);
      lines.push(
        `  if (${convertedRootInfo.varName} === undefined) ${convertedRootInfo.varName} = ${convertedRootInfo.converterRef}(src);`,
      );
      lines.push(`  ${varName} = ${directRef}(${convertedRootInfo.varName});`);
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
      return {
        code: lines.join("\n"),
        isDefaultResolver: false,
        argsExpr,
        infoTplRef,
        fieldNodesRef,
        pathSpecRef,
      };
    }

    // Case 2d: Direct 2-param (@Root(), @Arg(simpleName)) handler with NO middlewares (zero args object alloc!)
    if (
      meta &&
      meta.directRootArgInvoke &&
      meta.directArgName &&
      !meta.hasMiddlewares &&
      convertedRootInfo
    ) {
      const directArgExpr = this.tryCompileSingleArgValue(fieldDef, fieldNode, meta.directArgName);
      if (directArgExpr !== null) {
        const directRef = this.addRef(meta.directRootArgInvoke);
        lines.push(`let ${varName};`);
        if (!isNonNull) {
          lines.push(`let ${okVarName} = true;`);
        }
        lines.push(`try {`);
        lines.push(
          `  if (${convertedRootInfo.varName} === undefined) ${convertedRootInfo.varName} = ${convertedRootInfo.converterRef}(src);`,
        );
        lines.push(`  ${varName} = ${directRef}(${convertedRootInfo.varName}, ${directArgExpr});`);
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
        return {
          code: lines.join("\n"),
          isDefaultResolver: false,
          argsExpr: "EMPTY_ARGS",
          infoTplRef,
          fieldNodesRef,
          pathSpecRef,
        };
      }
    }

    // Case 3: Compiled TypeGraphQL resolver that does NOT need info
    const resolveRef = this.addRef(resolveFn);
    if (meta && !meta.needsInfo) {
      const srcExpr = convertedRootInfo ? convertedRootInfo.varName : "src";
      lines.push(`let ${varName};`);
      if (argsDeclCode) {
        lines.push(argsDeclCode.trim());
      }
      if (!isNonNull) {
        lines.push(`let ${okVarName} = true;`);
      }
      lines.push(`try {`);
      if (convertedRootInfo) {
        lines.push(
          `  if (${convertedRootInfo.varName} === undefined) ${convertedRootInfo.varName} = ${convertedRootInfo.converterRef}(src);`,
        );
      }
      if (argsSetupCode) {
        lines.push(`  ${argsSetupCode.trim()}`);
      }
      lines.push(
        `  ${varName} = ${resolveRef}(${srcExpr}, ${meta.needsArgs ? argsExpr : "EMPTY_ARGS"}, ctx, undefined);`,
      );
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
      return {
        code: lines.join("\n"),
        isDefaultResolver: false,
        argsExpr,
        infoTplRef,
        fieldNodesRef,
        pathSpecRef,
      };
    }

    // Case 4: Resolver needing full GraphQLResolveInfo
    const listIdxArg = listDepth === 0 ? "null" : "listIdx";
    const srcExpr = convertedRootInfo ? convertedRootInfo.varName : "src";
    lines.push(`let ${varName};`);
    if (argsDeclCode) {
      lines.push(argsDeclCode.trim());
    }
    if (!isNonNull) {
      lines.push(`let ${okVarName} = true;`);
    }
    lines.push(`try {`);
    if (convertedRootInfo) {
      lines.push(
        `  if (${convertedRootInfo.varName} === undefined) ${convertedRootInfo.varName} = ${convertedRootInfo.converterRef}(src);`,
      );
    }
    if (argsSetupCode) {
      lines.push(`  ${argsSetupCode.trim()}`);
    }
    lines.push(
      `  ${varName} = ${resolveRef}(${srcExpr}, ${argsExpr}, ctx, buildInfo(${infoTplRef!}, rootVal, vars, ${listIdxArg}));`,
    );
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
    return {
      code: lines.join("\n"),
      isDefaultResolver: false,
      argsExpr,
      infoTplRef,
      fieldNodesRef,
      pathSpecRef,
    };
  }

  private emitValueCompletion(opts: {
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
    directAsync?: {
      responseKey: string;
      decls: string[];
      handlers: string[];
    };
  }): string {
    const {
      varName,
      outputType,
      parentTypeName,
      fieldName,
      fieldNodes,
      fieldNodesRef,
      pathKeys,
      pathTypes,
      pathSpecRef,
      listDepth,
      isDefaultResolver,
      argsExpr,
      infoTplRef,
      hasAsyncVar,
      onNonNullErr,
      inBatchList,
      directAsync,
    } = opts;

    const isNonNull = isNonNullType(outputType);
    const innerType = isNonNull ? outputType.ofType : outputType;
    const parentNameLit = JSON.stringify(parentTypeName);
    const fieldNameLit = JSON.stringify(fieldName);
    const listIdxArg = listDepth === 0 ? "null" : "listIdx";
    const infoArg = infoTplRef ?? "null";
    const outProp = directAsync ? propAccess("out", directAsync.responseKey) : "";
    const outKeyLit = directAsync ? JSON.stringify(directAsync.responseKey) : "";

    const emitWrappedBatchHandler = (): string => {
      const hName = this.nextFnName("hw");
      this.fnBodies.push(
        [
          `function ${hName}(b, out, v) {`,
          `  if (v === NON_NULL_ERR) {`,
          isNonNull ? `    b.fail(out);` : `    ${outProp} = null;`,
          `  } else {`,
          `    ${outProp} = v;`,
          `  }`,
          `}`,
        ].join("\n"),
      );
      return hName;
    };

    const pushWrappedPromiseHandler = () => {
      if (!directAsync) {
        return;
      }
      const hName = emitWrappedBatchHandler();
      directAsync.handlers.push(
        `if (isPromise(${varName})) b.push(${varName}, out, ${hName}, savedIdx);`,
      );
    };

    // 1. Scalar types
    if (isScalarType(innerType)) {
      const scalarRef = this.addRef(innerType);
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

      // Direct-fill async scalar fast path via static wave-batch handler (zero closures!)
      if (directAsync && !isDefaultResolver && fastCheck !== null && fastCheckV !== null) {
        const hName = this.nextFnName("hs");
        this.fnBodies.push(
          [
            `function ${hName}(b, out, v, rej, savedIdx) {`,
            `  if (rej) {`,
            `    const c = recordError(v, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors, ${isNonNull});`,
            `    if (c === NON_NULL_ERR) { b.fail(out); } else { ${outProp} = null; }`,
            `  } else if (${fastCheckV}) {`,
            `    ${outProp} = v;`,
            `  } else {`,
            `    const c = completeScalarSync(${scalarRef}, v, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors);`,
            `    if (c === NON_NULL_ERR) { b.fail(out); } else { ${outProp} = c; }`,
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

    // 2. Enum types
    if (isEnumType(innerType)) {
      const enumRef = this.addRef(innerType);
      const enumMap = new Map<unknown, string>();
      for (const enumVal of innerType.getValues()) {
        enumMap.set(enumVal.value, enumVal.name);
      }
      const enumMapRef = this.addRef(enumMap);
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

    // 3. Object types
    if (isObjectType(innerType)) {
      const subSelectionSets: SelectionSetNode[] = [];
      for (const node of fieldNodes) {
        if (node.selectionSet) {
          subSelectionSets.push(node.selectionSet);
        }
      }
      const objFnName = this.compileObjectType(
        innerType,
        subSelectionSets,
        pathKeys,
        pathTypes,
        listDepth,
      );
      const objTypeRef = this.addRef(innerType);
      const slowCall = `${varName} = completeObjectSlow(${objTypeRef}, ${objFnName}, ${varName}, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, ctx, rootVal, vars, errors, ${isDefaultResolver}, src, ${argsExpr}, ${infoArg}, ${listDepth});`;

      if (innerType.isTypeOf) {
        pushWrappedPromiseHandler();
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

      if (directAsync && !isDefaultResolver) {
        const rawFlag = `${varName}_raw`;
        const batchedFlag = `${varName}_batched`;
        directAsync.decls.push(`let ${rawFlag} = false;`);
        directAsync.decls.push(`let ${batchedFlag} = false;`);
        const hWrap = emitWrappedBatchHandler();
        const hObj = this.nextFnName("ho");
        const resolvedNullBranch = isNonNull
          ? `recordNonNullError(${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors); b.fail(out);`
          : `${outProp} = null;`;

        this.fnBodies.push(
          [
            `function ${hObj}(b, out, v, rej, savedIdx) {`,
            `  if (rej) {`,
            `    const c = recordError(v, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors, ${isNonNull});`,
            `    if (c === NON_NULL_ERR) { b.fail(out); } else { ${outProp} = null; }`,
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
            isNonNull ? `      b.fail(out);` : `      ${outProp} = null;`,
            `    } else if (isPromise(c)) {`,
            `      b.push(c, out, ${hWrap}, savedIdx);`,
            `    } else {`,
            `      ${outProp} = c;`,
            `      if (b.promises.length > before) b.link(c, out, ${outKeyLit}, ${isNonNull});`,
            `    }`,
            `    return;`,
            `  }`,
            `  const c = completeObjectSync(${objTypeRef}, ${objFnName}, v, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.ctx, b.rootVal, b.vars, b.errors, ${infoArg}, ${listDepth});`,
            `  if (isPromise(c)) {`,
            `    b.push(c, out, ${hWrap}, savedIdx);`,
            `  } else if (c === NON_NULL_ERR) {`,
            isNonNull ? `    b.fail(out);` : `    ${outProp} = null;`,
            `  } else {`,
            `    ${outProp} = c;`,
            `  }`,
            `}`,
          ].join("\n"),
        );

        directAsync.handlers.push(
          [
            `if (${rawFlag}) {`,
            `  b.push(${varName}, out, ${hObj}, savedIdx);`,
            `} else if (${batchedFlag}) {`,
            `  b.link(${varName}, out, ${outKeyLit}, ${isNonNull});`,
            `} else if (isPromise(${varName})) {`,
            `  b.push(${varName}, out, ${hWrap}, savedIdx);`,
            `}`,
          ].join("\n"),
        );

        // At listDepth === 0, only pass activeBatch (not DEFER_BATCH) so sync root/nested objects
        // skip the AsyncBatch constructor check completely. Inside lists (listDepth > 0), pass
        // activeBatch || DEFER_BATCH so entire subtrees share one flat AsyncBatch wave.
        if (listDepth === 0) {
          return [
            `if (${varName} == null) {`,
            `  ${nullBranch}`,
            `} else if (typeof ${varName} === "object" && typeof ${varName}.then !== "function" && !(${varName} instanceof Error)) {`,
            `  const ${varName}_b = typeof activeBatch === "object" ? activeBatch.promises.length : -1;`,
            `  ${varName} = ${objFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxArg}, activeBatch);`,
            `  if (${varName} === NON_NULL_ERR) {`,
            `    ${nonNullBubbleBranch}`,
            `  } else if (${varName}_b >= 0) {`,
            `    if (activeBatch.promises.length > ${varName}_b) {`,
            `      ${batchedFlag} = true;`,
            `      ${hasAsyncVar} = true;`,
            `    } else if (isPromise(${varName})) {`,
            `      ${hasAsyncVar} = true;`,
            `    }`,
            `  } else if (isPromise(${varName})) {`,
            `    ${hasAsyncVar} = true;`,
            `  }`,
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

        return [
          `if (${varName} == null) {`,
          `  ${nullBranch}`,
          `} else if (typeof ${varName} === "object" && typeof ${varName}.then !== "function" && !(${varName} instanceof Error)) {`,
          `  const ${varName}_b = typeof activeBatch === "object" ? activeBatch.promises.length : -1;`,
          `  ${varName} = ${objFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxArg}, activeBatch || DEFER_BATCH);`,
          `  if (${varName} === NON_NULL_ERR) {`,
          `    ${nonNullBubbleBranch}`,
          `  } else if (${varName}_b === -1) {`,
          `    if (${varName}.constructor === AsyncBatch) {`,
          `      activeBatch = ${varName};`,
          `      ${varName} = activeBatch.value;`,
          `      ${batchedFlag} = true;`,
          `      ${hasAsyncVar} = true;`,
          `    } else if (isPromise(${varName})) {`,
          `      ${hasAsyncVar} = true;`,
          `    }`,
          `  } else if (activeBatch.promises.length > ${varName}_b) {`,
          `    ${batchedFlag} = true;`,
          `    ${hasAsyncVar} = true;`,
          `  } else if (isPromise(${varName})) {`,
          `    ${hasAsyncVar} = true;`,
          `  }`,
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
        const asyncNullableWrap = isNonNull
          ? ""
          : `${varName} = ${varName}.then(r => (r === NON_NULL_ERR ? null : r));\n      `;
        return [
          `if (${varName} == null) {`,
          `  ${nullBranch}`,
          `} else if (typeof ${varName} === "object" && typeof ${varName}.then !== "function" && !(${varName} instanceof Error)) {`,
          `  const ${varName}_b = typeof activeBatch === "object" ? activeBatch.promises.length : -1;`,
          `  ${varName} = ${objFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxArg}, activeBatch || DEFER_BATCH);`,
          `  if (${varName} === NON_NULL_ERR) {`,
          `    ${nonNullBubbleBranch}`,
          `  } else if (${varName}_b === -1) {`,
          `    if (${varName}.constructor === AsyncBatch) {`,
          `      activeBatch = ${varName};`,
          `      ${varName} = activeBatch.value;`,
          `      activeBatch.link(${varName}, out, i, ${isNonNull});`,
          `      ${hasAsyncVar} = true;`,
          `    } else if (isPromise(${varName})) {`,
          `      ${asyncNullableWrap}hasLegacyAsync = true;`,
          `    }`,
          `  } else if (activeBatch.promises.length > ${varName}_b) {`,
          `    activeBatch.link(${varName}, out, i, ${isNonNull});`,
          `    ${hasAsyncVar} = true;`,
          `  } else if (isPromise(${varName})) {`,
          `    ${asyncNullableWrap}hasLegacyAsync = true;`,
          `  }`,
          `} else {`,
          `  ${slowCall}`,
          ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
          `  if (isPromise(${varName})) hasLegacyAsync = true;`,
          `}`,
        ].join("\n");
      }

      pushWrappedPromiseHandler();
      const asyncNullableWrap = isNonNull
        ? ""
        : `${varName} = ${varName}.then(r => (r === NON_NULL_ERR ? null : r));\n    `;

      return [
        `if (${varName} == null) {`,
        `  ${nullBranch}`,
        `} else if (typeof ${varName} === "object" && typeof ${varName}.then !== "function" && !(${varName} instanceof Error)) {`,
        `  ${varName} = ${objFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxArg});`,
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

    // 4. Abstract types (Interface / Union)
    if (isAbstractType(innerType)) {
      pushWrappedPromiseHandler();
      const subSelectionSets: SelectionSetNode[] = [];
      for (const node of fieldNodes) {
        if (node.selectionSet) {
          subSelectionSets.push(node.selectionSet);
        }
      }
      const possibleTypes = this.schema.getPossibleTypes(innerType);
      const possibleFnMapEntries: string[] = [];
      for (const concreteType of possibleTypes) {
        const objFnName = this.compileObjectType(
          concreteType,
          subSelectionSets,
          pathKeys,
          pathTypes,
          listDepth,
        );
        possibleFnMapEntries.push(`${JSON.stringify(concreteType.name)}: ${objFnName}`);
      }
      const possibleMapVar = this.nextFnName("ptm");
      this.fnBodies.push(`const ${possibleMapVar} = { ${possibleFnMapEntries.join(", ")} };`);
      const abstractRef = this.addRef(innerType);
      const slowInfoRef =
        infoTplRef ??
        this.addRef({
          fieldName,
          fieldNodes,
          returnType: outputType,
          parentType: this.schema.getType(parentTypeName) as GraphQLObjectType,
          pathSpec: buildPathSpec(pathKeys, pathTypes),
          schema: this.schema,
          fragments: this.fragments,
          operation: this.operation,
        } satisfies InfoTemplate);

      const hasSimpleResolveType =
        innerType.resolveType !== undefined &&
        Boolean((innerType.resolveType as any)[TYPE_GRAPHQL_SIMPLE_RESOLVE_TYPE]);

      const nullBranch = isNonNull
        ? `recordNonNullError(${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, ${listIdxArg}, errors); ${onNonNullErr}`
        : `${varName} = null;`;

      if (hasSimpleResolveType) {
        const resolveTypeRef = this.addRef(innerType.resolveType);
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

    // 5. List types
    if (isListType(innerType)) {
      const listFnName = this.compileListType(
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
        const hWrap = emitWrappedBatchHandler();
        const hList = this.nextFnName("hl");
        const asyncListIdxPass = listDepth === 0 ? "[]" : "toMutableListIdx(savedIdx)";

        this.fnBodies.push(
          [
            `function ${hList}(b, out, v, rej, savedIdx) {`,
            `  if (rej) {`,
            `    const c = recordError(v, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.errors, ${isNonNull});`,
            `    if (c === NON_NULL_ERR) { b.fail(out); } else { ${outProp} = null; }`,
            `    return;`,
            `  }`,
            `  if (Array.isArray(v)) {`,
            `    const before = b.promises.length;`,
            `    const c = ${listFnName}(v, b.ctx, b.rootVal, b.vars, b.errors, ${asyncListIdxPass}, b);`,
            `    if (c === NON_NULL_ERR) {`,
            isNonNull ? `      b.fail(out);` : `      ${outProp} = null;`,
            `    } else if (isPromise(c)) {`,
            `      b.push(c, out, ${hWrap}, savedIdx);`,
            `    } else {`,
            `      ${outProp} = c;`,
            `      if (b.promises.length > before) b.link(c, out, ${outKeyLit}, ${isNonNull});`,
            `    }`,
            `    return;`,
            `  }`,
            `  const c = completeListSync(${listFnName}, v, ${isNonNull}, ${parentNameLit}, ${fieldNameLit}, ${fieldNodesRef}, ${pathSpecRef}, savedIdx, b.ctx, b.rootVal, b.vars, b.errors);`,
            `  if (isPromise(c)) {`,
            `    b.push(c, out, ${hWrap}, savedIdx);`,
            `  } else if (c === NON_NULL_ERR) {`,
            isNonNull ? `    b.fail(out);` : `    ${outProp} = null;`,
            `  } else {`,
            `    ${outProp} = c;`,
            `  }`,
            `}`,
          ].join("\n"),
        );

        directAsync.handlers.push(
          [
            `if (${rawFlag}) {`,
            `  b.push(${varName}, out, ${hList}, savedIdx);`,
            `} else if (${batchedFlag}) {`,
            `  b.link(${varName}, out, ${outKeyLit}, ${isNonNull});`,
            `} else if (isPromise(${varName})) {`,
            `  b.push(${varName}, out, ${hWrap}, savedIdx);`,
            `}`,
          ].join("\n"),
        );

        return [
          `if (Array.isArray(${varName})) {`,
          `  const ${varName}_b = typeof activeBatch === "object" ? activeBatch.promises.length : -1;`,
          `  ${varName} = ${listFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxPass}, activeBatch || DEFER_BATCH);`,
          `  if (${varName} === NON_NULL_ERR) {`,
          `    ${nonNullBubbleBranch}`,
          `  } else if (${varName}_b === -1) {`,
          `    if (${varName}.constructor === AsyncBatch) {`,
          `      activeBatch = ${varName};`,
          `      ${varName} = activeBatch.value;`,
          `      ${batchedFlag} = true;`,
          `      ${hasAsyncVar} = true;`,
          `    } else if (isPromise(${varName})) {`,
          `      ${hasAsyncVar} = true;`,
          `    }`,
          `  } else if (activeBatch.promises.length > ${varName}_b) {`,
          `    ${batchedFlag} = true;`,
          `    ${hasAsyncVar} = true;`,
          `  } else if (isPromise(${varName})) {`,
          `    ${hasAsyncVar} = true;`,
          `  }`,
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
        const asyncNullableWrap = isNonNull
          ? ""
          : `${varName} = ${varName}.then(r => (r === NON_NULL_ERR ? null : r));\n      `;
        return [
          `if (Array.isArray(${varName})) {`,
          `  const ${varName}_b = typeof activeBatch === "object" ? activeBatch.promises.length : -1;`,
          `  ${varName} = ${listFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxPass}, activeBatch || DEFER_BATCH);`,
          `  if (${varName} === NON_NULL_ERR) {`,
          `    ${nonNullBubbleBranch}`,
          `  } else if (${varName}_b === -1) {`,
          `    if (${varName}.constructor === AsyncBatch) {`,
          `      activeBatch = ${varName};`,
          `      ${varName} = activeBatch.value;`,
          `      activeBatch.link(${varName}, out, i, ${isNonNull});`,
          `      ${hasAsyncVar} = true;`,
          `    } else if (isPromise(${varName})) {`,
          `      ${asyncNullableWrap}hasLegacyAsync = true;`,
          `    }`,
          `  } else if (activeBatch.promises.length > ${varName}_b) {`,
          `    activeBatch.link(${varName}, out, i, ${isNonNull});`,
          `    ${hasAsyncVar} = true;`,
          `  } else if (isPromise(${varName})) {`,
          `    ${asyncNullableWrap}hasLegacyAsync = true;`,
          `  }`,
          `} else if (${varName} == null) {`,
          `  ${nullBranch}`,
          `} else {`,
          `  ${slowCall}`,
          ...(isNonNull ? [`  if (${varName} === NON_NULL_ERR) { ${onNonNullErr} }`] : []),
          `  if (isPromise(${varName})) hasLegacyAsync = true;`,
          `}`,
        ].join("\n");
      }

      pushWrappedPromiseHandler();
      const asyncNullableWrap = isNonNull
        ? ""
        : `${varName} = ${varName}.then(r => (r === NON_NULL_ERR ? null : r));\n    `;

      return [
        `if (Array.isArray(${varName})) {`,
        `  ${varName} = ${listFnName}(${varName}, ctx, rootVal, vars, errors, ${listIdxPass});`,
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

    return "";
  }

  private compileListType(
    itemType: GraphQLOutputType,
    parentTypeName: string,
    fieldName: string,
    fieldNodes: FieldNode[],
    fieldNodesRef: string,
    parentPathKeys: Array<string | null>,
    parentPathTypes: Array<string | undefined>,
    listDepth: number,
    infoTplRef: string | null,
  ): string {
    const fnName = this.nextFnName("list");
    const itemPathKeys = [...parentPathKeys, null];
    const itemPathTypes = [...parentPathTypes, undefined];
    const itemPathSpec = buildPathSpec(itemPathKeys, itemPathTypes);
    const itemPathSpecRef = this.addRef(itemPathSpec);
    const itemIsNonNull = isNonNullType(itemType);
    const innerItemType = itemIsNonNull ? itemType.ofType : itemType;
    const supportsBatchItems =
      (isObjectType(innerItemType) && !innerItemType.isTypeOf) || isListType(innerItemType);

    const onListAbort = supportsBatchItems
      ? "if (activeBatch != null && activeBatch !== DEFER_BATCH && activeBatch !== batch) suppressRejections(activeBatch.promises); return NON_NULL_ERR;"
      : "return NON_NULL_ERR;";

    const itemCompletion = this.emitValueCompletion({
      varName: "item",
      outputType: itemType,
      parentTypeName,
      fieldName,
      fieldNodes,
      fieldNodesRef,
      pathKeys: itemPathKeys,
      pathTypes: itemPathTypes,
      pathSpecRef: itemPathSpecRef,
      listDepth: listDepth + 1,
      isDefaultResolver: false,
      argsExpr: "EMPTY_ARGS",
      infoTplRef,
      hasAsyncVar: supportsBatchItems ? "hasAsync" : "hasLegacyAsync",
      onNonNullErr: onListAbort,
      inBatchList: supportsBatchItems,
    });

    const listLegacyHandler = itemIsNonNull ? "handleListItemNonNull" : "handleListItemNullable";

    const body = supportsBatchItems
      ? [
          `function ${fnName}(items, ctx, rootVal, vars, errors, listIdx, batch) {`,
          `  const src = undefined;`,
          `  const len = items.length;`,
          `  const out = new Array(len);`,
          `  let activeBatch = batch;`,
          `  let hasAsync = false;`,
          `  let hasLegacyAsync = false;`,
          `  for (let i = 0; i < len; i += 1) {`,
          `    listIdx[${listDepth}] = i;`,
          `    let item = items[i];`,
          itemCompletion
            .split("\n")
            .map(l => `    ${l}`)
            .join("\n"),
          `    out[i] = item;`,
          `  }`,
          `  if (hasLegacyAsync) {`,
          `    if (activeBatch != null && activeBatch !== DEFER_BATCH) {`,
          `      for (let i = 0; i < len; i += 1) {`,
          `        if (isPromise(out[i])) activeBatch.push(out[i], out, ${listLegacyHandler}, i);`,
          `      }`,
          `      hasAsync = true;`,
          `    } else {`,
          `      return finalizeAsyncList(out, ${itemIsNonNull});`,
          `    }`,
          `  }`,
          `  if (hasAsync) {`,
          `    if (batch == null) return activeBatch.drain(out);`,
          `    if (batch === DEFER_BATCH) { activeBatch.value = out; return activeBatch; }`,
          `  }`,
          `  return out;`,
          `}`,
        ].join("\n")
      : [
          `function ${fnName}(items, ctx, rootVal, vars, errors, listIdx) {`,
          `  const src = undefined;`,
          `  const len = items.length;`,
          `  const out = new Array(len);`,
          `  let hasLegacyAsync = false;`,
          `  for (let i = 0; i < len; i += 1) {`,
          `    listIdx[${listDepth}] = i;`,
          `    let item = items[i];`,
          itemCompletion
            .split("\n")
            .map(l => `    ${l}`)
            .join("\n"),
          `    out[i] = item;`,
          `  }`,
          `  if (hasLegacyAsync) {`,
          `    return finalizeAsyncList(out, ${itemIsNonNull});`,
          `  }`,
          `  return out;`,
          `}`,
        ].join("\n");

    this.fnBodies.push(body);
    return fnName;
  }

  private compileObjectType(
    objectType: GraphQLObjectType,
    selectionSets: readonly SelectionSetNode[],
    parentPathKeys: Array<string | null>,
    parentPathTypes: Array<string | undefined>,
    listDepth: number,
  ): string {
    const fnName = this.nextFnName("obj");
    const collectedFields = this.collectFields(objectType, selectionSets);
    const schemaFields = objectType.getFields();

    let hasDynamicDirectives = false;
    for (const cf of collectedFields) {
      if (cf.hasConditionalSubSelectionMerge) {
        this.needsFallback = true;
      }
      if (cf.conditionGroups.length > 0) {
        hasDynamicDirectives = true;
      }
      if (cf.fieldName === "__schema" || cf.fieldName === "__type") {
        this.needsFallback = true;
      }
    }

    // Collect shared @Root() / internal @ObjectType target conversions to deduplicate across sibling fields
    const rootUsageCounts = new Map<
      Function,
      { count: number; converter: (data: any) => any; hasDirect: boolean }
    >();
    for (const cf of collectedFields) {
      if (cf.fieldName !== "__typename") {
        const fieldDef = schemaFields[cf.fieldName];
        const resolveFn = fieldDef?.resolve;
        const meta: CompiledResolverMeta | undefined = resolveFn
          ? (resolveFn as any)[TYPE_GRAPHQL_RESOLVER_META]
          : undefined;
        if (meta && !meta.hasMiddlewares && meta.rootTarget && meta.rootConverter) {
          const existing = rootUsageCounts.get(meta.rootTarget);
          const isDirect = Boolean(
            meta.isGetter || meta.directRootInvoke || meta.directRootArgInvoke,
          );
          if (existing) {
            existing.count += 1;
            if (isDirect) {
              existing.hasDirect = true;
            }
          } else {
            rootUsageCounts.set(meta.rootTarget, {
              count: 1,
              converter: meta.rootConverter,
              hasDirect: isDirect,
            });
          }
        }
      }
    }

    const convertedRootMap = new Map<Function, { varName: string; converterRef: string }>();
    let convertedIdx = 0;
    for (const [target, info] of rootUsageCounts) {
      if (info.count >= 2 || info.hasDirect) {
        const varName = `src_c${convertedIdx}`;
        convertedIdx += 1;
        convertedRootMap.set(target, {
          varName,
          converterRef: this.addRef(info.converter),
        });
      }
    }

    const lines: string[] = [];
    lines.push(`function ${fnName}(src, ctx, rootVal, vars, errors, listIdx, batch) {`);
    lines.push(`  let hasAsync = false;`);
    if (!hasDynamicDirectives) {
      lines.push(`  let activeBatch = batch;`);
    }
    for (const info of convertedRootMap.values()) {
      lines.push(`  let ${info.varName};`);
    }

    if (!hasDynamicDirectives) {
      const outputKeys: string[] = [];
      const outputVars: string[] = [];
      const asyncDecls: string[] = [];
      const asyncHandlers: string[] = [];
      const fieldLines: string[] = [];

      for (let i = 0; i < collectedFields.length; i += 1) {
        const cf = collectedFields[i];
        const varName = `f${i}`;
        const okVarName = `ok${i}`;

        if (cf.fieldName === "__typename") {
          fieldLines.push(`  const ${varName} = ${JSON.stringify(objectType.name)};`);
          outputKeys.push(cf.responseKey);
          outputVars.push(varName);
        } else {
          const fieldDef = schemaFields[cf.fieldName];
          if (fieldDef) {
            const fieldPathKeys = [...parentPathKeys, cf.responseKey];
            const fieldPathTypes = [...parentPathTypes, objectType.name];
            const fieldPathSpec = buildPathSpec(fieldPathKeys, fieldPathTypes);
            const isNonNull = isNonNullType(fieldDef.type);
            const priorVars = [...outputVars];
            const onNonNullAbort =
              priorVars.length > 0
                ? `if (hasAsync) { suppressRejections([${priorVars.join(", ")}]); if (activeBatch != null && activeBatch !== DEFER_BATCH && activeBatch !== batch) suppressRejections(activeBatch.promises); } return NON_NULL_ERR;`
                : "return NON_NULL_ERR;";

            const res = this.emitFieldResolution(
              fieldDef,
              objectType,
              cf,
              fieldPathSpec,
              listDepth,
              varName,
              okVarName,
              priorVars,
              convertedRootMap,
            );
            fieldLines.push(
              res.code
                .split("\n")
                .map(l => `  ${l}`)
                .join("\n"),
            );

            const completion = this.emitValueCompletion({
              varName,
              outputType: fieldDef.type,
              parentTypeName: objectType.name,
              fieldName: cf.fieldName,
              fieldNodes: cf.fieldNodes,
              fieldNodesRef: res.fieldNodesRef,
              pathKeys: fieldPathKeys,
              pathTypes: fieldPathTypes,
              pathSpecRef: res.pathSpecRef,
              listDepth,
              isDefaultResolver: res.isDefaultResolver,
              argsExpr: res.argsExpr,
              infoTplRef: res.infoTplRef,
              hasAsyncVar: "hasAsync",
              onNonNullErr: onNonNullAbort,
              directAsync: {
                responseKey: cf.responseKey,
                decls: asyncDecls,
                handlers: asyncHandlers,
              },
            });

            if (isNonNull) {
              fieldLines.push(
                completion
                  .split("\n")
                  .map(l => `  ${l}`)
                  .join("\n"),
              );
            } else {
              fieldLines.push(`  if (${okVarName}) {`);
              fieldLines.push(
                completion
                  .split("\n")
                  .map(l => `    ${l}`)
                  .join("\n"),
              );
              fieldLines.push(`  }`);
            }

            outputKeys.push(cf.responseKey);
            outputVars.push(varName);
          }
        }
      }

      for (const decl of asyncDecls) {
        lines.push(`  ${decl}`);
      }
      lines.push(...fieldLines);

      const literalProps = outputKeys
        .map((k, idx) => `${objLiteralKey(k)}: ${outputVars[idx]}`)
        .join(", ");

      lines.push(`  if (!hasAsync) {`);
      lines.push(`    return { ${literalProps} };`);
      lines.push(`  }`);

      // Outline async batch enqueue into a separate function so the sync hot path has
      // zero nested closures and V8 never context-allocates local variables on sync objects.
      const asyncFnName = `${fnName}_async`;
      const rawFlagNames = asyncDecls.map(d => d.replace(/^let\s+/, "").replace(/\s*=.*$/, ""));
      const asyncParams = [
        ...outputVars,
        ...rawFlagNames,
        "ctx",
        "rootVal",
        "vars",
        "errors",
        "savedIdx",
        "activeBatch",
        "origBatch",
      ];
      const asyncBody: string[] = [
        `function ${asyncFnName}(${asyncParams.join(", ")}) {`,
        `  const out = { ${literalProps} };`,
        `  let b = activeBatch;`,
        `  if (b == null || b === DEFER_BATCH) {`,
        `    b = new AsyncBatch(ctx, rootVal, vars, errors);`,
        `  }`,
      ];
      for (const handler of asyncHandlers) {
        asyncBody.push(
          handler
            .split("\n")
            .map(l => `  ${l}`)
            .join("\n"),
        );
      }
      asyncBody.push(`  if (origBatch == null) return b.drain(out);`);
      asyncBody.push(`  if (origBatch === DEFER_BATCH) { b.value = out; return b; }`);
      asyncBody.push(`  return out;`);
      asyncBody.push(`}`);
      this.fnBodies.push(asyncBody.join("\n"));

      const savedIdxExpr = listDepth === 0 ? "null" : `snapshotListIdx(listIdx, ${listDepth})`;
      const asyncCallArgs = [
        ...outputVars,
        ...rawFlagNames,
        "ctx",
        "rootVal",
        "vars",
        "errors",
        savedIdxExpr,
        "activeBatch",
        "batch",
      ];
      lines.push(`  return ${asyncFnName}(${asyncCallArgs.join(", ")});`);
    } else {
      lines.push(`  const out = {};`);
      lines.push(`  const asyncKeys = [];`);
      lines.push(`  const asyncVals = [];`);
      lines.push(`  const asyncNN = [];`);

      for (let i = 0; i < collectedFields.length; i += 1) {
        const cf = collectedFields[i];
        const varName = `f${i}`;
        const okVarName = `ok${i}`;
        const condExpr = emitConditionExpr(cf.conditionGroups);
        const hasCond = cf.conditionGroups.length > 0;
        const indent = hasCond ? "    " : "  ";

        if (hasCond) {
          lines.push(`  if (${condExpr}) {`);
        }

        if (cf.fieldName === "__typename") {
          const valLit = JSON.stringify(objectType.name);
          lines.push(`${indent}out[${JSON.stringify(cf.responseKey)}] = ${valLit};`);
          lines.push(`${indent}asyncKeys.push(${JSON.stringify(cf.responseKey)});`);
          lines.push(`${indent}asyncVals.push(${valLit});`);
          lines.push(`${indent}asyncNN.push(true);`);
        } else {
          const fieldDef = schemaFields[cf.fieldName];
          if (fieldDef) {
            const fieldPathKeys = [...parentPathKeys, cf.responseKey];
            const fieldPathTypes = [...parentPathTypes, objectType.name];
            const fieldPathSpec = buildPathSpec(fieldPathKeys, fieldPathTypes);
            const isNonNull = isNonNullType(fieldDef.type);

            const res = this.emitFieldResolution(
              fieldDef,
              objectType,
              cf,
              fieldPathSpec,
              listDepth,
              varName,
              okVarName,
              [],
              convertedRootMap,
            );
            lines.push(
              res.code
                .split("\n")
                .map(l => `${indent}${l}`)
                .join("\n"),
            );

            const completion = this.emitValueCompletion({
              varName,
              outputType: fieldDef.type,
              parentTypeName: objectType.name,
              fieldName: cf.fieldName,
              fieldNodes: cf.fieldNodes,
              fieldNodesRef: res.fieldNodesRef,
              pathKeys: fieldPathKeys,
              pathTypes: fieldPathTypes,
              pathSpecRef: res.pathSpecRef,
              listDepth,
              isDefaultResolver: res.isDefaultResolver,
              argsExpr: res.argsExpr,
              infoTplRef: res.infoTplRef,
              hasAsyncVar: "hasAsync",
              onNonNullErr: "return NON_NULL_ERR;",
            });

            if (isNonNull) {
              lines.push(
                completion
                  .split("\n")
                  .map(l => `${indent}${l}`)
                  .join("\n"),
              );
            } else {
              lines.push(`${indent}if (${okVarName}) {`);
              lines.push(
                completion
                  .split("\n")
                  .map(l => `${indent}  ${l}`)
                  .join("\n"),
              );
              lines.push(`${indent}}`);
            }

            lines.push(`${indent}out[${JSON.stringify(cf.responseKey)}] = ${varName};`);
            lines.push(`${indent}asyncKeys.push(${JSON.stringify(cf.responseKey)});`);
            lines.push(`${indent}asyncVals.push(${varName});`);
            lines.push(`${indent}asyncNN.push(${isNonNull});`);
          }
        }

        if (hasCond) {
          lines.push(`  }`);
        }
      }

      lines.push(`  if (!hasAsync) {`);
      lines.push(`    return out;`);
      lines.push(`  }`);
      lines.push(`  return finalizeAsyncDynamicObject(asyncKeys, asyncVals, asyncNN);`);
    }

    lines.push(`}`);
    this.fnBodies.push(lines.join("\n"));
    return fnName;
  }

  private compileSerialRootMutation(rootType: GraphQLObjectType): string {
    const collectedFields = this.collectFields(rootType, [this.operation.selectionSet]);
    const schemaFields = rootType.getFields();

    for (const cf of collectedFields) {
      if (
        cf.hasConditionalSubSelectionMerge ||
        cf.fieldName === "__schema" ||
        cf.fieldName === "__type"
      ) {
        this.needsFallback = true;
      }
    }

    if (collectedFields.length <= 1) {
      return this.compileObjectType(rootType, [this.operation.selectionSet], [], [], 0);
    }

    const entryExprs: string[] = [];
    for (const cf of collectedFields) {
      const fieldFnName = this.nextFnName("mutField");
      const condExpr =
        cf.conditionGroups.length > 0
          ? `(vars) => ${emitConditionExpr(cf.conditionGroups)}`
          : "undefined";

      if (cf.fieldName === "__typename") {
        this.fnBodies.push(
          `function ${fieldFnName}() { return ${JSON.stringify(rootType.name)}; }`,
        );
        entryExprs.push(
          `{ responseKey: ${JSON.stringify(cf.responseKey)}, isNonNull: true, shouldInclude: ${condExpr}, exec: ${fieldFnName} }`,
        );
      } else {
        const fieldDef = schemaFields[cf.fieldName];
        if (fieldDef) {
          const fieldPathKeys: Array<string | null> = [cf.responseKey];
          const fieldPathTypes: Array<string | undefined> = [rootType.name];
          const fieldPathSpec = buildPathSpec(fieldPathKeys, fieldPathTypes);
          const isNonNull = isNonNullType(fieldDef.type);

          const res = this.emitFieldResolution(fieldDef, rootType, cf, fieldPathSpec, 0, "v", "ok");
          const completion = this.emitValueCompletion({
            varName: "v",
            outputType: fieldDef.type,
            parentTypeName: rootType.name,
            fieldName: cf.fieldName,
            fieldNodes: cf.fieldNodes,
            fieldNodesRef: res.fieldNodesRef,
            pathKeys: fieldPathKeys,
            pathTypes: fieldPathTypes,
            pathSpecRef: res.pathSpecRef,
            listDepth: 0,
            isDefaultResolver: res.isDefaultResolver,
            argsExpr: res.argsExpr,
            infoTplRef: res.infoTplRef,
            hasAsyncVar: "hasAsync",
            onNonNullErr: "return NON_NULL_ERR;",
          });

          const bodyLines = [
            `function ${fieldFnName}(src, ctx, rootVal, vars, errors, listIdx) {`,
            `  let hasAsync = false;`,
            res.code
              .split("\n")
              .map(l => `  ${l}`)
              .join("\n"),
            ...(isNonNull
              ? completion.split("\n").map(l => `  ${l}`)
              : [`  if (ok) {`, ...completion.split("\n").map(l => `    ${l}`), `  }`]),
            `  return v;`,
            `}`,
          ];
          this.fnBodies.push(bodyLines.join("\n"));
          entryExprs.push(
            `{ responseKey: ${JSON.stringify(cf.responseKey)}, isNonNull: ${isNonNull}, shouldInclude: ${condExpr}, exec: ${fieldFnName} }`,
          );
        }
      }
    }

    const rootFnName = this.nextFnName("mutRoot");
    this.fnBodies.push(
      [
        `const ${rootFnName}_entries = [${entryExprs.join(", ")}];`,
        `function ${rootFnName}(src, ctx, rootVal, vars, errors, listIdx) {`,
        `  return executeSerialFields(${rootFnName}_entries, src, ctx, rootVal, vars, errors);`,
        `}`,
      ].join("\n"),
    );
    return rootFnName;
  }

  compile(rootType: GraphQLObjectType): ObjectExecFn | null {
    const rootFnName =
      this.operation.operation === "mutation"
        ? this.compileSerialRootMutation(rootType)
        : this.compileObjectType(rootType, [this.operation.selectionSet], [], [], 0);

    if (this.needsFallback) {
      return null;
    }

    const helperDecls = [
      "const {",
      "  NON_NULL_ERR,",
      "  EMPTY_ARGS,",
      "  DEFER_BATCH,",
      "  AsyncBatch,",
      "  handleListItemNonNull,",
      "  handleListItemNullable,",
      "  isPromise,",
      "  snapshotListIdx,",
      "  toMutableListIdx,",
      "  suppressRejections,",
      "  buildInfo,",
      "  recordError,",
      "  recordNonNullError,",
      "  completeScalarSync,",
      "  completeScalarSlow,",
      "  completeEnumSync,",
      "  completeEnumSlow,",
      "  completeObjectSync,",
      "  completeObjectSlow,",
      "  completeAbstract,",
      "  completeListSync,",
      "  completeListSlow,",
      "  finalizeAsyncDynamicObject,",
      "  finalizeAsyncList,",
      "  executeSerialFields,",
      "  getArgs,",
      "} = h;",
    ].join("\n");

    const refDecls =
      this.refs.length > 0
        ? `const ${this.refs.map((_, i) => `r${i} = refs[${i}]`).join(", ")};`
        : "";

    const source = [
      '"use strict";',
      helperDecls,
      refDecls,
      ...this.fnBodies,
      `return ${rootFnName};`,
    ].join("\n");

    try {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const factory = new Function("h", "refs", source) as (
        h: RuntimeHelpers,
        refs: any[],
      ) => ObjectExecFn;
      return factory(runtimeHelpers, this.refs);
    } catch {
      return null;
    }
  }
}

function createFallbackCompiledQuery(
  schema: GraphQLSchema,
  document: DocumentNode,
  operationName?: string | null,
): CompiledQuery {
  const runPositional = (
    rootValue: unknown,
    contextValue: unknown,
    variableValues: Record<string, unknown> | null | undefined,
  ): MaybePromise<ExecutionResult> =>
    graphqlExecute({
      schema,
      document,
      rootValue,
      contextValue,
      variableValues,
      operationName,
    });

  const runSyncPositional = (
    rootValue: unknown,
    contextValue: unknown,
    variableValues: Record<string, unknown> | null | undefined,
  ): ExecutionResult => {
    const result = runPositional(rootValue, contextValue, variableValues);
    if (isPromiseLike(result)) {
      throw new Error("GraphQL execution failed to complete synchronously.");
    }
    return result;
  };

  return {
    execute: (args?: CompiledExecutionArgs): MaybePromise<ExecutionResult> =>
      runPositional(args?.rootValue, args?.contextValue, args?.variableValues),
    executeSync: (args?: CompiledExecutionArgs): ExecutionResult =>
      runSyncPositional(args?.rootValue, args?.contextValue, args?.variableValues),
    [EXECUTE_POSITIONAL]: runPositional,
    [EXECUTE_SYNC_POSITIONAL]: runSyncPositional,
  };
}

export function compileQuery(
  schema: GraphQLSchema,
  document: DocumentNode,
  operationName?: string | null,
): CompiledQuery | CompiledQueryError {
  assertValidSchema(schema);

  let operation: OperationDefinitionNode | undefined;
  const fragments: Record<string, FragmentDefinitionNode> = Object.create(null);

  for (const definition of document.definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) {
      if (operationName == null) {
        if (operation !== undefined) {
          return {
            errors: [
              new GraphQLError(
                "Must provide operation name if query contains multiple operations.",
              ),
            ],
          };
        }
        operation = definition;
      } else if (definition.name?.value === operationName) {
        operation = definition;
      }
    } else if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments[definition.name.value] = definition;
    }
  }

  if (!operation) {
    if (operationName != null) {
      return {
        errors: [new GraphQLError(`Unknown operation named "${operationName}".`)],
      };
    }
    return {
      errors: [new GraphQLError("Must provide an operation.")],
    };
  }

  const rootType = schema.getRootType(operation.operation);
  if (!rootType) {
    return {
      errors: [
        new GraphQLError(`Schema is not configured to execute ${operation.operation} operation.`, {
          nodes: operation,
        }),
      ],
    };
  }

  const compiler = new QueryCompiler(schema, operation, fragments);
  const rootExecFn = compiler.compile(rootType);

  if (rootExecFn === null) {
    return createFallbackCompiledQuery(schema, document, operationName);
  }

  const hasVariables =
    operation.variableDefinitions !== undefined && operation.variableDefinitions.length > 0;
  const opNode = operation;
  const fastCoerceVars = hasVariables ? compileVariableCoercer(schema, opNode) : null;

  const executePositional = (
    rootValue: unknown,
    contextValue: unknown,
    rawVars: Record<string, unknown> | null | undefined,
  ): MaybePromise<ExecutionResult> => {
    if (rawVars != null && typeof rawVars !== "object") {
      throw new Error(
        "Variables must be provided as an Object where each property is a variable value. Perhaps look to see if an unparsed JSON string was provided.",
      );
    }

    let vars: Record<string, unknown>;

    if (hasVariables) {
      const fastResult = fastCoerceVars !== null ? fastCoerceVars(rawVars) : null;
      if (fastResult !== null) {
        vars = fastResult;
      } else {
        const coerced = coerceVariables(schema, opNode, rawVars);
        if (coerced.errors) {
          return { errors: coerced.errors };
        }
        vars = coerced.coerced;
      }
    } else {
      vars = EMPTY_ARGS;
    }

    const errors: GraphQLError[] = [];
    const dataOrPromise = rootExecFn(
      rootValue,
      contextValue,
      rootValue,
      vars,
      errors,
      null,
      undefined,
    );

    if (isPromiseLike(dataOrPromise)) {
      return (dataOrPromise as Promise<any>).then(data => buildExecutionResponse(data, errors));
    }
    return buildExecutionResponse(dataOrPromise, errors);
  };

  const executeSyncPositional = (
    rootValue: unknown,
    contextValue: unknown,
    rawVars: Record<string, unknown> | null | undefined,
  ): ExecutionResult => {
    const result = executePositional(rootValue, contextValue, rawVars);
    if (isPromiseLike(result)) {
      throw new Error("GraphQL execution failed to complete synchronously.");
    }
    return result;
  };

  return {
    execute: (args?: CompiledExecutionArgs): MaybePromise<ExecutionResult> =>
      executePositional(args?.rootValue, args?.contextValue, args?.variableValues),
    executeSync: (args?: CompiledExecutionArgs): ExecutionResult =>
      executeSyncPositional(args?.rootValue, args?.contextValue, args?.variableValues),
    [EXECUTE_POSITIONAL]: executePositional,
    [EXECUTE_SYNC_POSITIONAL]: executeSyncPositional,
  };
}
