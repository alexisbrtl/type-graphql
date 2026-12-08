import { GraphQLScalarType } from "graphql";
import { type TypeValue } from "@/decorators/types";
import { convertToType, getUndefinedOwnKeys, isScalarOrSimpleTarget } from "@/helpers/types";
import { type ClassMetadata } from "@/metadata/definitions";
import { type ArgsDictionary, type ClassType } from "@/typings";

interface CompiledField {
  name: string;
  converter: ((value: any) => any) | undefined;
}

function createCleanInstance(
  Target: Function,
  data: Record<string, any>,
  undefinedKeys: string[] | null,
): Record<string, any> {
  const instance = new (Target as new () => Record<string, any>)();
  if (undefinedKeys !== null) {
    for (const key of undefinedKeys) {
      if (instance[key] === undefined && data[key] === undefined) {
        delete instance[key];
      }
    }
  }
  return instance;
}

function createObjectConverter(Target: Function, fields: CompiledField[]): (data: any) => any {
  let undefinedKeys: string[] | null | undefined;
  const fieldCount = fields.length;

  const convertOne = (data: any): any => {
    if (data == null) {
      return data;
    }
    if (Array.isArray(data)) {
      const len = data.length;
      const out = new Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = convertOne(data[i]);
      }
      return out;
    }

    if (undefinedKeys === undefined) {
      undefinedKeys = getUndefinedOwnKeys(Target);
    }
    const instance = createCleanInstance(Target, data, undefinedKeys);
    for (let i = 0; i < fieldCount; i += 1) {
      const field = fields[i];
      const value = data[field.name];
      // don't create property for nullable field
      if (value !== undefined) {
        if (value === null || field.converter === undefined) {
          instance[field.name] = value;
        } else {
          instance[field.name] = field.converter(value);
        }
      }
    }
    return instance;
  };

  return convertOne;
}

export function compileValueConverter(
  target: TypeValue,
  inputTypesMap: Map<TypeValue, ClassMetadata>,
  compiledConverters: Map<TypeValue, ((value: any) => any) | null>,
): ((value: any) => any) | undefined {
  const cached = compiledConverters.get(target);
  if (cached !== undefined) {
    return cached ?? undefined;
  }

  const inputType = inputTypesMap.get(target);
  if (!inputType) {
    if (isScalarOrSimpleTarget(target) || target instanceof GraphQLScalarType) {
      compiledConverters.set(target, null);
      return undefined;
    }
    const fallbackConverter = (value: any): any => {
      if (value == null) {
        return value;
      }
      if (Array.isArray(value)) {
        const len = value.length;
        const out = new Array(len);
        for (let i = 0; i < len; i += 1) {
          out[i] = fallbackConverter(value[i]);
        }
        return out;
      }
      return convertToType(target, value);
    };
    compiledConverters.set(target, fallbackConverter);
    return fallbackConverter;
  }

  let inputFields = inputType.fields!;
  let superClass = Object.getPrototypeOf(inputType.target);
  while (superClass && superClass.prototype !== undefined) {
    const superInputType = inputTypesMap.get(superClass);
    if (superInputType) {
      // support overwriting fields of extended types
      const existingFieldNames = new Set(inputFields.map(field => field.name));
      const superFields = superInputType.fields!.filter(
        field => !existingFieldNames.has(field.name),
      );
      if (superFields.length > 0) {
        inputFields = [...inputFields, ...superFields];
      }
    }
    superClass = Object.getPrototypeOf(superClass);
  }

  const compiledFields: CompiledField[] = [];
  let undefinedKeys: string[] | null | undefined;

  // Register converter shell before recursing to support circular InputTypes
  const convertInput = (data: any): any => {
    if (data == null) {
      return data;
    }
    if (Array.isArray(data)) {
      const len = data.length;
      const out = new Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = convertInput(data[i]);
      }
      return out;
    }

    if (undefinedKeys === undefined) {
      undefinedKeys = getUndefinedOwnKeys(inputType.target);
    }
    const instance = createCleanInstance(inputType.target, data, undefinedKeys);
    for (const field of compiledFields) {
      const value = data[field.name];
      if (value !== undefined) {
        if (value === null || field.converter === undefined) {
          instance[field.name] = value;
        } else {
          instance[field.name] = field.converter(value);
        }
      }
    }
    return instance;
  };

  compiledConverters.set(target, convertInput);

  for (const field of inputFields) {
    const fieldTarget = field.getType();
    compiledFields.push({
      name: field.name,
      converter: compileValueConverter(fieldTarget, inputTypesMap, compiledConverters),
    });
  }

  return convertInput;
}

export function compileArgsConverter(
  argsClass: ClassType,
  inputTypesMap: Map<TypeValue, ClassMetadata>,
  argumentTypesMap: Map<TypeValue, ClassMetadata>,
  compiledConverters: Map<TypeValue, ((value: any) => any) | null>,
): (args: ArgsDictionary) => any {
  const argsType = argumentTypesMap.get(argsClass)!;

  let argsFields = argsType.fields!;
  let superClass = Object.getPrototypeOf(argsType.target);
  while (superClass && superClass.prototype !== undefined) {
    const superArgumentType = argumentTypesMap.get(superClass);
    if (superArgumentType) {
      const existingFieldNames = new Set(argsFields.map(field => field.name));
      const superFields = superArgumentType.fields!.filter(
        field => !existingFieldNames.has(field.name),
      );
      if (superFields.length > 0) {
        argsFields = [...argsFields, ...superFields];
      }
    }
    superClass = Object.getPrototypeOf(superClass);
  }

  const compiledFields: CompiledField[] = argsFields.map(field => ({
    name: field.name,
    converter: compileValueConverter(field.getType(), inputTypesMap, compiledConverters),
  }));

  return createObjectConverter(argsClass, compiledFields);
}
