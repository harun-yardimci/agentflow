import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AttentionItem, TelemetryEvent } from '@/types';
import * as api from '@/lib/api';
import { usePipelines } from '@/context/PipelineContext';

interface TelemetryContextValue {
  connected: boolean;
  events: TelemetryEvent[];
  attention: AttentionItem[];
  attentionCount: number;
  refreshAttention: () => Promise<void>;
}

const TelemetryContext = createContext<TelemetryContextValue | null>(null);

const MAX_EVENTS = 50;

export function TelemetryProvider({ children }: { children: ReactNode }) {
  const { refresh: refreshPipelines } = usePipelines();
  const [connected, setConnected] = useState(false);
  const [events, setEvents] = useState<TelemetryEvent[]>([]);
  const [attention, setAttention] = useState<AttentionItem[]>([]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshAttention = useCallback(async () => {
    try {
      const data = await api.fetchAttentionInbox();
      setAttention(data.items);
    } catch {
      // Non-critical — retry on next event or interval
    }
  }, []);

  const scheduleSync = useCallback(() => {
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshPipelines();
      void refreshAttention();
    }, 220);
  }, [refreshAttention, refreshPipelines]);

  useEffect(() => {
    void refreshAttention();
    const attentionPoll = setInterval(() => {
      void refreshAttention();
    }, 8000);

    if (typeof EventSource === 'undefined') {
      return () => clearInterval(attentionPoll);
    }

    const source = new EventSource('/api/events/stream', { withCredentials: true });

    source.addEventListener('connected', () => {
      setConnected(true);
    });

    source.addEventListener('heartbeat', () => {
      setConnected(true);
    });

    source.addEventListener('telemetry', (rawEvent: MessageEvent<string>) => {
      setConnected(true);
      try {
        const parsed = JSON.parse(rawEvent.data) as TelemetryEvent;
        setEvents((prev) => [parsed, ...prev].slice(0, MAX_EVENTS));
        scheduleSync();
      } catch {
        // Ignore malformed SSE payload
      }
    });

    source.onerror = () => {
      setConnected(false);
    };

    return () => {
      clearInterval(attentionPoll);
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      source.close();
    };
  }, [refreshAttention, scheduleSync]);

  return (
    <TelemetryContext.Provider
      value={{
        connected,
        events,
        attention,
        attentionCount: attention.length,
        refreshAttention,
      }}
    >
      {children}
    </TelemetryContext.Provider>
  );
}

export function useTelemetry() {
  const ctx = useContext(TelemetryContext);
  if (!ctx) throw new Error('useTelemetry must be used within TelemetryProvider');
  return ctx;
}
