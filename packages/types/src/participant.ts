import type { ToolPolicy, ApprovalAuthority } from './tool.js';
import type { ModelConfig } from './config.js';
import type { MiddlewareInstanceConfig } from './middleware.js';

export type ParticipantType = 'agent' | 'service' | 'user' | 'mock' | 'external';
export type ParticipantStatus = 'active' | 'retired';

export interface ConnectorIdentity {
  connector: string;
  externalId: string;
}

export interface BaseParticipant {
  id: string;
  name: string;
  type: ParticipantType;
  tools: Record<string, ToolPolicy>;
  approvalAuthority?: ApprovalAuthority;
  status?: ParticipantStatus;
  identities?: ConnectorIdentity[];
  operator?: boolean;
  protected?: boolean;
  middleware?: MiddlewareInstanceConfig[];
  middlewareRevision?: number;
  /**
   * Milliseconds a synchronous communicate from this participant waits for a
   * human reply. Overrides the collective `communication.replyTimeoutMs`.
   * `null` waits indefinitely.
   */
  replyTimeoutMs?: number | null;
  /**
   * Base directory for file tools and default process execution. Absolute or
   * relative to the collective workspace root. Absent inherits
   * `CollectiveConfig.workspaceRoot`, else the collective (launch) root. This is
   * a default base, not a sandbox.
   */
  workspaceRoot?: string;
  /** Instance ID of the participant's default workspace. */
  defaultWorkspace?: string;
  /** Group tags this participant belongs to. */
  groups?: string[];
  /** Participant IDs this participant may reach. */
  contacts?: string[];
  /** Group names this participant may reach. */
  contactGroups?: string[];
}

export interface AgentConfig extends BaseParticipant {
  type: 'agent';
  model: ModelConfig;
  systemPrompt: string;
  maxIterations: number;
  runtimeConfig?: Record<string, unknown>;
}

export interface ServiceConfig extends BaseParticipant {
  type: 'service';
  module: string;
  config?: Record<string, unknown>;
  canReceive?: boolean;
  autoStart?: boolean;
  /**
   * Participant ID to notify when this service fails to start or crashes during onMessage.
   * ServiceManager sends the error details as a message to this participant.
   */
  errorNotify?: string;
}

export interface UserConfig extends BaseParticipant {
  type: 'user';
}

export interface MockConfig extends BaseParticipant {
  type: 'mock';
  responses: string[];
}

export type ExternalSystemPromptMode = 'append' | 'replace';

export interface ExternalMcpConfig {
  /** MCP server name exposed to the harness. Defaults to 'legion'. */
  serverName?: string;
  /** Optional MCP server instructions. Omitted/empty means no instructions. */
  instructions?: string;
}

export interface ExternalHarnessConfig {
  /** Adapter id, e.g. 'opencode' or 'claude-code'. */
  adapter: string;
  /** Executable override; defaults to the adapter's command. */
  command?: string;
  /** Optional harness model id/name passed by the adapter. */
  model?: string;
  /** Turn deadline in milliseconds. */
  timeoutMs?: number;
  /**
   * Prompt template sent to the harness. Supports {{message}}, {{history}},
   * {{senderId}}, {{recipientId}}, {{participantId}}, {{conversationId}} and
   * {{replyTo}}. Defaults to '{{message}}' (verbatim incoming content).
   */
  promptTemplate?: string;
  /**
   * Approval continuation template. Supports {{approvalDecisions}}, {{history}},
   * {{participantId}} and {{conversationId}}. Defaults to '{{approvalDecisions}}'.
   */
  approvalPromptTemplate?: string;
  /** Optional base system prompt for adapters that support system-prompt injection. */
  systemPrompt?: string;
  /** Whether system-prompt injection appends to or replaces the harness default. */
  systemPromptMode?: ExternalSystemPromptMode;
  /** MCP server naming and optional server instructions passed to the harness. */
  mcp?: ExternalMcpConfig;
  /** Adapter-specific, non-secret options. */
  options?: Record<string, unknown>;
}

export interface ExternalConfig extends BaseParticipant {
  type: 'external';
  harness: ExternalHarnessConfig;
}

export type ParticipantConfig =
  AgentConfig | ServiceConfig | UserConfig | MockConfig | ExternalConfig;
