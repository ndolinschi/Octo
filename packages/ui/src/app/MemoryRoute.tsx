import { Panel } from "../components/shell/Panel";
import { MemoryPanel } from "../components/memory/MemoryPanel";
import { ProjectProvider } from "../state/project";

/** Demo only (`?demo=1#/p/<id>/memory`): the Memory view on its own, for screenshots until it has a dock tab. */
export function MemoryRoute({ projectId }: { projectId?: string }) {
  const inner = (
    <Panel className="mt-bar flex-1">
      <div className="min-h-0 flex-1">
        <MemoryPanel />
      </div>
    </Panel>
  );
  return projectId !== undefined ? (
    <ProjectProvider key={projectId} projectId={projectId}>
      {inner}
    </ProjectProvider>
  ) : (
    inner
  );
}
