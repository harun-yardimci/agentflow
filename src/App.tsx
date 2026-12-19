import { useState } from 'react';
import type { PageId } from '@/types';
import { PipelineProvider, usePipelines } from '@/context/PipelineContext';
import { AgentProvider } from '@/context/AgentContext';
import { ModelProvider } from '@/context/ModelContext';
import { TelemetryProvider, useTelemetry } from '@/context/TelemetryContext';
import SetupCheck from '@/components/onboarding/SetupCheck';
import { AuthGateOverlay } from '@/components/factory/AuthGateOverlay';
import { TopBar } from '@/components/layout/TopBar';
import { FactoryHudPage } from '@/components/factory/FactoryHudPage';
import { BlueprintsPage } from '@/components/factory/BlueprintsPage';
import { AgentsPage } from '@/components/agents/AgentsPage';
import { ModelsPage } from '@/components/models/ModelsPage';
import { SettingsPage } from '@/components/settings/SettingsPage';

function AppContent() {
  const [page, setPage] = useState<PageId>('pipelines');
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [launcherBlueprintId, setLauncherBlueprintId] = useState<string | undefined>(undefined);
  const { pipelines, loading } = usePipelines();
  const { attentionCount } = useTelemetry();

  const approvalCount = pipelines
    .flatMap((p) => p.tasks)
    .filter((t) => t.status === 'awaiting_approval').length;
  const pendingCount = Math.max(approvalCount, attentionCount);

  if (loading) {
    return (
      <div className="reactor-void flex h-screen items-center justify-center">
        <span className="font-mono text-xs tracking-widest text-zinc-400 uppercase">
          Connecting to AgentFlow 3.0 Factory Engine...
        </span>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col bg-[#020204] text-text-primary">
      <TopBar page={page} pendingCount={pendingCount} setPage={setPage} />

      <div className="flex flex-1 overflow-hidden">
        {page === 'pipelines' && (
          <FactoryHudPage
            launcherBlueprintId={launcherBlueprintId}
            launcherOpen={launcherOpen}
            onCloseLauncher={() => {
              setLauncherOpen(false);
              setLauncherBlueprintId(undefined);
            }}
            onOpenLauncher={(bpId) => {
              setLauncherBlueprintId(bpId);
              setLauncherOpen(true);
            }}
          />
        )}
        {page === 'blueprints' && (
          <BlueprintsPage
            onLaunchFromBlueprint={(bpId) => {
              setLauncherBlueprintId(bpId);
              setLauncherOpen(true);
              setPage('pipelines');
            }}
          />
        )}
        {page === 'agents' && <AgentsPage />}
        {page === 'models' && <ModelsPage />}
        {page === 'settings' && <SettingsPage />}
      </div>
    </div>
  );
}

export default function App() {
  return (
    <AuthGateOverlay>
      <SetupCheck>
        <PipelineProvider>
          <TelemetryProvider>
            <ModelProvider>
              <AgentProvider>
                <AppContent />
              </AgentProvider>
            </ModelProvider>
          </TelemetryProvider>
        </PipelineProvider>
      </SetupCheck>
    </AuthGateOverlay>
  );
}
