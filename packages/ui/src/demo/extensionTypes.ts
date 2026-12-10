import type { ExtensionRecord } from "@octo/agent-client";

/** A demo plugin: its record, frontend assets by path, and backend counters. */
export type StoredDemoExtension = {
  record: ExtensionRecord;
  assets: Map<string, string>;
  stats: {
    httpRequests: number;
    turnsStarted: number;
    turnsCompleted: number;
    toolCalls: number;
    blockedTools: number;
    redactions: number;
    eventsReceived: number;
  };
};
