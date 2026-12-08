import { AuthenticationError, AuthorizationError } from "@/errors";
import { type AuthChecker, type AuthCheckerFn, type AuthMode, type ResolverData } from "@/typings";
import { type MiddlewareFn, type NextFn } from "@/typings/middleware";
import { type IOCContainer } from "@/utils/container";
import { isPromiseLike } from "@/utils/isPromiseLike";

export const IS_TRUSTED_MIDDLEWARE = Symbol("TypeGraphQLTrustedMiddleware");

function handleAccessResult(
  accessGranted: boolean,
  authMode: AuthMode,
  roles: any[],
  next: NextFn,
): any {
  if (!accessGranted) {
    if (authMode === "null") {
      return null;
    }
    if (authMode === "error") {
      throw roles.length === 0 ? new AuthenticationError() : new AuthorizationError();
    }
  }
  return next();
}

export function AuthMiddleware(
  authChecker: AuthChecker<any, any>,
  container: IOCContainer,
  authMode: AuthMode,
  roles: any[],
): MiddlewareFn {
  let middleware: MiddlewareFn;

  if (authChecker.prototype) {
    if (container.isDefaultContainer) {
      let cachedInstance: any;
      middleware = (action: ResolverData<any>, next: NextFn) => {
        if (cachedInstance === undefined) {
          cachedInstance = container.getDefaultInstance(authChecker);
        }
        const accessGranted = cachedInstance.check(action, roles);
        if (isPromiseLike(accessGranted)) {
          return accessGranted.then(granted => handleAccessResult(granted, authMode, roles, next));
        }
        return handleAccessResult(accessGranted, authMode, roles, next);
      };
    } else {
      middleware = (action: ResolverData<any>, next: NextFn) => {
        const instanceOrPromise = container.getInstance(authChecker, action);
        if (isPromiseLike(instanceOrPromise)) {
          return instanceOrPromise.then(authCheckerInstance => {
            const accessGranted = authCheckerInstance.check(action, roles);
            if (isPromiseLike(accessGranted)) {
              return accessGranted.then(granted =>
                handleAccessResult(granted, authMode, roles, next),
              );
            }
            return handleAccessResult(accessGranted, authMode, roles, next);
          });
        }
        const accessGranted = instanceOrPromise.check(action, roles);
        if (isPromiseLike(accessGranted)) {
          return accessGranted.then(granted => handleAccessResult(granted, authMode, roles, next));
        }
        return handleAccessResult(accessGranted, authMode, roles, next);
      };
    }
  } else {
    const authCheckerFn = authChecker as AuthCheckerFn<any, any>;
    middleware = (action: ResolverData<any>, next: NextFn) => {
      const accessGranted = authCheckerFn(action, roles);
      if (isPromiseLike(accessGranted)) {
        return accessGranted.then(granted => handleAccessResult(granted, authMode, roles, next));
      }
      return handleAccessResult(accessGranted, authMode, roles, next);
    };
  }

  (middleware as any)[IS_TRUSTED_MIDDLEWARE] = true;
  return middleware;
}
