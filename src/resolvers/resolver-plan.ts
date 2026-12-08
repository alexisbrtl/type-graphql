import { type GraphQLFieldResolver } from "graphql";

export const TYPE_GRAPHQL_RESOLVER_PLAN = Symbol("TypeGraphQLResolverPlan");

export interface RootConversion {
  target: Function;
  convert: (data: any) => any;
}

/**
 * Discriminated execution plan attached to TypeGraphQL-generated resolvers.
 * Read by `src/execution/` to select optimal compiled dispatch without leaking resolver internals.
 */
export type ResolverExecutionPlan =
  | {
      strategy: "basic-property";
      fieldName: string;
    }
  | {
      strategy: "internal-getter";
      fieldName: string;
      rootConversion: RootConversion;
    }
  | {
      strategy: "direct-root";
      rootConversion: RootConversion;
      invoke: (convertedRoot: any) => any;
    }
  | {
      strategy: "direct-root-arg";
      rootConversion: RootConversion;
      argName: string;
      invoke: (convertedRoot: any, argValue: any) => any;
    }
  | {
      strategy: "handler";
      needsInfo: boolean;
      needsArgs: boolean;
      hasMiddlewares: boolean;
      rootConversion?: RootConversion;
    };

export function attachResolverPlan(
  resolver: GraphQLFieldResolver<any, any, any>,
  plan: ResolverExecutionPlan,
): GraphQLFieldResolver<any, any, any> {
  // eslint-disable-next-line no-param-reassign
  (resolver as any)[TYPE_GRAPHQL_RESOLVER_PLAN] = plan;
  return resolver;
}

export function getResolverPlan(
  resolver: GraphQLFieldResolver<any, any, any> | undefined,
): ResolverExecutionPlan | undefined {
  return resolver ? (resolver as any)[TYPE_GRAPHQL_RESOLVER_PLAN] : undefined;
}
