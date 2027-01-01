export {
  nodeIdentity,
  listNetworkNodes,
  nodeTypeOf,
  localIdentityPath,
  resetIdentityCache,
  resetBinCache,
  CACHE_MS,
  type NodeIdentity,
  type NetworkNode,
} from './identity.js';
export {
  ServiceRegistry,
  EVICT_AFTER_FAILURES,
  type Liveness,
  type Registration,
  type RegisteredService,
  type RegistryOptions,
  type MethodDescriptor,
} from './registry.js';
export { createAgent, createServer, getAgentAuthStore, serveAgent, NODE_AGENT_PORT, type AgentOptions } from './server.js';
export { McpSourceError, McpSourceManager, type McpSourceManagerOptions,
  type McpSourceStatus, type McpSourceImportResult } from './mcp-sources.js';
export { parseMcpSourceConfig, parseMcpSharing, type McpSourceConfig, type McpSharing } from './mcp-source-config.js';
export { loadPrivateMcpSources, type PrivateMcpSources } from './mcp-client-sources.js';
export { ToolNameError, ToolNameIndex, type ToolIdentity, type NamedTool } from './mcp-tool-names.js';
export { CatalogError, detectCatalogAdapters, type CatalogAdapter, type CatalogCall, type CatalogTool } from './mcp-catalogs.js';
export type { SkillSummary, SkillSourceOrigin, SkillSourceScope, SkillResolveRequirement, SkillResolveParams,
  SkillLockEntry, SkillLock } from './skill-sources.js';
export { rediscover, type RediscoverOptions } from './rediscover.js';
export {
  reportToAgent,
  withdrawFromAgent,
  reportAndHoldRegistration,
  type ReportOptions,
} from './client.js';
export {
  callDreammateTool,
  createMcpServer,
  runMcpServer,
  MCP_TOOLS,
  type McpOptions,
} from './mcp.js';
export { startMcpHttpServer, type McpHttpOptions, type McpHttpEndpoint } from './mcp-http.js';
export {
  ACCESS_CONTROL_PORT,
  createAccessControl,
  getAccessControlAuthStore,
  startAccessControl,
  type AccessControlOptions,
} from './access-server.js';
export * from './auth-types.js';
export * from './auth-store.js';
export * from './auth-policy.js';
export { DEFAULT_AGENT_DENIED_METHODS } from './auth-policy.js';
export {
  AUTH_USAGE,
  runAuthCli,
  syncClients,
  resolveAutoAuthToken,
  normalizeAuthControlUrl,
  resolveIssuerToken,
  type SyncClientName,
  type SyncClientOutcome,
  type SyncClientsResult,
} from './auth-cli.js';
export { startDreammateNodeDaemon, type StartDaemonOptions } from './cli.js';
export {
  decidePublicAccess,
  readAccessState,
  writeAccessState,
  generateToken,
  hashToken,
  verifyToken,
  DEFAULT_TRUSTED_ZONES,
  type AccessSnapshot,
  type AccessDecision,
} from './access-control.js';
export { exportDirectory, loadDirectory, parseDirectory, saveDirectory, validateDirectory,
  type NodeDirectory, type DirectoryNode } from './node-directory.js';
export { deviceInfo, DEVICE_INFO_PROTOCOL, type DeviceInfo, type DeviceInterface, type InterfaceAddress } from './device-info.js';
export {
  EMBEDDING_PROTOCOL,
  discoverEmbeddingProviders,
  parseEmbeddingAdvertisement,
  type EmbeddingAdvertisement,
  type EmbeddingProvider,
} from './embedding-providers.js';
export {
  loadSkillsFromDir,
  parseSkillMarkdown,
  archiveSkill,
  installSkillPackage,
  listSkillArchive,
  type SkillDescriptorWithSource,
} from './skills.js';
export { name, inject, apply } from './dsh.js';
