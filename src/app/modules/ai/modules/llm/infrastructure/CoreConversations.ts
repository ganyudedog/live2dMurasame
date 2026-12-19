import type { CommandScope } from '../../../../../../../shared/cli/contracts';
import { commandPrincipal } from '../../../../../../../shared/cli/principal.js';
import { PiConversation } from './PiConversation';

/** Channel queues share the same parent agent for a verified identity. */
export class CoreConversations {
  private readonly runtimes = new Map<string, PiConversation>();

  get(modelPath: string | null, scope: CommandScope): PiConversation {
    const key = JSON.stringify([modelPath, commandPrincipal(scope)]);
    let runtime = this.runtimes.get(key);
    if (!runtime) {
      runtime = new PiConversation(key);
      this.runtimes.set(key, runtime);
    }
    return runtime;
  }

  dispose(): void {
    for (const runtime of this.runtimes.values()) runtime.dispose();
    this.runtimes.clear();
  }
}
