//! Shared foundation of every Omegastar Zero module (the TypeScript port of `omz-core`).
//! Configuration, application state, the database pool and the migration runner, the error type,
//! the request actor, pagination, the audit log, settings, timestamps and the module contract.

export * as acme from "./acme.ts";
export { Acme, LETS_ENCRYPT } from "./acme.ts";
export { ADMIN, Actor, type ActorData, type ActorKind, type Membership, type MembershipLookup } from "./actor.ts";
export * as audit from "./audit.ts";
export type { AuditEntry, AuditPosition } from "./audit.ts";
export { jsonParam } from "./audit.ts";
export { type Authenticator, headerStr, setupActor, setupAuthenticator } from "./auth.ts";
export * as config from "./config.ts";
export {
  type Access,
  type Bouncer,
  BOUNCER_PORT,
  Config,
  ConfigError,
  DAEMON_HOST,
  DEFAULT_PATH,
  INTERNAL_PORT,
  K3S_CONFIG,
  K3S_POD_NETWORK,
  KEYCLOAK_HEALTH_URL,
  Runtime,
  Secret,
  type Service,
  type Services,
} from "./config.ts";
export { cryptoProvider, installCryptoProvider } from "./crypto.ts";
export {
  arr,
  arrayParam,
  Db,
  type DbTypes,
  type ElementType,
  type Executor,
  JSON_NULL,
  one,
  optional,
  poolOptions,
  query,
  type Reserved,
  type Row,
  SCHEMA,
  type Sql,
  transaction,
  type Tx,
  wrapSql,
} from "./db.ts";
export { type PgConnectOptions, parsePgUrl, toUrlLossy } from "./pgurl.ts";
export { clientOptions } from "./db.ts";
export type { PgSystem } from "./pgurl.ts";
export {
  compareUtf8,
  type ErrorBody,
  type ErrorDetail,
  type ErrorKind,
  HINT_RETRY,
  HINT_STARTING,
  isCallerAbort,
  isConnectOrTimeout,
  markConnectError,
  OmzError,
  PoolTimedOut,
  RowNotFound,
  sqlState,
} from "./error.ts";
export {
  actorOf,
  bodyBytes,
  bodyLimit,
  bodyText,
  DEFAULT_BODY_LIMIT,
  errorResponse,
  formBody,
  hasJsonContentType,
  jsonBody,
  jsonValue,
  listQuery,
  MultipartError,
  onError,
  type OmzEnv,
  type OmzVariables,
  type PathKind,
  pathI64,
  pathParam,
  pathStruct,
  pathTuple,
  pathUuid,
  pathUuids,
  type PathValue,
  pathValue,
  queryParams,
  readJson,
  readQuery,
  Rejection,
  utf8Error,
  untypedBody,
} from "./hono.ts";
export { Field, type Mime, Multipart, multipart, type MultipartField, parseBoundary, parseMime } from "./multipart.ts";
export {
  BadScheme,
  captureLeafCertificate,
  CertificateRefused,
  CONNECT_TIMEOUT_MS,
  ConnectTimeout,
  type HttpBody,
  HttpClient,
  type HttpClientOptions,
  type HttpHeaders,
  type HttpInit,
  MAX_REDIRECTS,
  NoProxy,
  parseProxy,
  PinMismatch,
  POOL_IDLE_TIMEOUT_MS,
  Proxies,
  ProxyTunnelError,
  RedirectError,
  type RedirectPolicy,
  REQUEST_TIMEOUT_MS,
  wasResent,
  webpkiLeafRefusal,
} from "./http.ts";
export { ANY_SIGALGS, peerChain, WEBPKI_SIGALGS, webpkiChainRefusal, webpkiLeafKeyRefusal } from "./webpki.ts";
export { MimeError, MultipartForm, MultipartPart } from "./http-multipart.ts";
export * as ids from "./ids.ts";
export { isUuid, MAX_UUID, NIL_UUID, newId, requireV7, uuidFromU128, uuidSimple, uuidVersion } from "./ids.ts";
export { type Migration, MigrateError, Migrator, runMigrations } from "./migrate.ts";
export { MIGRATOR } from "./migrations/index.ts";
export * as module from "./module.ts";
export { Module, type ModuleSpec, ModuleState, setState, syncStates } from "./module.ts";
export { type IpAddr, parseIpAddr, SocketAddr } from "./net.ts";
export * as openapi from "./openapi.ts";
export { copyOpenApi, emptyOpenApi, mergeOpenApi, newOpenApi, type OpenApi, serializeOpenApi } from "./openapi.ts";
export { normalizeOpenApi, type Operation, type Parameter } from "./openapi.ts";
export {
  adaptGenerated,
  MODULE_LICENSE,
  type ModuleDocInfo,
  moduleOpenApi,
  named,
  OpenApiRegistry,
  type ResponseConfig,
  type RouteConfig,
  type ZodOpenAPIMetadata,
} from "./openapi-zod.ts";
export { DEFAULT_LIMIT, decodeCursor, encodeCursor, ListQuery, MAX_LIMIT, Page } from "./page.ts";
export { Base64Error, decodeBase64, decodeBase64Pem, decodeBase64UrlNoPad } from "./base64.ts";
export type { PersonRef } from "./person.ts";
export * as settings from "./settings.ts";
export { SETUP_COMPLETE } from "./settings.ts";
export { AppState, DRAIN_REASON, type Mode, WeakAppState } from "./state.ts";
export {
  chronoNaive,
  chronoTimestamp,
  logTimestamp,
  nowNanos,
  nowTimestamp,
  nowTimestampDb,
  timestampFromMicros,
  timestampFromNanos,
  timestampMicros,
  timestampNanos,
  toDbPrecision,
} from "./time.ts";
export {
  type Answer,
  arrived,
  bodyOf,
  dial,
  Exchange,
  ExchangeError,
  type ExchangeErrorKind,
  type ExchangeInit,
  type Handshake,
  MAX_HEADER_SIZE,
  openUpstream,
  type OutBody,
  pause,
  rawPairs,
  Receiver,
  receiverCloseCode,
  RETRY_WAIT_MS,
  sendAgain,
  Sender,
  setLength,
  type Upstream,
  type UpstreamInit,
  WebSocket,
} from "./proxykit.ts";
export { describeUuidError, parseUuid, type UuidError, uuidErrorText } from "./uuid.ts";
export { parseRfc3339Strict, parseYmd } from "./serde/chrono.ts";
export { formatUtc, parseInstant } from "./serde/chrono.ts";
export { numberOf } from "./serde/schema.ts";
export { parseJsonBytes } from "./json.ts";
export { USER_AGENT, VERSION } from "./version.ts";
export { DebugField, dbg, debugStr, type Level, type Logger, logger } from "./log.ts";
export { changesTo, type Unsubscribe, until, waitFor, Watch, type Watchable } from "./watch.ts";
export {
  F64,
  f64,
  formatF64,
  json,
  jsonResponse,
  jsonText,
  jsonTextPretty,
  num,
  parseJson,
  parseJsonKeepingNumbers,
  parseJsonLossless,
  RawJson,
  readValue,
  rawJson,
  sortKeys,
} from "./json.ts";
export {
  MAX_MESSAGE_BYTES,
  type PingEvents,
  type UpgradeEnv,
  upgradeHeaders,
  upgradeWebSocket,
  websocket,
} from "./ws.ts";
export {
  blockingCause,
  blockingInline,
  blockingPoolSize,
  blockingStats,
  runBlocking,
  type RunOptions,
  setBlockingInline,
  shutdownBlocking,
  withTransfer,
} from "./blocking.ts";
export {
  bool,
  char,
  datetime,
  datetimeDb,
  deserializeForm,
  deserializeJson,
  deserializeJsonText,
  deserializeQuery,
  deserializeValue,
  f32,
  f64Num,
  fromStr,
  fromValue,
  i8,
  i16,
  i32,
  i64,
  i64Exact,
  ipAddr,
  isize,
  isizeExact,
  naiveDate,
  pathBuf,
  parseDateTime,
  parseDateTimeDb,
  parsePairs,
  parseRustBool,
  parseRustFloat,
  parseRustInt,
  queryFromUri,
  serde,
  SerdeError,
  type IntName,
  type SerdeMeta,
  string,
  u8,
  u16,
  u32,
  u64,
  u64Exact,
  usize,
  usizeExact,
  uuid,
  value,
} from "./serde/index.ts";
export * as toml from "./toml.ts";
