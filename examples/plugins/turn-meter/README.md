# Turn Meter (`turn-meter`)

Example Octo runtime plugin (`octo.plugin/v1`) that subscribes to harness turn and tool events and exposes typed **Code Mode** tools over the backend JSON-RPC protocol (`tool/call`).

## Exposed Code Mode API

When this plugin is enabled and **Code Mode** is turned on in a project's settings, Octo automatically adds the following declarations to the generated `.d.ts`:

```ts
declare const plugins: {
  readonly turnMeter: {
    stats(input?: { includeRecent?: boolean }): Promise<{
      turnsStarted: number;
      turnsCompleted: number;
      toolCalls: number;
      toolErrors: number;
      totalToolDurationMs: number;
      byTool: Record<string, number>;
      recent?: { toolName: string; isError: boolean; durationMs: number; source?: string }[];
    }>;
    topTools(input?: { limit?: number }): Promise<{
      tools: { name: string; calls: number; errors: number; avgDurationMs: number }[];
    }>;
    reset(): Promise<{ reset: boolean }>;
  };
};
```

## Example `run_code` snippet

```ts
const s = await plugins.turnMeter.stats({ includeRecent: true });
const top = await plugins.turnMeter.topTools({ limit: 3 });
return {
  turns: s.turnsCompleted,
  calls: s.toolCalls,
  topTools: top.tools,
};
```

## Packaging & installing

```bash
cd examples/plugins/turn-meter
zip -r /tmp/turn-meter.zip plugin.json backend/
```

Upload `/tmp/turn-meter.zip` in **Settings → Plugins** (or `POST /v1/extensions/install?enable=true`).
