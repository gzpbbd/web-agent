import type {
  AgentSnapshot,
  ThreadMessagesDto,
} from "@web-agent/contracts";
import type {
  EngineStore,
  RunRecord,
  ThreadRecord,
} from "../infrastructure/persistence/store.ts";
import type { RunWorker } from "./run-worker.ts";

/**
 * Use-cases around one conversation thread. HTTP routes stay thin and this
 * class is where engine orchestration lives.
 */
export class ThreadService {
  constructor(
    private readonly store: EngineStore,
    private readonly worker: RunWorker,
  ) {}

  createThread(id: string, agent: AgentSnapshot): Promise<ThreadRecord> {
    return this.store.createThread(id, agent);
  }

  async threadMessages(threadId: string): Promise<ThreadMessagesDto | null> {
    return this.store.listThreadMessages(threadId);
  }

  async createRun(threadId: string, content: string): Promise<RunRecord> {
    const { run } = await this.store.createRunWithUserMessage(threadId, content);
    this.worker.wake();
    return run;
  }

  async cancelRun(runId: string): Promise<RunRecord | null> {
    const outcome = await this.store.cancelRun(runId);
    if (outcome.changed && outcome.wasRunning) {
      this.worker.abortActive(runId);
    }
    return outcome.run;
  }
}
