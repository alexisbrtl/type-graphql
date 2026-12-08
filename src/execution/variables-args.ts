import {
  type ArgumentNode,
  type FieldNode,
  GraphQLBoolean,
  type GraphQLField,
  GraphQLFloat,
  GraphQLID,
  type GraphQLInputType,
  GraphQLInt,
  type GraphQLSchema,
  GraphQLString,
  Kind,
  type OperationDefinitionNode,
  type ValueNode,
  getArgumentValues,
  getVariableValues,
  isInputObjectType,
  isInputType,
  isListType,
  isNonNullType,
  typeFromAST,
  valueFromAST,
} from "graphql";
import { objLiteralKey, propAccess } from "./selection-collector";

export const EMPTY_ARGS: Record<string, any> = Object.freeze(Object.create(null));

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

export function valueNodeHasVariable(node: ValueNode): boolean {
  if (node.kind === Kind.VARIABLE) {
    return true;
  }
  if (node.kind === Kind.LIST) {
    return node.values.some(valueNodeHasVariable);
  }
  if (node.kind === Kind.OBJECT) {
    return node.fields.some(f => valueNodeHasVariable(f.value));
  }
  return false;
}

export function fieldHasVariableArgs(fieldNode: FieldNode): boolean {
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

export function compileVariableCoercer(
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

export function cloneArgValue(value: any): any {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = cloneArgValue(value[i]);
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, any> = proto === null ? Object.create(null) : {};
    const keys = Object.keys(value);
    for (const k of keys) {
      out[k] = cloneArgValue(value[k]);
    }
    return out;
  }
  return value;
}

function emitFreshValueExpr(val: unknown, addRef: (v: any) => string, depth = 0): string {
  if (val === undefined) {
    return "undefined";
  }
  if (val === null || typeof val === "boolean" || typeof val === "string") {
    return JSON.stringify(val);
  }
  if (typeof val === "number") {
    if (Number.isFinite(val)) {
      return Object.is(val, -0) ? "-0" : String(val);
    }
    return addRef(val);
  }
  if (typeof val === "object") {
    if (depth < 8) {
      if (Array.isArray(val) && val.length <= 64) {
        return `[${val.map(item => emitFreshValueExpr(item, addRef, depth + 1)).join(", ")}]`;
      }
      const proto = Object.getPrototypeOf(val);
      if (proto === Object.prototype || proto === null) {
        const keys = Object.keys(val);
        if (keys.length <= 64) {
          const rec = val as Record<string, unknown>;
          const props = keys.map(
            k => `${objLiteralKey(k)}: ${emitFreshValueExpr(rec[k], addRef, depth + 1)}`,
          );
          return `{ ${props.join(", ")} }`;
        }
      }
    }
    return `cloneArgValue(${addRef(val)})`;
  }
  return addRef(val);
}

export function tryCompileVariableArgs(
  fieldDef: GraphQLField<any, any>,
  fieldNode: FieldNode,
  nonNullOpVars: ReadonlySet<string>,
  addRef: (val: any) => string,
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
        literalProps.push(
          `${objLiteralKey(argDef.name)}: ${emitFreshValueExpr(argDef.defaultValue, addRef)}`,
        );
      } else if (isNonNullType(argDef.type)) {
        return null;
      }
    } else if (!valueNodeHasVariable(argNode.value)) {
      const val = valueFromAST(argNode.value, argDef.type);
      if (val === undefined && isNonNullType(argDef.type)) {
        return null;
      }
      if (val !== undefined) {
        literalProps.push(`${objLiteralKey(argDef.name)}: ${emitFreshValueExpr(val, addRef)}`);
      }
    } else if (argNode.value.kind === Kind.VARIABLE) {
      const varName = argNode.value.name.value;
      const varGuaranteedPresent = nonNullOpVars.has(varName);
      if (isNonNullType(argDef.type) && !varGuaranteedPresent) {
        return null;
      }
      const varExpr = propAccess("vars", varName);
      if (argDef.defaultValue !== undefined) {
        const defExpr = emitFreshValueExpr(argDef.defaultValue, addRef);
        literalProps.push(
          `${objLiteralKey(argDef.name)}: ${varExpr} !== undefined ? ${varExpr} : ${defExpr}`,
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

export function tryCompileSingleArgValue(
  fieldDef: GraphQLField<any, any>,
  fieldNode: FieldNode,
  argName: string,
  nonNullOpVars: ReadonlySet<string>,
  addRef: (val: any) => string,
): string | null {
  if (fieldDef.args.length !== 1 || fieldDef.args[0].name !== argName) {
    return null;
  }
  const argDef = fieldDef.args[0];
  const argNode = fieldNode.arguments?.find(a => a.name.value === argName);
  if (!argNode) {
    if (argDef.defaultValue !== undefined) {
      return emitFreshValueExpr(argDef.defaultValue, addRef);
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
    return val === undefined ? "undefined" : emitFreshValueExpr(val, addRef);
  }
  if (argNode.value.kind === Kind.VARIABLE) {
    const varName = argNode.value.name.value;
    const varGuaranteedPresent = nonNullOpVars.has(varName);
    if (isNonNullType(argDef.type) && !varGuaranteedPresent) {
      return null;
    }
    const varAccess = `vars[${JSON.stringify(varName)}]`;
    if (argDef.defaultValue !== undefined) {
      const defExpr = emitFreshValueExpr(argDef.defaultValue, addRef);
      return `(${varAccess} !== undefined ? ${varAccess} : ${defExpr})`;
    }
    return varAccess;
  }
  return null;
}

export interface PreparedFieldArgs {
  argsExpr: string;
  argsDeclCode: string;
  argsSetupCode: string;
}

function hasUnconvertedMutableValue(val: unknown, gqlType: GraphQLInputType): boolean {
  if (val === null || typeof val !== "object") {
    return false;
  }
  const unwrapped = isNonNullType(gqlType) ? gqlType.ofType : gqlType;
  if (isListType(unwrapped)) {
    const elemType = isNonNullType(unwrapped.ofType) ? unwrapped.ofType.ofType : unwrapped.ofType;
    if (!isInputObjectType(elemType)) {
      return true;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (hasUnconvertedMutableValue(item, elemType)) {
          return true;
        }
      }
    }
    return false;
  }
  if (isInputObjectType(unwrapped)) {
    const fields = unwrapped.getFields();
    const rec = val as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      const field = fields[k];
      if (field && hasUnconvertedMutableValue(rec[k], field.type)) {
        return true;
      }
    }
    return false;
  }
  // Custom scalar object value (e.g. a JSON scalar)
  return true;
}

function hasUnconvertedMutableArgs(
  fieldDef: GraphQLField<any, any>,
  staticArgs: Record<string, any>,
): boolean {
  for (const argDef of fieldDef.args) {
    if (
      argDef.name in staticArgs &&
      hasUnconvertedMutableValue(staticArgs[argDef.name], argDef.type)
    ) {
      return true;
    }
  }
  return false;
}

export function prepareFieldArguments(
  fieldDef: GraphQLField<any, any>,
  fieldNode: FieldNode,
  canMutateArgs: boolean,
  varName: string,
  nonNullOpVars: ReadonlySet<string>,
  addRef: (val: any) => string,
): PreparedFieldArgs {
  if (fieldDef.args.length === 0) {
    return {
      argsExpr: canMutateArgs ? "{}" : "EMPTY_ARGS",
      argsDeclCode: "",
      argsSetupCode: "",
    };
  }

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
    const compiledVarArgs = tryCompileVariableArgs(fieldDef, fieldNode, nonNullOpVars, addRef);
    const argsExpr = `${varName}_args`;
    if (compiledVarArgs !== null) {
      return {
        argsExpr,
        argsDeclCode: `let ${argsExpr};`,
        argsSetupCode: `${argsExpr} = ${compiledVarArgs};`,
      };
    }
    const fieldDefRef = addRef(fieldDef);
    const fieldNodeRef = addRef(fieldNode);
    return {
      argsExpr,
      argsDeclCode: `let ${argsExpr};`,
      argsSetupCode: `${argsExpr} = getArgs(${fieldDefRef}, ${fieldNodeRef}, vars);`,
    };
  }

  const staticKeys = Object.keys(staticArgs!);
  if (staticKeys.length === 0) {
    return {
      argsExpr: canMutateArgs ? "{}" : "EMPTY_ARGS",
      argsDeclCode: "",
      argsSetupCode: "",
    };
  }
  if (!canMutateArgs && !hasUnconvertedMutableArgs(fieldDef, staticArgs!)) {
    return {
      argsExpr: addRef(staticArgs),
      argsDeclCode: "",
      argsSetupCode: "",
    };
  }
  // Emit fresh object/array literals per invocation so resolver or middleware mutations never leak across requests
  return {
    argsExpr: emitFreshValueExpr(staticArgs, addRef),
    argsDeclCode: "",
    argsSetupCode: "",
  };
}
