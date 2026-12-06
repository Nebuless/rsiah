/**
 * Adapter boundary for `@earendil-works/chord` (`1.8.0`).
 *
 * Isolates Chord execution context, JSON utilities, delta ops, watch handles,
 * and Node SQLite primitives for the rest of the monorepo.
 */

export {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  type Context,
  type ContextKey,
  createContextKey,
  TODO_CONTEXT,
  traceIn,
  withAbortSignal,
  withCancel,
  withContextValue,
  withoutAbortSignal,
  withTelemetry,
} from "@earendil-works/chord/context";

export {
  apply,
  applyImmutable,
  applyImmutableBatches,
  assertSafePath,
  assertValidOp,
  assertValidWireOp,
  decoder,
  diffRevisions,
  encoder,
  isBase,
  isReplace,
  opAt,
  PathError,
  PendingOps,
  RESERVED_SEGMENTS,
  UnsafePathError,
  type Change,
  type Decoder,
  type Draft,
  type Encoder,
  type NonEmptyPath,
  type Op,
  type Path,
  type PathRef,
  type PendingTake,
  type Prepared,
  type Seg,
  type Tracker,
  type WireOp,
} from "@earendil-works/chord/delta";

export {
  copyJson,
  isJsonValue,
  type CopyJsonOptions,
  type JsonRepresentation,
  type JsonValue,
} from "@earendil-works/chord/json";

export {
  NativeWatch,
  Watch,
  type NativeWatchable,
  type NativeWatchCall,
  type NativeWatchHandle,
  type Watchable,
  type WatchCall,
  type WatchEnd,
  type WatchHandle,
} from "@earendil-works/chord/watch";

export type {
  SqliteDatabase,
  SqliteExecutor,
  SqliteValue,
} from "@earendil-works/chord/sqlite";

export {
  NodeSqliteDatabase,
  openNodeSqliteDatabase,
  type NodeSqliteDatabaseOptions,
  type NodeSqliteMode,
} from "@earendil-works/chord/sqlite/node";
