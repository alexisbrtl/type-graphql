// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore 'class-validator' might not be installed by user
import { type ValidationError, type ValidatorOptions } from "class-validator";
import { type TypeValue } from "@/decorators/types";
import { ArgumentValidationError } from "@/errors";
import { type ValidateSettings } from "@/schema/build-context";
import { type ResolverData, type ValidatorFn } from "@/typings";
import { isPromiseLike } from "@/utils/isPromiseLike";

const shouldArgBeValidated = (argValue: unknown): boolean =>
  argValue !== null && typeof argValue === "object";

type ValidateOrRejectFn = (object: object, validatorOptions?: ValidatorOptions) => Promise<void>;

let cachedValidateOrReject: ValidateOrRejectFn | undefined;
let loadingValidateOrReject: Promise<ValidateOrRejectFn> | undefined;

function getValidateOrReject(): ValidateOrRejectFn | Promise<ValidateOrRejectFn> {
  if (cachedValidateOrReject !== undefined) {
    return cachedValidateOrReject;
  }
  if (loadingValidateOrReject === undefined) {
    // Dynamic import to avoid making 'class-validator' a peer dependency when `validate: true` is not set
    loadingValidateOrReject = import("class-validator").then(mod => {
      cachedValidateOrReject = mod.validateOrReject;
      return cachedValidateOrReject;
    });
  }
  return loadingValidateOrReject;
}

function buildValidatorOptions(
  globalValidateSettings: ValidateSettings,
  argValidateSettings: ValidateSettings | undefined,
): ValidatorOptions {
  const validatorOptions: ValidatorOptions = {
    ...(typeof globalValidateSettings === "object" ? globalValidateSettings : {}),
    ...(typeof argValidateSettings === "object" ? argValidateSettings : {}),
  };
  if (validatorOptions.skipMissingProperties !== false) {
    validatorOptions.skipMissingProperties = true;
  }
  if (validatorOptions.forbidUnknownValues !== true) {
    validatorOptions.forbidUnknownValues = false;
  }
  return validatorOptions;
}

function runClassValidator(
  validateOrReject: ValidateOrRejectFn,
  argValue: any,
  validatorOptions: ValidatorOptions,
): Promise<any> {
  let validationPromise: Promise<unknown>;
  if (Array.isArray(argValue)) {
    const promises: Array<Promise<void>> = [];
    for (const item of argValue) {
      if (shouldArgBeValidated(item)) {
        promises.push(validateOrReject(item, validatorOptions));
      }
    }
    validationPromise = Promise.all(promises);
  } else {
    validationPromise = validateOrReject(argValue, validatorOptions);
  }
  return validationPromise.then(
    () => argValue,
    err => {
      throw new ArgumentValidationError(err as ValidationError[]);
    },
  );
}

export type CompiledArgValidator = (
  argValue: any | undefined,
  argType: TypeValue,
  resolverData: ResolverData,
) => any;

export function compileArgValidator(
  globalValidateSettings: ValidateSettings,
  argValidateSettings: ValidateSettings | undefined,
  globalValidateFn: ValidatorFn | undefined,
  argValidateFn: ValidatorFn | undefined,
): CompiledArgValidator | undefined {
  const validateFn = argValidateFn ?? globalValidateFn;
  if (typeof validateFn === "function") {
    return (argValue, argType, resolverData) => {
      const result = validateFn(argValue, argType, resolverData);
      if (isPromiseLike(result)) {
        return result.then(() => argValue);
      }
      return argValue;
    };
  }

  const validate = argValidateSettings !== undefined ? argValidateSettings : globalValidateSettings;
  if (validate === false) {
    return undefined;
  }

  const validatorOptions = buildValidatorOptions(globalValidateSettings, argValidateSettings);
  return argValue => {
    if (!shouldArgBeValidated(argValue)) {
      return argValue;
    }
    const validateOrRejectOrPromise = getValidateOrReject();
    if (isPromiseLike(validateOrRejectOrPromise)) {
      return validateOrRejectOrPromise.then(validateOrReject =>
        runClassValidator(validateOrReject, argValue, validatorOptions),
      );
    }
    return runClassValidator(validateOrRejectOrPromise, argValue, validatorOptions);
  };
}

export function validateArg(
  argValue: any | undefined,
  argType: TypeValue,
  resolverData: ResolverData,
  globalValidateSettings: ValidateSettings,
  argValidateSettings: ValidateSettings | undefined,
  globalValidateFn: ValidatorFn | undefined,
  argValidateFn: ValidatorFn | undefined,
): any | Promise<any | undefined> {
  const validateFn = argValidateFn ?? globalValidateFn;
  if (typeof validateFn === "function") {
    const result = validateFn(argValue, argType, resolverData);
    if (isPromiseLike(result)) {
      return result.then(() => argValue);
    }
    return argValue;
  }

  const validate = argValidateSettings !== undefined ? argValidateSettings : globalValidateSettings;
  if (validate === false || !shouldArgBeValidated(argValue)) {
    return argValue;
  }

  const validatorOptions = buildValidatorOptions(globalValidateSettings, argValidateSettings);
  const validateOrRejectOrPromise = getValidateOrReject();
  if (isPromiseLike(validateOrRejectOrPromise)) {
    return validateOrRejectOrPromise.then(validateOrReject =>
      runClassValidator(validateOrReject, argValue, validatorOptions),
    );
  }
  return runClassValidator(validateOrRejectOrPromise, argValue, validatorOptions);
}
