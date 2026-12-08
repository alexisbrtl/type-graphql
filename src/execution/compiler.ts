import {
  type DocumentNode,
  type ExecutionResult,
  type FieldNode,
  type FragmentDefinitionNode,
  GraphQLError,
  type GraphQLFieldMap,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  Kind,
  type OperationDefinitionNode,
  type SelectionSetNode,
  assertValidSchema,
  execute as graphqlExecute,
  isListType,
  isNonNullType,
  isObjectType,
} from "graphql";
import { getResolverPlan } from "@/resolvers/resolver-plan";
import { type MaybePromise } from "@/typings";
import { isPromiseLike } from "@/utils/isPromiseLike";
import { type ObjectExecFn, emitBatchObjectEnqueueFn, emitPropAssign } from "./async-batch";
import {
  type CodegenContext,
  type ConvertedRootBinding,
  emitFieldResolution,
} from "./field-resolution";
import { buildPathSpec } from "./path-info";
import {
  type CollectedField,
  collectFields,
  emitConditionExpr,
  objLiteralKey,
} from "./selection-collector";
import {
  type RuntimeHelpers,
  buildExecutionResponse,
  getRuntimeHelperDestructuring,
  runtimeHelpers,
} from "./slow-completers";
import { emitValueCompletion } from "./value-completion";
import { EMPTY_ARGS, coerceVariables, compileVariableCoercer } from "./variables-args";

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

function collectSharedRootConversions(
  collectedFields: CollectedField[],
  schemaFields: GraphQLFieldMap<any, any>,
  addRef: (val: any) => string,
): Map<Function, ConvertedRootBinding> {
  const rootUsageCounts = new Map<
    Function,
    { count: number; converter: (data: any) => any; hasDirect: boolean }
  >();
  for (const cf of collectedFields) {
    if (cf.fieldName !== "__typename") {
      const fieldDef = schemaFields[cf.fieldName];
      const plan = getResolverPlan(fieldDef?.resolve);
      if (plan && plan.strategy !== "basic-property" && plan.rootConversion) {
        const { target, convert } = plan.rootConversion;
        const existing = rootUsageCounts.get(target);
        const isDirect = plan.strategy !== "handler";
        if (existing) {
          existing.count += 1;
          if (isDirect) {
            existing.hasDirect = true;
          }
        } else {
          rootUsageCounts.set(target, {
            count: 1,
            converter: convert,
            hasDirect: isDirect,
          });
        }
      }
    }
  }

  const convertedRootMap = new Map<Function, ConvertedRootBinding>();
  let convertedIdx = 0;
  for (const [target, info] of rootUsageCounts) {
    if (info.count >= 2 || info.hasDirect) {
      const varName = `src_c${convertedIdx}`;
      convertedIdx += 1;
      convertedRootMap.set(target, {
        varName,
        converterRef: addRef(info.converter),
      });
    }
  }
  return convertedRootMap;
}

class QueryCompiler implements CodegenContext {
  private static readonly MAX_COMPILED_FUNCTIONS = 200;

  private refs: any[] = [];

  readonly fnBodies: string[] = [];

  private fnCounter = 0;

  private needsFallback = false;

  readonly nonNullOpVars: Set<string>;

  constructor(
    readonly schema: GraphQLSchema,
    readonly operation: OperationDefinitionNode,
    readonly fragments: Record<string, FragmentDefinitionNode>,
  ) {
    this.nonNullOpVars = new Set<string>();
    if (operation.variableDefinitions) {
      for (const varDef of operation.variableDefinitions) {
        if (varDef.type.kind === Kind.NON_NULL_TYPE) {
          this.nonNullOpVars.add(varDef.variable.name.value);
        }
      }
    }
  }

  addRef(val: any): string {
    const idx = this.refs.length;
    this.refs.push(val);
    return `r${idx}`;
  }

  nextFnName(prefix: string): string {
    const idx = this.fnCounter;
    this.fnCounter += 1;
    return `${prefix}_${idx}`;
  }

  compileListType(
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
    if (this.needsFallback || this.fnCounter >= QueryCompiler.MAX_COMPILED_FUNCTIONS) {
      this.needsFallback = true;
      return "";
    }
    const fnName = this.nextFnName("list");
    const itemPathKeys = [...parentPathKeys, null];
    const itemPathTypes = [...parentPathTypes, undefined];
    const itemPathSpecRef = this.addRef(buildPathSpec(itemPathKeys, itemPathTypes));
    const itemIsNonNull = isNonNullType(itemType);
    const innerItemType = itemIsNonNull ? itemType.ofType : itemType;
    const supportsBatchItems =
      (isObjectType(innerItemType) && !innerItemType.isTypeOf) || isListType(innerItemType);

    const onListAbort = supportsBatchItems
      ? "if (typeof activeBatch === 'object' && activeBatch !== batch) suppressRejections(activeBatch.promises); return NON_NULL_ERR;"
      : "return NON_NULL_ERR;";

    const itemCompletion = emitValueCompletion(this, {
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
    const normalizeIdxLines =
      listDepth > 0
        ? [
            `  if (typeof listIdx === "number") listIdx = [listIdx]; else if (listIdx == null) listIdx = [];`,
          ]
        : [];

    const body = supportsBatchItems
      ? [
          `function ${fnName}(items, ctx, rootVal, vars, errors, listIdx, batch) {`,
          ...normalizeIdxLines,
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
          `    if (typeof activeBatch === "object") {`,
          `      for (let i = 0; i < len; i += 1) {`,
          `        if (isPromise(out[i])) activeBatch.pushBranch(out[i], out, ${listLegacyHandler}, i);`,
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
          ...normalizeIdxLines,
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

  compileObjectType(
    objectType: GraphQLObjectType,
    selectionSets: readonly SelectionSetNode[],
    parentPathKeys: Array<string | null>,
    parentPathTypes: Array<string | undefined>,
    listDepth: number,
  ): string {
    if (this.needsFallback || this.fnCounter >= QueryCompiler.MAX_COMPILED_FUNCTIONS) {
      this.needsFallback = true;
      return "";
    }
    const fnName = this.nextFnName("obj");
    const collectedFields = collectFields(this.schema, this.fragments, objectType, selectionSets);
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

    const convertedRootMap = collectSharedRootConversions(collectedFields, schemaFields, val =>
      this.addRef(val),
    );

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
                ? `if (hasAsync) { suppressRejections([${priorVars.join(", ")}]); if (typeof activeBatch === "object" && activeBatch !== batch) suppressRejections(activeBatch.promises); } return NON_NULL_ERR;`
                : "return NON_NULL_ERR;";

            const res = emitFieldResolution(
              this,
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

            const completion = emitValueCompletion(this, {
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

      const asyncFnName = `${fnName}_async`;
      const rawFlagNames = asyncDecls.map(d => d.replace(/^let\s+/, "").replace(/\s*=.*$/, ""));
      this.fnBodies.push(
        emitBatchObjectEnqueueFn({
          asyncFnName,
          outputVars,
          rawFlagNames,
          literalProps,
          asyncHandlers,
        }),
      );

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
          lines.push(`${indent}${emitPropAssign("out", cf.responseKey, valLit)};`);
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

            const res = emitFieldResolution(
              this,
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

            const completion = emitValueCompletion(this, {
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

            lines.push(`${indent}${emitPropAssign("out", cf.responseKey, varName)};`);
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
    const collectedFields = collectFields(this.schema, this.fragments, rootType, [
      this.operation.selectionSet,
    ]);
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

          const res = emitFieldResolution(
            this,
            fieldDef,
            rootType,
            cf,
            fieldPathSpec,
            0,
            "v",
            "ok",
          );
          const completion = emitValueCompletion(this, {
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

    const refDecls =
      this.refs.length > 0
        ? `const ${this.refs.map((_, i) => `r${i} = refs[${i}]`).join(", ")};`
        : "";

    const source = [
      '"use strict";',
      getRuntimeHelperDestructuring(),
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
