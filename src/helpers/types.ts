import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLList,
  GraphQLNonNull,
  GraphQLScalarType,
  GraphQLString,
  type GraphQLType,
} from "graphql";
import { type TypeOptions } from "@/decorators/types";
import { WrongNullableListOptionError } from "@/errors";
import { GraphQLISODateTime } from "@/scalars";
import { BuildContext } from "@/schema/build-context";

function wrapTypeInNestedList(
  targetType: GraphQLType,
  depth: number,
  nullable: boolean,
): GraphQLList<GraphQLType> {
  const targetTypeNonNull = nullable ? targetType : new GraphQLNonNull(targetType);

  if (depth === 0) {
    return targetType as GraphQLList<GraphQLType>;
  }
  return wrapTypeInNestedList(new GraphQLList(targetTypeNonNull), depth - 1, nullable);
}

export function convertTypeIfScalar(type: any): GraphQLScalarType | undefined {
  if (type instanceof GraphQLScalarType) {
    return type;
  }
  const scalarMap = BuildContext.scalarsMaps.find(it => it.type === type);
  if (scalarMap) {
    return scalarMap.scalar;
  }

  switch (type) {
    case String:
      return GraphQLString;
    case Boolean:
      return GraphQLBoolean;
    case Number:
      return GraphQLFloat;
    case Date:
      return GraphQLISODateTime;
    default:
      return undefined;
  }
}

export function wrapWithTypeOptions<T extends GraphQLType>(
  target: Function,
  propertyName: string,
  type: T,
  typeOptions: TypeOptions,
  nullableByDefault: boolean,
): T {
  if (
    !typeOptions.array &&
    (typeOptions.nullable === "items" || typeOptions.nullable === "itemsAndList")
  ) {
    throw new WrongNullableListOptionError(target.name, propertyName, typeOptions.nullable);
  }

  let gqlType: GraphQLType = type;

  if (typeOptions.array) {
    const isNullableArray =
      typeOptions.nullable === "items" ||
      typeOptions.nullable === "itemsAndList" ||
      (typeOptions.nullable === undefined && nullableByDefault === true);
    gqlType = wrapTypeInNestedList(gqlType, typeOptions.arrayDepth!, isNullableArray);
  }

  if (
    typeOptions.nullable === false ||
    (typeOptions.nullable === undefined && nullableByDefault === false) ||
    typeOptions.nullable === "items"
  ) {
    gqlType = new GraphQLNonNull(gqlType);
  }

  return gqlType as T;
}

const undefinedKeysCache = new WeakMap<Function, string[] | null>();

export function getUndefinedOwnKeys(Target: Function): string[] | null {
  let cached = undefinedKeysCache.get(Target);
  if (cached !== undefined) {
    return cached;
  }
  const probe = new (Target as new () => Record<string, unknown>)();
  const keys = Object.keys(probe);
  const undefinedKeys: string[] = [];
  for (const key of keys) {
    if (probe[key] === undefined) {
      undefinedKeys.push(key);
    }
  }
  cached = undefinedKeys.length > 0 ? undefinedKeys : null;
  undefinedKeysCache.set(Target, cached);
  return cached;
}

export function isScalarOrSimpleTarget(Target: any): boolean {
  return (
    typeof Target !== "function" ||
    Target === String ||
    Target === Boolean ||
    Target === Number ||
    Target === Date ||
    Target === Array ||
    Target === Promise
  );
}

export function compileTargetConverter(Target: Function): (data: any) => any {
  const undefinedKeys = getUndefinedOwnKeys(Target);
  if (undefinedKeys === null) {
    return (data: any) => {
      if (data == null || data instanceof Target) {
        return data;
      }
      const { constructor } = data;
      if (constructor === Object) {
        return Object.assign(new (Target as new () => Record<string, unknown>)(), data);
      }
      if (
        constructor === String ||
        constructor === Boolean ||
        constructor === Number ||
        constructor === Date ||
        constructor === Array ||
        constructor === Promise
      ) {
        return data;
      }
      return Object.assign(new (Target as new () => Record<string, unknown>)(), data);
    };
  }
  return (data: any) => {
    if (data == null || data instanceof Target) {
      return data;
    }
    const { constructor } = data;
    if (
      constructor !== Object &&
      (constructor === String ||
        constructor === Boolean ||
        constructor === Number ||
        constructor === Date ||
        constructor === Array ||
        constructor === Promise)
    ) {
      return data;
    }
    const instance = new (Target as new () => Record<string, unknown>)();
    for (const key of undefinedKeys) {
      if (instance[key] === undefined && !(key in data)) {
        delete instance[key];
      }
    }
    return Object.assign(instance, data);
  };
}

export function instantiateTarget(Target: Function, data: object): object {
  const undefinedKeys = getUndefinedOwnKeys(Target);
  const instance = new (Target as new () => Record<string, unknown>)();
  if (undefinedKeys !== null) {
    for (const key of undefinedKeys) {
      if (instance[key] === undefined && !(key in data)) {
        delete instance[key];
      }
    }
  }
  return Object.assign(instance, data);
}

export function convertToType(Target: any, data?: object): object | undefined {
  // skip converting undefined and null
  if (data == null) {
    return data;
  }
  // skip converting scalars (object scalar mostly)
  if (Target instanceof GraphQLScalarType) {
    return data;
  }
  // skip converting simple types
  const { constructor } = data;
  if (
    constructor === String ||
    constructor === Boolean ||
    constructor === Number ||
    constructor === Date ||
    constructor === Array ||
    constructor === Promise
  ) {
    return data;
  }
  // skip converting already converted types
  if (data instanceof Target) {
    return data;
  }
  // convert array to instances
  if (Array.isArray(data)) {
    const result = new Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      result[i] = convertToType(Target, data[i]);
    }
    return result;
  }

  return instantiateTarget(Target, data);
}

export function getEnumValuesMap<T extends object>(enumObject: T) {
  const enumKeys = Object.keys(enumObject).filter(key => Number.isNaN(parseInt(key, 10)));
  const enumMap = enumKeys.reduce<any>((map, key) => {
    // eslint-disable-next-line no-param-reassign
    map[key] = enumObject[key as keyof T];
    return map;
  }, {});
  return enumMap;
}
