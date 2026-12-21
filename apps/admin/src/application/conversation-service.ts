import { randomUUID } from "node:crypto";
import type {
  AgentDto,
  BootstrapDto,
  ConversationDto,
  RunDto,
  SendMessageResponse,
  ThreadMessagesDto,
  UserDto,
} from "@web-agent/contracts";
import { AppError, EngineApiError } from "../domain/errors.ts";
import {
  NEW_CONVERSATION_TITLE,
  deriveConversationTitle,
} from "../domain/defaults.ts";
import type { EngineClient } from "../infrastructure/engine-client.ts";
import type {
  AdminStore,
  ConversationRecord,
} from "../infrastructure/admin-store.ts";

export class ConversationService {
  constructor(
    private readonly store: AdminStore,
    private readonly engine: EngineClient,
    private readonly workspaceName: string,
  ) {}

  async bootstrap(user: UserDto): Promise<BootstrapDto> {
    const agent = await this.store.ensureDefaultAgent(user.id);
    const conversations = await this.store.listConversations(user.id);
    let engine: BootstrapDto["engine"] = { online: false, info: null };
    try {
      engine = { online: true, info: await this.engine.meta() };
    } catch {
      // Engine being offline should not prevent the management shell from loading.
    }
    return {
      user,
      agent,
      conversations: conversations.map((row) => this.toPublicConversation(row)),
      engine,
      workspace: { name: this.workspaceName },
    };
  }

  private toPublicConversation(record: ConversationRecord): ConversationDto {
    return {
      id: record.id,
      title: record.title,
      agentId: record.agentId,
      agentName: record.agentName,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private async requireOwned(
    userId: string,
    conversationId: string,
  ): Promise<ConversationRecord> {
    const conversation = await this.store.getConversation(userId, conversationId);
    if (!conversation) {
      throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在或无权访问");
    }
    return conversation;
  }

  async listConversations(userId: string): Promise<ConversationDto[]> {
    const rows = await this.store.listConversations(userId);
    return rows.map((row) => this.toPublicConversation(row));
  }

  async createConversation(
    userId: string,
    agentId?: string,
  ): Promise<ConversationDto> {
    let agent: AgentDto | null;
    if (agentId) {
      agent = await this.store.getAgent(userId, agentId);
      if (!agent) throw new AppError(404, "AGENT_NOT_FOUND", "智能体不存在");
    } else {
      agent = await this.store.ensureDefaultAgent(userId);
    }

    const id = randomUUID();
    await this.engine.createThread({
      id,
      agent: { id: agent.id, name: agent.name, systemPrompt: agent.systemPrompt },
    });
    try {
      const created = await this.store.createConversation({
        id,
        userId,
        agentId: agent.id,
        title: NEW_CONVERSATION_TITLE,
      });
      return this.toPublicConversation(created);
    } catch (error) {
      // Compensating cleanup keeps the engine free of orphan threads.
      await this.engine.deleteThread(id).catch(() => undefined);
      throw error;
    }
  }

  async getMessages(userId: string, conversationId: string): Promise<ThreadMessagesDto> {
    await this.requireOwned(userId, conversationId);
    try {
      return await this.engine.threadMessages(conversationId);
    } catch (error) {
      if (error instanceof EngineApiError && error.statusCode === 404) {
        throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在或已删除");
      }
      throw error;
    }
  }

  async sendMessage(
    userId: string,
    conversationId: string,
    content: string,
  ): Promise<SendMessageResponse> {
    const conversation = await this.requireOwned(userId, conversationId);
    const run = await this.engine.createRun(conversationId, content);
    const nextTitle =
      conversation.title === NEW_CONVERSATION_TITLE
        ? deriveConversationTitle(content)
        : null;
    const updated =
      (await this.store.touchConversation(userId, conversationId, nextTitle)) ??
      conversation;
    return {
      runId: run.id,
      status: run.status,
      conversation: this.toPublicConversation(updated),
    };
  }

  async renameConversation(
    userId: string,
    conversationId: string,
    title: string,
  ): Promise<ConversationDto> {
    await this.requireOwned(userId, conversationId);
    const updated = await this.store.touchConversation(userId, conversationId, title);
    if (!updated) throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    return this.toPublicConversation(updated);
  }

  async deleteConversation(userId: string, conversationId: string): Promise<void> {
    await this.requireOwned(userId, conversationId);
    try {
      await this.engine.deleteThread(conversationId);
    } catch (error) {
      if (!(error instanceof EngineApiError && error.statusCode === 404)) throw error;
    }
    await this.store.deleteConversation(userId, conversationId);
  }

  async cancelRun(
    userId: string,
    conversationId: string,
    runId: string,
  ): Promise<RunDto> {
    await this.requireOwned(userId, conversationId);
    const run = await this.engine.getRun(runId);
    if (run.threadId !== conversationId) {
      throw new AppError(404, "RUN_NOT_FOUND", "运行不存在");
    }
    return this.engine.cancelRun(runId);
  }

  async streamRunEvents(
    userId: string,
    conversationId: string,
    runId: string,
    lastEventId: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    await this.requireOwned(userId, conversationId);
    const run = await this.engine.getRun(runId);
    if (run.threadId !== conversationId) {
      throw new AppError(404, "RUN_NOT_FOUND", "运行不存在");
    }
    return this.engine.streamRunEvents(runId, lastEventId, signal);
  }
}
