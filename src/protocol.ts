/** In-memory schema operations. This entry never imports a driver, a model or the CLI. */
export { type AtomicOperation, applyChangeSet, type ChangeResult } from './protocol/apply.js';
export {
  type Catalog,
  type CatalogObject,
  dependenciesOf,
  emptyCatalog,
  type Member,
  queryCatalog,
  type Table,
} from './protocol/catalog.js';
export {
  catalogSchema,
  type OperationHistory,
  type OperationLog,
  operationLog,
  operationLogSchema,
  parseCatalog,
  parseOperationLog,
  replayHistory,
  replayOperations,
} from './protocol/history.js';
export { ProtocolError, parseChangeSet, parseQuery } from './protocol/input.js';
export {
  type CatalogQuery,
  type ChangeSet,
  type ChildKind,
  type ChildOperation,
  type ColumnDefinition,
  changeSetSchema,
  type Definition,
  type Expression,
  type Literal,
  type ObjectKind,
  type Operand,
  type Operation,
  PROTOCOL_VERSION,
  querySchema,
  type Reference,
  type TableDefinition,
  type TableReference,
} from './protocol/language.js';
