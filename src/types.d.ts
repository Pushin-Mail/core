export interface StateStore {
  getJson: (key: string) => Promise<any>;
  putJson: (key: string, value: any, options?: { expirationTtl?: number }) => Promise<void>;
  getText: (key: string) => Promise<string | null>;
  putText: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>;
  delete: (key: string) => Promise<void>;
  close?: () => void;
  listKeys?: (prefix: string) => Promise<string[]>;
  limitedWrites?: boolean;
  alertHistory?: AlertHistoryBackend;
  db?: SqlDatabaseLike;
}

export interface AlertRecord {
  type: "alert";
  alertId: string;
  sentAt: string;
  sourceKind: string;
  title: string;
  subtitle: string;
  body: string;
  summary: string;
  reason: string;
  accountType: string;
  priority: number;
  categoryId: string | null;
  quietHoursOverride: boolean;
  isUrgent: boolean;
  summarized: boolean;
  groupKey: string | null;
  conversationId: string | null;
  collapseId: string | null;
  suppressed: boolean;
  suppressedReason: "not_urgent" | "quiet_hours" | "cooldown" | "hook" | null;
}

export interface AlertHistoryBackend {
  add: (scope: string, entry: AlertRecord) => Promise<void>;
  prune: (scope: string, keep: number) => Promise<void>;
  list: (scope: string, after: string, limit: number) => Promise<{ entries: AlertRecord[]; next: string | null }>;
  get: (scope: string, id: string) => Promise<AlertRecord | null>;
  clear: (scope: string) => Promise<void>;
}

export interface SqlDatabaseLike {
  prepare?: (sql: string) => {
    bind?: (...params: any[]) => any;
    run?: (...params: any[]) => any;
    get?: (...params: any[]) => any;
    first?: (...params: any[]) => any;
    all?: (...params: any[]) => any;
  };
  exec?: (sql: string) => any;
  execute?: (sql: string, params?: any[]) => any;
  query?: (sql: string, params?: any[]) => any;
}

export interface QuietHoursConfig {
  enabled: boolean;
  start: string;
  end: string;
  timezoneOffsetMinutes: number;
  allowPriorityRules: boolean;
}

export interface TriageRules {
  alwaysUrgentSenders: string[];
  neverUrgentSenders: string[];
  alwaysUrgentConversations: string[];
  ignoreConversations: string[];
  urgentKeywords: string[];
  ignoreKeywords: string[];
  quietHours: QuietHoursConfig;
}

export interface CascadeConfig {
  enabled: boolean;
  lowThreshold: number;
  highThreshold: number;
  escalateCategories: string[];
  decisionProvider: string;
  decisionModel: string;
  decisionBaseUrl?: string;
  decisionApiKey?: string;
  decisionApiKeyOrigin?: string;
}

export interface NotificationTarget {
  id?: string;
  type: string;
  enabled?: boolean;
  accountTypes?: string[];
  categories?: string[];
  token?: string;
  appToken?: string;
  user?: string;
  userKey?: string;
  sound?: string;
  priority?: number | string;
  device?: string;
  url?: string;
  urlTitle?: string;
  retry?: number | string;
  expire?: number | string;
  [key: string]: any;
}

export interface NotificationPayload {
  title: string;
  message: string;
  sound?: string;
  priority?: number;
  accountType?: string;
  reason?: string;
  summary?: string;
  sender?: string;
  to?: string;
  subject?: string;
  body?: string;
  date?: string;
  summarized?: boolean;
  includeReason?: boolean;
  includeAccountType?: boolean;
  categoryId?: string | null;
  triagePriority?: number;
  priorityScale?: "core" | "legacy";
  priorityLevel?: "none" | "normal" | "important" | "critical";
  groupKey?: string;
  conversationId?: string;
  sourceKind?: string;
  subtitle?: string;
  collapseId?: string;
  isUrgent?: boolean;
  quietHoursOverride?: boolean;
  alertId?: string;
  sentAt?: string;
  alertStored?: boolean;
}

export interface NotificationDispatchItem {
  id: string;
  type: string;
  status: "sent" | "failed";
  error?: string;
}

export interface DispatchResult {
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  results: NotificationDispatchItem[];
  cancelled?: boolean;
}

export interface ParsedEmail {
  from: string;
  to: string;
  replyTo: string;
  subject: string;
  body: string;
  date: string;
  messageId: string;
}

export interface RuleMatchResult {
  rule: string;
  pattern: string;
}

export interface TriageSettings {
  urgencyPrompt: string;
  aiProvider: string;
  aiModels: string;
  aiGatewayId: string;
  aiBaseUrl: string;
  aiApiKey: string;
  aiApiKeyProvider: string;
  aiApiKeyOrigin: string;
  aiTemperature: number;
  aiFailureMode: "retry" | "rules_only" | "low_priority";
  aiAutoSelectModel: boolean;
  sensitivity: string;
  maxBodyLength: number;
  notifyOnError: boolean;
  alertHistory?: "auto" | "sent" | "all" | "off";
  summarize: boolean;
  includeReason: boolean;
  includeAccountType: boolean;
  defaultPriority: number;
  defaultSound: string;
  promptProfile: PromptProfile | null;
  preferPromptProfile?: boolean;
  cascade: CascadeConfig;
  rules: TriageRules;
  notificationTargets: NotificationTarget[];
  [key: string]: any;
}

export interface RuntimeEnv extends Partial<Cloudflare.Env> {
  SETTINGS_KV?: KVNamespace;
  AI?: Ai;
  SETTINGS_STORE?: StateStore;
  SETTINGS_DB?: SqlDatabaseLike;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  UPSTASH_REDIS_PREFIX?: string;
  ADMIN_TOKEN?: string;
  INGEST_TOKEN?: string;
  PUBLIC_URL?: string;
  PUSHOVER_APP_TOKEN?: string;
  PUSHOVER_USER_KEY?: string;
  AI_PROVIDER?: string;
  AI_MODELS?: string;
  AI_GATEWAY_ID?: string;
  MAX_INBOUND_BYTES?: string | number;
  AUTH_PROVIDER?: AuthProvider;
  SECRET_VAULT?: SecretVault;
  SECRET_VAULT_KEY?: string;
  SECRET_VAULT_KEY_FILE?: string;
  DEDUPE_STORE?: DedupeStore;
  CONVERSATION_BUFFER?: ConversationBuffer | null;
  CONVERSATION_BUFFER_DO?: DurableObjectNamespace;
  BUFFER_CONFIG?: Record<string, unknown>;
  UPDATE_REPO?: string;
  UPDATE_PUBLIC_KEYS?: string | Record<string, string>;
  UPDATE_RUNTIME?: string;
  UPDATE_ADAPTER?: UpdateAdapter;
  UPDATE_CRON_SECRET?: string;
  CRON_SECRET?: string;
  DISABLE_UPDATE_CHECK?: string;
  BUILD_COMMIT_SHA?: string;
  BUILD_TIMESTAMP?: string;
  VERCEL_GIT_COMMIT_SHA?: string;
  GIT_COMMIT_SHA?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_WORKER_NAME?: string;
  VERCEL?: string;
  VERCEL_ENV?: string;
  VERCEL_URL?: string;
  VERCEL_DEPLOY_HOOK_URL?: string;
  VERCEL_TOKEN?: string;
  VERCEL_PROJECT_ID?: string;
  VERCEL_TEAM_ID?: string;
  DENO_DEPLOYMENT_ID?: string;
  DENO_DEPLOY_TOKEN?: string;
  DENO_DEPLOY_PROJECT_ID?: string;
  UPDATE_WEBHOOK_URL?: string;
  UPDATE_WEBHOOK_SECRET?: string;
  UPDATE_DIR?: string;
  UPDATE_MAX_HOT_SWAPS?: string | number;
  UPDATE_MAX_MEMORY_MB?: string | number;
  UPDATE_KEEP_BUNDLES?: string | number;
  UPDATE_RESTART_MODE?: string;
  SQLITE_FILE?: string;
  DATA_FILE?: string;
  MS_GRAPH_OAUTH_CLIENT_ID?: string;
  MS_GRAPH_OAUTH_CLIENT_SECRET?: string;
  MS_GRAPH_OAUTH_TENANT_ID?: string;
  GMAIL_OAUTH_CLIENT_ID?: string;
  GMAIL_OAUTH_CLIENT_SECRET?: string;
  ZOHO_OAUTH_CLIENT_ID?: string;
  ZOHO_OAUTH_CLIENT_SECRET?: string;
  FASTMAIL_OAUTH_CLIENT_ID?: string;
  FASTMAIL_OAUTH_CLIENT_SECRET?: string;
  SOURCES_CRON_SECRET?: string;
  IMAP_TRANSPORT_FACTORY?: (options: { host: string; port?: number; tls?: boolean }) => Promise<any>;
  DNS_RESOLVER?: {
    resolveMx?: (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;
    resolveSrv?: (name: string) => Promise<Array<{ name: string; port: number; priority: number; weight: number }>>;
  };
  EMAIL_SYNC_SUPERVISOR?: { start?: () => Promise<void>; reload?: () => Promise<void>; stop?: () => Promise<void> };
}

export type Env = RuntimeEnv;

export interface TenantContext {
  orgId: string;
  userId: string;
  accountId: string;
}

export interface SenderIdentity {
  id: string;
  handle: string;
  displayName: string;
  address: string;
}

export interface MessageEnvelope {
  id?: string;
  messageId?: string;
  source?: {
    kind: "email" | "chat" | "event" | "notification";
    provider: string;
  };
  accountId?: string;
  conversation?: {
    id: string;
    type: "email" | "dm" | "group" | "channel" | "broadcast";
    name?: string;
  };
  threadId?: string;
  inReplyTo?: string;
  sender?: SenderIdentity | string;
  from?: string;
  to?: string;
  cc?: string;
  replyTo?: string;
  subject?: string;
  headers?: Record<string, unknown>;
  date?: string;
  labels?: string[];
  bodyText?: string;
  body?: string;
  bodyHtml?: string;
  quotedMessage?: { sender?: string; text: string; messageId?: string } | null;
  attachmentsMeta?: Array<{ name: string; mimeType: string; durationSec?: number; sizeBytes?: number }>;
  signals?: {
    isDirectMessage?: boolean;
    mentionsMe?: boolean;
    isReplyToMe?: boolean;
    isSystemEvent?: boolean;
    attachmentTypes?: string[];
  };
  batchMode?: "immediate" | "buffered";
  tenant?: Partial<TenantContext> | string;
}

export interface EnvelopeBatch {
  kind: "batch";
  key?: string;
  tenant?: TenantContext;
  accountId?: string;
  source?: { kind: "email" | "chat" | "event" | "notification"; provider: string };
  conversation?: { id: string; type: "email" | "dm" | "group" | "channel" | "broadcast"; name?: string };
  messages: MessageEnvelope[];
  contextMessages?: MessageEnvelope[];
  reason?: string;
  flushedAt?: string;
}

export interface PromptCategory {
  id: string;
  label: string;
  priority: number;
  notify: "always" | "if_urgent" | "never";
  enabled?: boolean;
  quietHoursOverride?: boolean;
  promptGuidance: string;
  targetFilter?: {
    targetIds?: string[];
    sound?: string;
    priority?: number;
    accountTypes?: string[];
  } | null;
}

export interface PromptProfile {
  id?: string;
  name?: string;
  mode?: "boxes" | "categories";
  priorityMode?: boolean;
  categories: PromptCategory[];
}

export interface DedupeScope {
  tenant?: TenantContext | Partial<TenantContext> | string;
  accountId?: string;
  messageId: string;
}

export interface DedupeStore {
  has: (scope: DedupeScope | string) => Promise<boolean>;
  mark: (scope: DedupeScope | string, ttlMs?: number) => Promise<void>;
  checkAndMark: (scope: DedupeScope | string, ttlMs?: number) => Promise<boolean>;
  delete: (scope: DedupeScope | string) => Promise<void>;
}

export interface SyncCursorScope {
  tenant?: TenantContext | Partial<TenantContext> | string;
  provider?: string;
  accountId?: string;
}

export interface SyncCursorStore {
  getCursor: (scope: SyncCursorScope | string) => Promise<Record<string, any> | null>;
  setCursor: (scope: SyncCursorScope | string, cursor: Record<string, any>) => Promise<Record<string, any>>;
  deleteCursor: (scope: SyncCursorScope | string) => Promise<void>;
}

export interface ConversationBuffer {
  ingest: (envelope: MessageEnvelope, options?: Record<string, any>) => Promise<any>;
  flush: (key: string, options?: { reason?: string }) => Promise<any>;
  flushDue: (atMs?: number) => Promise<any[]>;
  restorePending?: (atMs?: number) => Promise<{
    flushed: any[];
    scheduled: number;
    failed: Array<{ key: string; error: unknown }>;
  }>;
  flushAll: (reason?: string) => Promise<any[]>;
  shouldSuppressAlert: (key: string, priority?: number, atMs?: number) => {
    suppressed: boolean;
    escalated: boolean;
    lastAlertedAt: number | null;
    lastAlertPriority: number | null;
  };
  recordAlert: (key: string, priority?: number, atMs?: number) => void;
  getState: (key: string) => any;
  clear: (key: string) => void;
  dispose: () => void;
}

export interface LifecycleHooks {
  beforeRules?: (ctx: Record<string, any>, input: MessageEnvelope | EnvelopeBatch) => any;
  beforeModel?: (ctx: Record<string, any>, input: MessageEnvelope | EnvelopeBatch, prompt: string) => any;
  afterTriage?: (ctx: Record<string, any>, input: MessageEnvelope | EnvelopeBatch, result: TriageResult) => any;
  beforeNotify?: (ctx: Record<string, any>, input: MessageEnvelope | EnvelopeBatch, result: TriageResult, targets: NotificationTarget[] | undefined, payload?: NotificationPayload) => any;
  onError?: (ctx: Record<string, any>, input: MessageEnvelope | EnvelopeBatch, err: unknown) => any;
}

export interface RunTriageOptions {
  dryRun?: boolean;
  settings?: Partial<TriageSettings>;
  to?: string;
  date?: string;
  messageId?: string;
  now?: Date;
  tenant?: Partial<TenantContext> | string;
  hooks?: LifecycleHooks | LifecycleHooks[];
  dedupeStore?: DedupeStore;
  trackOutage?: boolean;
  skipLiveSelection?: boolean;
  conversationBuffer?: ConversationBuffer;
  cooldownTracker?: Pick<ConversationBuffer, "shouldSuppressAlert" | "recordAlert">;
  decisionInvoker?: (env: Env, model: string, prompt: string, options?: Record<string, any>) => Promise<any>;
  decisionTimeoutMs?: number;
  invokeModel?: (env: Env, model: string, prompt: string, options?: Record<string, any>) => Promise<any>;
  listModels?: (config: Record<string, any>) => Promise<Record<string, any>>;
  dispatchNotifications?: (env: Env, payload: NotificationPayload, options?: { tenant?: TenantContext; targets?: NotificationTarget[]; beforeSend?: () => Promise<Partial<NotificationPayload>> }) => Promise<DispatchResult>;
  dispatchSystemNotifications?: (env: Env, payload: NotificationPayload, options?: { tenant?: TenantContext; targets?: NotificationTarget[] }) => Promise<DispatchResult>;
}

export interface TriageResult {
  is_urgent: boolean;
  account_type: "PERSONAL" | "WORK" | "AUTOMATED" | "OTHER";
  reason: string;
  summary: string;
  priority: number;
  category_id: string | null;
  confidence: number | null;
  _meta: {
    model: string;
    provider: string;
    source: "ai" | "rule" | "hook" | "dedupe" | "decision" | "fallback";
    fallbackMode?: "rules_only" | "low_priority";
    aiError?: AiFailureInfo;
    modelSwap?: {
      kind: "skipped_retired" | "listed_replacement" | "live_list";
      configuredModels: string[];
      usedModel: string;
      skippedModels?: Array<{ model: string; shutdownDate: string | null; replacement: string | null; source: string }>;
      chosenAt?: string;
    };
    matchedRule: RuleMatchResult | null;
    suppressedByQuietHours: boolean;
    suppressedByCooldown: boolean;
    deduplicated: boolean;
    quietHoursOverride: boolean;
    unmatched?: boolean;
    categoryId: string | null;
    priority: number;
    dispatched: boolean;
    summarized: boolean;
    fallbackAttempts: number;
    durationMs: number;
    tenant: TenantContext;
    cascade?: {
      stage: "decision" | "llm";
      escalated: boolean;
      decisionScore: number | null;
      decisionLabel: string | null;
      escalationReason?: string | null;
    };
    dispatch?: DispatchResult;
  };
}

export interface AiFailureInfo {
  type: "invalid_key" | "no_credit" | "rate_limited" | "unknown_model" | "unreachable" | "timed_out" | "invalid_output" | "unknown";
  provider: string;
  model: string;
  status: number | null;
  retryable: boolean;
  providerWide: boolean;
  summary: string;
  fixField: string | null;
  fixLabel: string;
  detail: string;
  hint?: string;
}

export interface SecretVaultScope {
  tenant?: TenantContext | Partial<TenantContext> | string;
  provider?: string;
  accountId?: string;
  name?: string;
}

export interface SecretVault {
  setSecret: (scope: SecretVaultScope | string, value: any) => Promise<void>;
  getSecret: (scope: SecretVaultScope | string) => Promise<any>;
  deleteSecret: (scope: SecretVaultScope | string) => Promise<void>;
  hasSecret: (scope: SecretVaultScope | string) => Promise<boolean>;
  rotateMasterKey?: (scopes: Array<SecretVaultScope | string> | SecretVaultScope | string, newMasterKey: string) => Promise<boolean>;
}

export interface MessageSource {
  id: string;
  kind: "email" | "chat" | "event" | "notification";
  readOnly?: boolean;
  start?: (handler: (envelope: MessageEnvelope, meta?: Record<string, any>) => any) => Promise<any>;
  stop?: () => Promise<void>;
}

export interface DecisionModelOutput {
  label: string;
  score: number;
  scoresByCategory?: Record<string, number>;
}

export interface OrgPolicy {
  orgDefaults?: Partial<TriageSettings>;
  orgLockedPolicies?: Partial<TriageSettings>;
}

export interface AuthResult {
  authenticated: boolean;
  status: number;
  error?: string;
  tenant?: Partial<TenantContext> | string;
  principal?: { id: string; roles: string[] };
  token?: string;
  tokenSource?: string | null;
  isCapabilityToken?: boolean;
}

export interface AuthProvider {
  id: string;
  authenticate: (request: Request, env: Env, options?: Record<string, any>) => Promise<AuthResult>;
}

export interface MobilePairingPayload {
  v: 1;
  type: "pairing";
  serverUrl: string;
  deviceId: string;
  apiToken: string;
  e2eeKey: string;
  pushEndpointHint?: string;
}

export interface MobileDeviceSummary {
  deviceId: string;
  name: string;
  status: "pending" | "claimed";
  createdAt: string;
  claimedAt: string | null;
  expiresAt: string | null;
  pushHost: string | null;
  connectionType: "unifiedpush" | "mobile-e2ee" | null;
}

export interface ConfigModule {
  getExistingToken: (env: Env, key: string) => Promise<string | null>;
  isSetupPending: (env: Env) => Promise<boolean>;
  setInitialToken: (env: Env, key: string, value?: string) => Promise<string>;
  getOrInitToken: (env: Env, key: string) => Promise<string | null>;
  rotateToken: (env: Env, key: string) => Promise<string>;
  getConfiguredModels: (env: Env, settings?: Partial<TriageSettings> | null) => string[];
  parseModelList: (value: unknown) => string[];
  getTriageSchema: (summarize?: boolean, options?: { categorized?: boolean }) => Record<string, any>;
}

export interface ParseEmailModule {
  parseEmail: (rawEmail: string | Record<string, any> | FormData | URLSearchParams, options?: { maxBodyLength?: number }) => Promise<ParsedEmail>;
}

export interface CloudflareProviderModule {
  invokeModel: (env: Env, model: string, prompt: string, options?: Record<string, any>) => Promise<any>;
}

export interface PushoverNotifierModule {
  sendPushover: (target: NotificationTarget, payload: Partial<NotificationPayload>) => Promise<any>;
}

export interface UpdateBuildInfo {
  tracked: boolean;
  version: string;
  commitSha: string | null;
  shortSha: string | null;
  builtAt: string | null;
  bundleTarget: string | null;
  label: string;
  source: "bundle" | "env" | "source";
}

export interface UpdateArtifact {
  file: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  schemaVersion: number;
  repo: string;
  releaseTag: string;
  version: string;
  commitSha: string;
  shortSha: string;
  commitMessage: string;
  builtAt: string;
  keyId: string;
  artifacts: Record<string, UpdateArtifact>;
  signature: string;
}

export interface UpdateAdapter {
  runtime: string;
  artifactTarget: string | null;
  supportsRollback: boolean;
  supportsDynamicSchedule: boolean;
  getMissingCredentials?: (creds: Record<string, string>) => string[];
  isConfigured: (creds: Record<string, string>) => boolean;
  getDashboardUrl?: (creds: Record<string, string>) => string | null;
  getCliFallback?: (repo: string) => string;
  getTelemetry?: () => Record<string, any> | null;
  apply: (ctx: {
    manifest: UpdateManifest;
    artifact: { bytes: Uint8Array; text: string; sha256: string; size: number; file: string } | null;
    creds: Record<string, string>;
    env: Env;
    fetchFn?: typeof fetch;
    repo: string;
  }) => Promise<Record<string, any>>;
  rollback: (ctx: {
    creds: Record<string, string>;
    env: Env;
    fetchFn?: typeof fetch;
  }) => Promise<Record<string, any>>;
  syncSchedule?: (ctx: {
    enabled: boolean;
    cron: string;
    previousCron: string | null;
    creds: Record<string, string>;
    fetchFn?: typeof fetch;
  }) => Promise<Record<string, any>>;
}

export interface UpdateStatus {
  current: UpdateBuildInfo;
  latest: Omit<UpdateManifest, "schemaVersion" | "repo" | "artifacts" | "signature"> | null;
  repo: string;
  disabled: boolean;
  checkedAt: string | null;
  signatureValid: boolean;
  verificationError: string | null;
  updateAvailable: boolean;
  compareUrl: string;
  config: {
    autoUpdate: boolean;
    cadence: "6h" | "daily" | "weekly";
    notifyOnSuccess: boolean;
    managedCron: string | null;
  };
  cadences: Record<string, { cron: string; intervalMs: number; label: string }>;
  state: {
    lastAutoCheckAt: string | null;
    lastAppliedSha: string | null;
    lastAppliedAt: string | null;
    lastFailedSha: string | null;
    lastError: string | null;
    lastFailedAt: string | null;
  };
  adapter: {
    runtime: string;
    mode: string;
    configured: boolean;
    missingCredentials: string[];
    supportsRollback: boolean;
    supportsDynamicSchedule: boolean;
    dashboardUrl: string | null;
    cliFallback: string;
    telemetry: Record<string, any> | null;
  };
  provisioning: {
    status: "ready" | "needs_credentials" | "failed" | "unverified" | "not_applicable";
    missingCredentials: string[];
    error: string | null;
  };
  credentials: {
    fields: Record<string, { configured: boolean; source: "env" | "store" | "none"; value?: string }>;
    vaultEncrypted: boolean;
  };
}
