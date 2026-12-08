import {
  type ArgumentNode,
  type DirectiveNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  Kind,
  type SelectionSetNode,
  isAbstractType,
  isListType,
  isNonNullType,
  typeFromAST,
} from "graphql";

export interface VarCondition {
  varName: string;
  negate: boolean;
}

export interface CollectedField {
  responseKey: string;
  fieldName: string;
  fieldNodes: FieldNode[];
  /** Empty array = always included. Otherwise OR of AND-groups. */
  conditionGroups: VarCondition[][];
  hasConditionalSubSelectionMerge: boolean;
}

const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function propAccess(objExpr: string, propName: string): string {
  if (VALID_IDENTIFIER_RE.test(propName)) {
    return `${objExpr}.${propName}`;
  }
  return `${objExpr}[${JSON.stringify(propName)}]`;
}

export function objLiteralKey(key: string): string {
  if (key === "__proto__") {
    return '["__proto__"]';
  }
  return JSON.stringify(key);
}

export function unwrapOutputType(type: GraphQLOutputType): GraphQLOutputType {
  let current = type;
  while (isNonNullType(current) || isListType(current)) {
    current = current.ofType;
  }
  return current;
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

export function emitConditionExpr(conditionGroups: VarCondition[][]): string {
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

export function collectFields(
  schema: GraphQLSchema,
  fragments: Record<string, FragmentDefinitionNode>,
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
            if (existing.conditionGroups.length > 0 || combinedConditions.length > 0) {
              const sameCondition =
                existing.conditionGroups.length === 1 &&
                combinedConditions.length > 0 &&
                conditionsEqual(existing.conditionGroups[0], combinedConditions);
              if (!sameCondition) {
                existing.hasConditionalSubSelectionMerge = true;
              }
            }
            if (!existing.fieldNodes.includes(selection)) {
              existing.fieldNodes.push(selection);
            }
            if (combinedConditions.length === 0) {
              existing.conditionGroups = [];
            } else if (existing.conditionGroups.length > 0) {
              existing.conditionGroups.push(combinedConditions);
            }
          }
        } else if (selection.kind === Kind.INLINE_FRAGMENT) {
          const typeName = selection.typeCondition?.name.value;
          if (doesFragmentTypeApply(schema, objectType, typeName)) {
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
            const fragment = fragments[fragName];
            if (fragment) {
              const fragType = typeFromAST(schema, fragment.typeCondition);
              if (
                fragType === objectType ||
                (fragType && isAbstractType(fragType) && schema.isSubType(fragType, objectType))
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
