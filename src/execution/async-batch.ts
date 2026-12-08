import { type GraphQLError } from "graphql";
import { isPromiseLike } from "@/utils/isPromiseLike";
import { type ListIdxArg } from "./path-info";

export const NON_NULL_ERR = Symbol("TypeGraphQLNonNullError");

export const DEFER_BATCH = 1;

export type ObjectExecFn = (
  src: any,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  listIdx: ListIdxArg,
  batch?: any,
) => any;

export type ListExecFn = (
  arr: any[],
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
  listIdx: number[],
  batch?: any,
) => any;

export interface SerialFieldEntry {
  responseKey: string;
  isNonNull: boolean;
  shouldInclude?: (vars: Record<string, any>) => boolean;
  exec: ObjectExecFn;
}

export type BatchHandler = (
  batch: AsyncBatch,
  target: any,
  value: any,
  rejected: boolean,
  savedIdx: ListIdxArg,
) => void;

function noop() {
  // empty rejection suppressor
}

export function suppressRejections(values: any[]): void {
  for (const val of values) {
    if (isPromiseLike(val)) {
      val.then(noop, noop);
    }
  }
}

export function setObjectProp(obj: Record<string, any>, key: string, value: any): void {
  if (key === "__proto__") {
    Object.defineProperty(obj, "__proto__", {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    // eslint-disable-next-line no-param-reassign
    obj[key] = value;
  }
}

export class AsyncBatch {
  promises: any[] = [];

  targets: any[] = [];

  handlers: BatchHandler[] = [];

  indices: ListIdxArg[] = [];

  hasBranch = false;

  linkChild: any[] = [];

  linkParent: any[] = [];

  linkKey: Array<string | number> = [];

  linkNonNull: boolean[] = [];

  private linkMap: Map<any, number> | null = null;

  private linkIndexedCount = 0;

  value: any = undefined;

  rootOut: any = undefined;

  rootFailed = false;

  ctx: any;

  rootVal: any;

  vars: any;

  errors: GraphQLError[];

  constructor(ctx: any, rootVal: any, vars: any, errors: GraphQLError[]) {
    this.ctx = ctx;
    this.rootVal = rootVal;
    this.vars = vars;
    this.errors = errors;
  }

  push(promise: any, target: any, handler: BatchHandler, savedIdx: ListIdxArg): void {
    this.promises.push(promise);
    this.targets.push(target);
    this.handlers.push(handler);
    this.indices.push(savedIdx);
  }

  pushBranch(promise: any, target: any, handler: BatchHandler, savedIdx: ListIdxArg): void {
    this.hasBranch = true;
    this.promises.push(promise);
    this.targets.push(target);
    this.handlers.push(handler);
    this.indices.push(savedIdx);
  }

  link(child: any, parent: any, key: string | number, isNonNull: boolean): void {
    this.linkChild.push(child);
    this.linkParent.push(parent);
    this.linkKey.push(key);
    this.linkNonNull.push(isNonNull);
  }

  fail(node: any): void {
    if (this.linkMap === null) {
      this.linkMap = new Map();
    }
    const totalLinks = this.linkChild.length;
    while (this.linkIndexedCount < totalLinks) {
      this.linkMap.set(this.linkChild[this.linkIndexedCount], this.linkIndexedCount);
      this.linkIndexedCount += 1;
    }

    let current = node;
    while (current !== undefined) {
      if (current === this.rootOut) {
        this.rootFailed = true;
        return;
      }
      const idx = this.linkMap.get(current);
      if (idx === undefined) {
        return;
      }
      const parent = this.linkParent[idx];
      if (!this.linkNonNull[idx]) {
        const key = this.linkKey[idx];
        if (key === "__proto__") {
          setObjectProp(parent, "__proto__", null);
        } else {
          parent[key] = null;
        }
        return;
      }
      current = parent;
    }
  }

  private drainConcurrent(
    initP: any[],
    initT: any[],
    initH: BatchHandler[],
    initI: ListIdxArg[],
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const state = { pending: 0, failed: false };

      const onFatal = (err: unknown) => {
        if (!state.failed) {
          state.failed = true;
          suppressRejections(this.promises);
          reject(err);
        }
      };

      const finishOne = () => {
        state.pending -= 1;
        if (state.pending === 0 && !state.failed) {
          resolve();
        }
      };

      let schedule: (
        waveP: any[],
        waveT: any[],
        waveH: BatchHandler[],
        waveI: ListIdxArg[],
        waveHasBranch: boolean,
      ) => void;

      const flushQueued = () => {
        if (this.promises.length === 0 || state.failed) {
          return;
        }
        const nextP = this.promises;
        const nextT = this.targets;
        const nextH = this.handlers;
        const nextI = this.indices;
        const nextHasBranch = this.hasBranch;
        this.promises = [];
        this.targets = [];
        this.handlers = [];
        this.indices = [];
        this.hasBranch = false;
        schedule(nextP, nextT, nextH, nextI, nextHasBranch);
      };

      schedule = (waveP, waveT, waveH, waveI, waveHasBranch) => {
        const len = waveP.length;
        if (len > 1 && !waveHasBranch) {
          state.pending += 1;
          Promise.all(waveP).then(
            resolved => {
              if (state.failed) {
                return;
              }
              try {
                for (let k = 0; k < len; k += 1) {
                  waveH[k](this, waveT[k], resolved[k], false, waveI[k]);
                }
                flushQueued();
              } catch (err) {
                onFatal(err);
                return;
              }
              finishOne();
            },
            () => {
              if (state.failed) {
                return;
              }
              schedule(waveP, waveT, waveH, waveI, true);
              finishOne();
            },
          );
          return;
        }

        state.pending += len;
        const runItem = (idx: number, val: any, rejected: boolean) => {
          if (state.failed) {
            return;
          }
          try {
            waveH[idx](this, waveT[idx], val, rejected, waveI[idx]);
            flushQueued();
          } catch (err) {
            onFatal(err);
            return;
          }
          finishOne();
        };

        for (let k = 0; k < len; k += 1) {
          const idx = k;
          Promise.resolve(waveP[idx]).then(
            v => runItem(idx, v, false),
            err => runItem(idx, err, true),
          );
        }
      };

      schedule(initP, initT, initH, initI, true);
    });
  }

  async drain(rootOut: any): Promise<any> {
    this.rootOut = rootOut;
    while (this.promises.length > 0) {
      const waveP = this.promises;
      const waveT = this.targets;
      const waveH = this.handlers;
      const waveI = this.indices;
      const waveHasBranch = this.hasBranch;
      const len = waveP.length;
      this.promises = [];
      this.targets = [];
      this.handlers = [];
      this.indices = [];
      this.hasBranch = false;

      if (len === 1) {
        let val: any;
        let rejected = false;
        try {
          // eslint-disable-next-line no-await-in-loop
          val = await waveP[0];
        } catch (err) {
          val = err;
          rejected = true;
        }
        waveH[0](this, waveT[0], val, rejected, waveI[0]);
      } else if (waveHasBranch && len <= 64) {
        // eslint-disable-next-line no-await-in-loop
        await this.drainConcurrent(waveP, waveT, waveH, waveI);
      } else {
        let resolved: any[] | undefined;
        try {
          // eslint-disable-next-line no-await-in-loop
          resolved = await Promise.all(waveP);
        } catch {
          // Error path only: settle in actual resolution/rejection order to match graphql-js error ordering
          // eslint-disable-next-line no-await-in-loop
          await new Promise<void>((resolve, reject) => {
            const state = { rem: len, settled: false };
            const runHandler = (idx: number, val: any, rejected: boolean) => {
              if (state.settled) {
                return;
              }
              try {
                waveH[idx](this, waveT[idx], val, rejected, waveI[idx]);
              } catch (handlerErr) {
                state.settled = true;
                suppressRejections(this.promises);
                reject(handlerErr);
                return;
              }
              state.rem -= 1;
              if (state.rem === 0) {
                state.settled = true;
                resolve();
              }
            };
            for (let k = 0; k < len; k += 1) {
              const idx = k;
              Promise.resolve(waveP[idx]).then(
                v => runHandler(idx, v, false),
                err => runHandler(idx, err, true),
              );
            }
          });
        }
        if (resolved !== undefined) {
          for (let k = 0; k < len; k += 1) {
            waveH[k](this, waveT[k], resolved[k], false, waveI[k]);
          }
        }
      }
    }
    return this.rootFailed ? NON_NULL_ERR : rootOut;
  }
}

export function handleListItemNonNull(
  batch: AsyncBatch,
  target: any,
  value: any,
  _rejected: boolean,
  idx: ListIdxArg,
): void {
  if (value === NON_NULL_ERR) {
    batch.fail(target);
  } else {
    // eslint-disable-next-line no-param-reassign
    target[idx as number] = value;
  }
}

export function handleListItemNullable(
  _batch: AsyncBatch,
  target: any,
  value: any,
  _rejected: boolean,
  idx: ListIdxArg,
): void {
  // eslint-disable-next-line no-param-reassign
  target[idx as number] = value === NON_NULL_ERR ? null : value;
}

export function finalizeAsyncDynamicObject(
  keys: string[],
  values: any[],
  nonNulls: boolean[],
): Promise<any> {
  return new Promise((resolve, reject) => {
    const out: Record<string, any> = {};
    const len = values.length;
    const state = { remaining: 0, failed: false, settled: false };

    // Pre-populate keys in query order so Object.keys(out) matches GraphQL spec 7.2.2
    for (let i = 0; i < len; i += 1) {
      const v = values[i];
      const key = keys[i];
      if (isPromiseLike(v)) {
        setObjectProp(out, key, undefined);
        state.remaining += 1;
        const isNN = nonNulls[i];
        v.then(
          resolved => {
            if (state.settled) {
              return;
            }
            if (resolved === NON_NULL_ERR) {
              if (isNN) {
                state.failed = true;
              } else {
                setObjectProp(out, key, null);
              }
            } else {
              setObjectProp(out, key, resolved);
            }
            state.remaining -= 1;
            if (state.remaining === 0) {
              state.settled = true;
              resolve(state.failed ? NON_NULL_ERR : out);
            }
          },
          err => {
            if (!state.settled) {
              state.settled = true;
              reject(err);
            }
          },
        );
      } else {
        setObjectProp(out, key, v);
      }
    }

    if (state.remaining === 0) {
      state.settled = true;
      resolve(out);
    }
  });
}

export function finalizeAsyncList(arr: any[], itemNonNull: boolean): Promise<any> {
  return Promise.all(arr).then(resolved => {
    const len = resolved.length;
    if (itemNonNull) {
      for (let i = 0; i < len; i += 1) {
        if (resolved[i] === NON_NULL_ERR) {
          return NON_NULL_ERR;
        }
      }
      return resolved;
    }
    for (let i = 0; i < len; i += 1) {
      if (resolved[i] === NON_NULL_ERR) {
        // eslint-disable-next-line no-param-reassign
        resolved[i] = null;
      }
    }
    return resolved;
  });
}

export function executeSerialFields(
  entries: SerialFieldEntry[],
  src: any,
  ctx: any,
  rootVal: any,
  vars: any,
  errors: GraphQLError[],
): any {
  const out: Record<string, any> = {};
  const len = entries.length;

  const runFrom = (startIndex: number): any => {
    for (let i = startIndex; i < len; i += 1) {
      const entry = entries[i];
      if (!entry.shouldInclude || entry.shouldInclude(vars)) {
        const val = entry.exec(src, ctx, rootVal, vars, errors, null, undefined);
        if (val === NON_NULL_ERR) {
          return NON_NULL_ERR;
        }
        if (isPromiseLike(val)) {
          return val.then(resolved => {
            if (resolved === NON_NULL_ERR) {
              if (entry.isNonNull) {
                return NON_NULL_ERR;
              }
              setObjectProp(out, entry.responseKey, null);
            } else {
              setObjectProp(out, entry.responseKey, resolved);
            }
            return runFrom(i + 1);
          });
        }
        setObjectProp(out, entry.responseKey, val);
      }
    }
    return out;
  };

  return runFrom(0);
}

// --- Codegen helpers owned alongside AsyncBatch so the batch handshake lives in one place ---

export function emitPropAssign(objExpr: string, key: string, valueExpr: string): string {
  if (key === "__proto__") {
    return `setObjectProp(${objExpr}, "__proto__", ${valueExpr})`;
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
    return `${objExpr}.${key} = ${valueExpr}`;
  }
  return `${objExpr}[${JSON.stringify(key)}] = ${valueExpr}`;
}

export function emitWrappedBatchHandlerCode(
  handlerName: string,
  responseKey: string,
  isNonNull: boolean,
): string {
  return [
    `function ${handlerName}(b, out, v) {`,
    `  if (v === NON_NULL_ERR) {`,
    isNonNull ? `    b.fail(out);` : `    ${emitPropAssign("out", responseKey, "null")};`,
    `  } else {`,
    `    ${emitPropAssign("out", responseKey, "v")};`,
    `  }`,
    `}`,
  ].join("\n");
}

export interface BatchChildDispatchOptions {
  varName: string;
  callExpr: (batchArg: string) => string;
  nonNullBubbleBranch: string;
  hasAsyncVar: string;
  isNonNull: boolean;
  /** True for root/non-list object fields where DEFER_BATCH is skipped to keep sync root trees fast. */
  skipDeferBatch?: boolean;
  /** Set when emitting inside a batch-aware list loop (links child directly into `out[i]`). */
  inBatchList?: boolean;
  /** Flag variable set on direct-async object fields so `obj_N_async` links the child to `out`. */
  batchedFlag?: string;
}

/**
 * Emits the AsyncBatch child-call and adoption handshake for nested objects and lists.
 * Single source of truth for `DEFER_BATCH`, `AsyncBatch` adoption, and `b.link(...)`.
 */
export function emitBatchChildDispatch(opts: BatchChildDispatchOptions): string[] {
  const {
    varName,
    callExpr,
    nonNullBubbleBranch,
    hasAsyncVar,
    isNonNull,
    skipDeferBatch,
    inBatchList,
    batchedFlag,
  } = opts;

  const beforeVar = `${varName}_b`;

  if (skipDeferBatch) {
    return [
      `  const ${beforeVar} = typeof activeBatch === "object" ? activeBatch.promises.length : -1;`,
      `  ${varName} = ${callExpr("activeBatch")};`,
      `  if (${varName} === NON_NULL_ERR) {`,
      `    ${nonNullBubbleBranch}`,
      `  } else if (${beforeVar} >= 0) {`,
      `    if (activeBatch.promises.length > ${beforeVar}) {`,
      ...(batchedFlag ? [`      ${batchedFlag} = true;`] : []),
      `      ${hasAsyncVar} = true;`,
      `    } else if (isPromise(${varName})) {`,
      `      ${hasAsyncVar} = true;`,
      `    }`,
      `  } else if (isPromise(${varName})) {`,
      `    ${hasAsyncVar} = true;`,
      `  }`,
    ];
  }

  if (inBatchList) {
    const asyncNullableWrap = isNonNull
      ? ""
      : `${varName} = ${varName}.then(r => (r === NON_NULL_ERR ? null : r));\n      `;
    return [
      `  const ${beforeVar} = typeof activeBatch === "object" ? activeBatch.promises.length : -1;`,
      `  ${varName} = ${callExpr("activeBatch || DEFER_BATCH")};`,
      `  if (${varName} === NON_NULL_ERR) {`,
      `    ${nonNullBubbleBranch}`,
      `  } else if (${beforeVar} === -1) {`,
      `    if (${varName}.constructor === AsyncBatch) {`,
      `      activeBatch = ${varName};`,
      `      ${varName} = activeBatch.value;`,
      `      activeBatch.link(${varName}, out, i, ${isNonNull});`,
      `      ${hasAsyncVar} = true;`,
      `    } else if (isPromise(${varName})) {`,
      `      ${asyncNullableWrap}hasLegacyAsync = true;`,
      `    }`,
      `  } else if (activeBatch.promises.length > ${beforeVar}) {`,
      `    activeBatch.link(${varName}, out, i, ${isNonNull});`,
      `    ${hasAsyncVar} = true;`,
      `  } else if (isPromise(${varName})) {`,
      `    ${asyncNullableWrap}hasLegacyAsync = true;`,
      `  }`,
    ];
  }

  return [
    `  const ${beforeVar} = typeof activeBatch === "object" ? activeBatch.promises.length : -1;`,
    `  ${varName} = ${callExpr("activeBatch || DEFER_BATCH")};`,
    `  if (${varName} === NON_NULL_ERR) {`,
    `    ${nonNullBubbleBranch}`,
    `  } else if (${beforeVar} === -1) {`,
    `    if (${varName}.constructor === AsyncBatch) {`,
    `      activeBatch = ${varName};`,
    `      ${varName} = activeBatch.value;`,
    ...(batchedFlag ? [`      ${batchedFlag} = true;`] : []),
    `      ${hasAsyncVar} = true;`,
    `    } else if (isPromise(${varName})) {`,
    `      ${hasAsyncVar} = true;`,
    `    }`,
    `  } else if (activeBatch.promises.length > ${beforeVar}) {`,
    ...(batchedFlag ? [`    ${batchedFlag} = true;`] : []),
    `    ${hasAsyncVar} = true;`,
    `  } else if (isPromise(${varName})) {`,
    `    ${hasAsyncVar} = true;`,
    `  }`,
  ];
}

export function emitBatchObjectEnqueueFn(opts: {
  asyncFnName: string;
  outputVars: string[];
  rawFlagNames: string[];
  literalProps: string;
  asyncHandlers: string[];
}): string {
  const { asyncFnName, outputVars, rawFlagNames, literalProps, asyncHandlers } = opts;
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
  const lines: string[] = [
    `function ${asyncFnName}(${asyncParams.join(", ")}) {`,
    `  const out = { ${literalProps} };`,
    `  let b = activeBatch;`,
    `  if (b == null || b === DEFER_BATCH) {`,
    `    b = new AsyncBatch(ctx, rootVal, vars, errors);`,
    `  }`,
  ];
  for (const handler of asyncHandlers) {
    lines.push(
      handler
        .split("\n")
        .map(l => `  ${l}`)
        .join("\n"),
    );
  }
  lines.push(`  if (origBatch == null) return b.drain(out);`);
  lines.push(`  if (origBatch === DEFER_BATCH) { b.value = out; return b; }`);
  lines.push(`  return out;`);
  lines.push(`}`);
  return lines.join("\n");
}
