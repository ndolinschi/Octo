import type { Bridge, CommandRun, CommandSuggestion, StartedCommandRun } from "@octo/agent-client";

export type CommandRunOptions = {
  reviewId?: string | undefined;
  workspaceId?: string | undefined;
};

export type CommandSuggestionsOptions = {
  workspaceId?: string | undefined;
};

const normWs = (id?: string): string | undefined => (id && id !== "shared" ? id : undefined);

/** The command methods of a bridge bound to one project, all present (the bridge's are optional: HTTP bridge and demo only). */
export type CommandsApi = {
  suggestions(options?: CommandSuggestionsOptions): Promise<CommandSuggestion[]>;
  run(name: string, options?: string | CommandRunOptions): Promise<StartedCommandRun>;
  list(reviewId?: string): Promise<CommandRun[]>;
  get(runId: string): Promise<CommandRun>;
  stop(runId: string): Promise<CommandRun>;
};

export function commandsApi(b: Bridge, p: string): CommandsApi | null {
  if (!b.listCommandSuggestions || !b.runCommand || !b.listCommandRuns || !b.getCommandRun || !b.stopCommandRun) return null;
  const suggestions = b.listCommandSuggestions.bind(b);
  const run = b.runCommand.bind(b);
  const list = b.listCommandRuns.bind(b);
  const get = b.getCommandRun.bind(b);
  const stop = b.stopCommandRun.bind(b);
  return {
    suggestions: (options) => {
      const workspaceId = normWs(options?.workspaceId);
      return suggestions(p, workspaceId ? { workspaceId } : undefined);
    },
    run: (name, options) => {
      if (typeof options === "string") {
        return run(p, name, options ? { reviewId: options } : undefined);
      }
      const reviewId = options?.reviewId || undefined;
      const workspaceId = normWs(options?.workspaceId);
      const opts =
        reviewId || workspaceId
          ? {
              ...(reviewId ? { reviewId } : {}),
              ...(workspaceId ? { workspaceId } : {}),
            }
          : undefined;
      return run(p, name, opts);
    },
    list: (reviewId) => list(p, reviewId ? { reviewId } : undefined),
    get: (id) => get(p, id),
    stop: (id) => stop(p, id),
  };
}
