export {
  buildManifest,
  routingOptions,
  extractApiExports,
  extractPageConfig,
  fileToUrlPattern,
} from './manifest.js';

export type {
  RouteManifest,
  ApiRoute,
  PageRoute,
  LayoutRoute,
  RouteKind,
  PageMode,
  HttpMethod,
} from './manifest.js';

export type {
  ComputeClass,
  DedicatedSize,
  FunctionMemory,
  NormalizedRouteCompute,
  RouteComputeRequest,
} from '@celsian/vura-compiler';

export {
  defineConfig,
  checkBodyLimit,
  checkCacheMaxEntries,
  checkPublicCacheControl,
} from './config.js';

export type {
  VuraConfig,
  VuraAdapter,
  ThenConfig,
  ThenAdapter,
  AdapterBuildContext,
} from './config.js';

export {
  build,
  generateServerEntry,
  generateFunctionEntry,
  generateTaskEntry,
  // Adapters emit per-route artifacts into their own output directory and hit
  // the same accretion problem core's build() does, so they share the sweep.
  pruneStaleOutputs,
  GLOBAL_HOOKS_FILENAMES,
  findGlobalHooksFile,
} from './build.js';

export type {
  BuildResult,
} from './build.js';

export { precompressStaticAssets } from './precompress.js';

// The shared `@celsian/vura-core` runtime-shim allowlist. Adapters bundle a
// project's server modules the same way core does and must resolve a bare
// `@celsian/vura-core` import to the same set of exports.
export {
  vuraCoreRuntimeShimContents,
  serverlessRevalidateStubs,
  vuraBrowserResolvePlugin,
  coreModuleExt,
  CORE_PACKAGE_DIR,
} from './runtime-shim.js';

export type { RuntimeShimOptions } from './runtime-shim.js';

// Page emission for the serverless adapters. Cloudflare and Lambda both have to
// turn `manifest.pages` into something their runtime serves, and the last time
// two adapters kept their own copy of a shared list the feature was unbuildable
// on both — see runtime-shim.ts.
export {
  serverPagesOf,
  prerenderedPagesOf,
  pageDegradations,
  pagesRuntimeShimContents,
  generatePagesModuleSource,
  bundlePagesModule,
  collectPageAssets,
  copyPageAssets,
  writeAssetSecurityHeaders,
  adapterCorePackageDir,
  serverlessRuntimeShimPlugin,
  bundleScheduledTaskRunner,
} from './adapter-pages.js';

export type { PageAsset } from './adapter-pages.js';

export {
  renderStaticPages,
  clientLayoutPayload,
  layoutExportsLoader,
  wrapDocument,
  escapeHtml,
  formatDevErrorHtml,
  DEFAULT_PAGE_TITLE,
  CLIENT_PAGE_SHELL,
  generateClientPageEntry,
} from './static-render.js';

export type {
  PageRenderResult,
  DocumentOptions,
  StaticRenderOptions,
} from './static-render.js';

export {
  parseNodeBody,
  PARSE_BODY_SOURCE,
} from './body-parser.js';

export type {
  BodyParserOptions,
} from './body-parser.js';

export {
  compileRoutes,
  matchApiPath,
  compilePageRoutes,
  matchPageRoute,
  queryFromUrl,
  QUERY_FROM_URL_SOURCE,
  ROUTE_PARAMS_SOURCE,
} from './match.js';

export type {
  CompiledRoute,
  RouteMatch,
  CompiledPageRoute,
  PageRouteMatch,
} from './match.js';

export {
  finalizeNodeHandlerResult,
} from './handler.js';

export type {
  VuraRequest,
  VuraReply,
  VuraHandler,
  ThenRequest,
  ThenReply,
  ThenHandler,
  NodeHandlerFinalizationState,
  NodeHandlerFinalizationResult,
} from './handler.js';


export {
  Logger,
  ChildLogger,
  getLogger,
  createLogger,
  setDefaultLogger,
} from './logger.js';

export type {
  LogLevel,
  LogFormat,
  LogEntry,
  LoggerConfig,
  RequestLogContext,
} from './logger.js';

export {
  defineSchema,
  validate,
  withValidation,
  validateRequest,
  validateTaskInput,
  VALIDATE_REQUEST_SOURCE,
} from './validation.js';

export type {
  ZodLikeSchema,
  RouteSchema,
  ValidatedData,
  ValidationError,
  ValidationResult,
  ValidatableRequest,
  TaskInputSchema,
  TaskInputValidation,
} from './validation.js';

export { enqueue } from './enqueue.js';
export { ServerFragment, loadFragments, type ServerFragmentProps } from './fragment.js';
export { fragmentResponse, createFragmentCache, type FragmentCacheOptions } from './fragment-server.js';
export { defineFormAction, actionFormToken } from './runtime/action-form.js';
export type { FormActionHandler } from './runtime/action-form.js';
export { DRAFT_COOKIE_NAME, enableDraft, disableDraft, isDraftMode } from './draft.js';
export type { DraftOptions } from './draft.js';
export { after, waitUntil } from './after.js';
export { negotiateLocale, localePath, splitLocalePath, createTranslator } from './runtime/i18n.js';
export type { LocaleConfig, LocaleMatch, LocaleDictionary } from './runtime/i18n.js';

export type {
  EnqueueOptions,
  EnqueueResult,
} from './enqueue.js';

export {
  HookRegistry,
  createHookRegistry,
  getHookRegistry,
  setDefaultHookRegistry,
  executeWithHooks,
  HOOK_HELPERS_SOURCE,
  HEADER_ACCESSORS_SOURCE,
  RUN_API_REQUEST_SOURCE,
} from './hooks.js';

export type {
  OnRequestHook,
  OnErrorHook,
  OnResponseHook,
  ResponseInfo,
  RouteHooks,
} from './hooks.js';

export {
  HttpError,
  ErrorCode,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  methodNotAllowed,
  conflict,
  rateLimited,
  internalError,
  serviceUnavailable,
  formatErrorResponse,
  sendErrorResponse,
  renderErrorPage,
  setGlobalErrorHandler,
  getGlobalErrorHandler,
  reportError,
  getErrorMode,
  isHttpError,
  VURA_HTTP_ERROR,
} from './errors.js';

export type {
  ErrorCodeValue,
  ErrorMode,
  ErrorBoundaryResult,
  ErrorPageHandler,
  GlobalErrorHandler,
} from './errors.js';

export {
  streamResponse,
  createSSEChannel,
  streamFile,
  getMimeType,
  parseRangeHeader,
} from './streaming.js';

export type {
  FileStreamOptions,
  SSEChannel,
  StreamableResponse,
  StreamableRequest,
} from './streaming.js';

export {
  buildWhatRoutes,
  createVuraRenderRoute,
  createPagesHandler,
} from './runtime/pages.js';

export type {
  RuntimePage,
  WhatPageRoute,
  PagesHandlerOptions,
} from './runtime/pages.js';

export {
  buildVuraCacheTagHeader,
  MAX_VURA_CACHE_TAGS,
  MAX_VURA_CACHE_TAG_LENGTH,
} from './runtime/cache-tags.js';

export {
  createVuraCache,
  revalidatePath,
  revalidateTag,
} from './runtime/cache.js';

export type {
  VuraCacheConfig,
} from './runtime/cache.js';

export {
  createApiApp,
} from './runtime/api-app.js';

export type {
  RuntimeApiRoute,
  GlobalHooks,
  ApiAppOptions,
} from './runtime/api-app.js';

export {
  applyThenCompat,
} from './compat.js';

export {
  startVuraServer,
  serveStaticIfFound,
  parseIncomingUrl,
  HASHED_CLIENT_BUNDLE,
  IMMUTABLE_CACHE_CONTROL,
  REVALIDATE_CACHE_CONTROL,
} from './runtime/server.js';

export {
  DEFAULT_SECURITY_HEADERS,
  checkSecurityConfig,
  resolveSecurityHeaders,
  setSecurityHeaders,
  isSecurityHeader,
  withSecurityHeaders,
  securityHeadersSource,
} from './security-headers.js';

export type {
  SecurityConfig,
  SecurityHeadersConfig,
  SecurityHeaderList,
} from './security-headers.js';

export type {
  VuraServerOptions,
  VuraServer,
} from './runtime/server.js';

export {
  runTaskOnce,
  createLocalChildDispatch,
  createTaskResultStore,
  isTaskAdminAuthorized,
  isTaskAdminRequestAuthorized,
  timingSafeStringEqual,
  registerTaskCrons,
  readOptionalJsonBody,
  buildTaskEnvelope,
} from './runtime/tasks.js';

export { taskNameFromPattern, taskRunConfig, taskRetryDelay, readTaskDispatch } from './task-route.js';
export type { TaskDispatch } from './task-route.js';

export type {
  TaskRunResult,
  TaskRunDefinition,
  TaskHandlerContext,
  RunTaskOnceOptions,
  TaskAdminJob,
  TaskAttempt,
  TaskRunEnvelope,
} from './runtime/tasks.js';

// Durable-execution step API for tasks.
export {
  createTaskStep,
  SuspendSignal,
  isSuspendSignal,
  DuplicateStepKeyError,
} from './runtime/steps.js';

export type {
  TaskStep,
  Waitpoint,
  WaitpointKind,
  StepRecord,
  StepEnqueueOptions,
  ChildRunResult,
  LocalChildDispatch,
  EnqueueFn,
} from './runtime/steps.js';

export type {
  HotPeer,
  HotPeerEvents,
  HotRequest,
  HotWebsocketHandler,
} from './runtime/hot.js';

export {
  isOriginAllowed,
  createWsUpgradeHandler,
  createNoServerWebSocketServer,
} from './runtime/ws-upgrade.js';

export type {
  WsUpgradeHandler,
  WsUpgradeHandlerOptions,
  WsRegistryLike,
} from './runtime/ws-upgrade.js';

// Re-export Node↔Web bridge helpers from @celsian/core so vite-plugin and cli
// can import them without taking a direct @celsian/core dep.
export { nodeToWebRequest, writeWebResponse } from '@celsian/core';

// Celsian's request/reply types. VuraRequest adds the parsed `body` alias the
// API app installs; VuraReply is CelsianReply.
export type { CelsianRequest, CelsianReply } from '@celsian/core';

export {
  cookieSession,
  readSession,
} from './auth.js';

// Separate module, same public path: see ./auth-jwt.ts for why these two
// cannot sit beside cookieSession.
export {
  jwt,
  createJWTGuard,
} from './auth-jwt.js';

export type {
  CookieSessionOpts,
  ReadSessionOpts,
  SessionRequest,
  SessionReply,
} from './auth.js';
export type { SessionData } from './signed-cookie.js';

// ─── Server-side data fetching (RFC 0001) ───

export {
  useLoaderData,
  createLoaderContext,
  runLoaderChain,
  serializeLoaderPayload,
  readLoaderPayload,
  isLoaderNotFound,
  isLoaderRedirect,
  LoaderNotFoundError,
  LoaderRedirectError,
  LOADER_PAYLOAD_ID,
} from './runtime/loader.js';

export { createVuraStreamRoute, isStreamingPage, NOT_FOUND_HTML } from './runtime/pages.js';
export type { RenderRouteOptions } from './runtime/pages.js';

export type {
  Loader,
  LoaderContext,
  LoaderData,
  LoaderSegment,
  LoaderChainResult,
} from './runtime/loader.js';

// ─── Middleware ───

export {
  createMiddlewareRunner,
  compileMatcher,
  parseCookies,
} from './runtime/middleware.js';

export type {
  MiddlewareContext,
  MiddlewareHandler,
  MiddlewareConfig,
  MiddlewareModule,
  MiddlewareCookies,
  MiddlewareResult,
  MiddlewareRewrite,
  MiddlewareRunner,
} from './runtime/middleware.js';

// ─── Server actions ───

export {
  actionRegistry,
  registerActionModules,
  actionId,
  dispatchAction,
  issueActionToken,
} from './runtime/actions.js';

export type {
  ActionFn,
  ActionRegistry,
  ActionOutcome,
  ActionRequestLike,
  ActionDispatchOptions,
} from './runtime/actions.js';

export {
  ACTIONS_DIR,
  ACTION_ENDPOINT,
  actionModuleId,
  extractActionExports,
  generateActionStub,
  vuraActionsStubPlugin,
} from './actions-build.js';

export type { ActionModule } from './manifest.js';
