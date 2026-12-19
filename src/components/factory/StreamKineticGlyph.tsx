import { cn } from '@/lib/utils';

export type KineticKind =
  | 'architect'
  | 'backend'
  | 'frontend'
  | 'qa'
  | 'healer'
  | 'release'
  | 'cli';

interface InferKineticInput {
  name?: string;
  agentId?: string;
  ownedPaths?: string[];
  category?: string;
  verificationStatus?: string;
  status?: string;
}

export function inferKineticKind(input: InferKineticInput): KineticKind {
  if (input.verificationStatus === 'healing' || input.status === 'failed' || input.status === 'blocked') {
    return 'healer';
  }

  const hay = [
    input.name ?? '',
    input.agentId ?? '',
    input.category ?? '',
    ...(input.ownedPaths ?? []),
  ]
    .join(' ')
    .toLowerCase();

  if (/(release|deploy|merge|delivery|rocket|github|ci\/cd|preview|ship|ops|devops)/.test(hay)) {
    return 'release';
  }
  if (/(qa|test|verify|gate|sentinel|audit|security|e2e|lint|spec check)/.test(hay)) {
    return 'qa';
  }
  if (/(frontend|ui|ux|design|pixel|component|react|web|css|dashboard|mobile|client)/.test(hay)) {
    return 'frontend';
  }
  if (/(backend|api|server|db|database|schema|data|forge|auth|route|service|sql|graphql)/.test(hay)) {
    return 'backend';
  }
  if (/(cli|terminal|command|script|sdk|tool|worker|codex|claude|gemini|model)/.test(hay)) {
    return 'cli';
  }
  return 'architect';
}

interface StreamKineticGlyphProps {
  kind: KineticKind;
  color: string;
  animated?: boolean;
  energized?: boolean;
  className?: string;
}

/**
 * Subtle, engineering-grade SVG micro-animations tailored to each autonomous role/type.
 * Runs cleanly on pure CSS keyframes (zero layout thrash, reduced-motion safe).
 * Set animated={false} on idle/queued cards so motion honestly reflects live activity.
 */
export function StreamKineticGlyph({
  kind,
  color,
  animated = true,
  energized = false,
  className,
}: StreamKineticGlyphProps) {
  return (
    <svg
      aria-hidden="true"
      className={cn('h-[18px] w-[18px] overflow-visible', className)}
      fill="none"
      viewBox="0 0 24 24"
    >
      {kind === 'architect' && (
        <>
          {/* Wireframe Blueprint Box + Laser Scanline */}
          <rect
            height="14"
            rx="2.5"
            stroke={color}
            strokeOpacity="0.45"
            strokeWidth="1.4"
            width="14"
            x="5"
            y="5"
          />
          <circle className={animated ? 'kinetic-layout-a' : undefined} cx="5" cy="5" fill={color} r="1.4" />
          <circle className={animated ? 'kinetic-layout-b' : undefined} cx="19" cy="5" fill={color} r="1.4" />
          <circle className={animated ? 'kinetic-layout-c' : undefined} cx="19" cy="19" fill={color} r="1.4" />
          <circle cx="5" cy="19" fill={color} fillOpacity="0.5" r="1.2" />
          <line
            className={animated ? (energized ? 'kinetic-scan-y-fast' : 'kinetic-scan-y') : undefined}
            stroke={color}
            strokeLinecap="round"
            strokeOpacity={animated ? 1 : 0.65}
            strokeWidth="1.6"
            x1="3.5"
            x2="20.5"
            y1="12"
            y2="12"
          />
        </>
      )}

      {kind === 'backend' && (
        <>
          {/* 3-Lane Mainframe Data Bus with Sliding Packets */}
          <line stroke={color} strokeLinecap="round" strokeOpacity="0.32" strokeWidth="1.4" x1="3" x2="21" y1="6.5" y2="6.5" />
          <line stroke={color} strokeLinecap="round" strokeOpacity="0.32" strokeWidth="1.4" x1="3" x2="21" y1="12" y2="12" />
          <line stroke={color} strokeLinecap="round" strokeOpacity="0.32" strokeWidth="1.4" x1="3" x2="21" y1="17.5" y2="17.5" />
          <rect className={animated ? 'kinetic-packet-1' : undefined} fill={color} height="2.6" rx="1.3" width="5.5" x="6" y="5.2" />
          <rect className={animated ? 'kinetic-packet-2' : undefined} fill={color} height="2.6" rx="1.3" width="4.5" x="11" y="10.7" />
          <rect className={animated ? 'kinetic-packet-3' : undefined} fill={color} height="2.6" rx="1.3" width="5.5" x="8" y="16.2" />
        </>
      )}

      {kind === 'frontend' && (
        <>
          {/* Breathing Spatial Viewport Blocks */}
          <rect
            height="16"
            rx="2.5"
            stroke={color}
            strokeOpacity="0.45"
            strokeWidth="1.4"
            width="18"
            x="3"
            y="4"
          />
          <rect className={animated ? 'kinetic-layout-a' : undefined} fill={color} fillOpacity={animated ? 1 : 0.7} height="3.2" rx="1" width="12.5" x="5.75" y="6.6" />
          <rect className={animated ? 'kinetic-layout-b' : undefined} fill={color} fillOpacity={animated ? 1 : 0.55} height="5.4" rx="1" width="5.2" x="5.75" y="11.5" />
          <rect className={animated ? 'kinetic-layout-c' : undefined} fill={color} fillOpacity={animated ? 1 : 0.8} height="5.4" rx="1" width="5.8" x="12.45" y="11.5" />
        </>
      )}

      {kind === 'qa' && (
        <>
          {/* Precision Verification Radar Sweep */}
          <circle cx="12" cy="12" r="8.2" stroke={color} strokeOpacity="0.35" strokeWidth="1.3" />
          <circle cx="12" cy="12" r="4.2" stroke={color} strokeOpacity="0.25" strokeWidth="1.1" />
          <g className={animated ? (energized ? 'kinetic-radar-fast' : 'kinetic-radar') : undefined}>
            <path
              d="M12 12 L12 3.8 A8.2 8.2 0 0 1 19.1 7.9 Z"
              fill={color}
              fillOpacity={animated ? 0.3 : 0.16}
            />
            <line stroke={color} strokeLinecap="round" strokeWidth="1.5" x1="12" x2="12" y1="12" y2="3.8" />
          </g>
          <circle cx="12" cy="12" fill={color} r="1.4" />
        </>
      )}

      {kind === 'healer' && (
        <>
          {/* Diagnostic Self-Healing ECG Oscilloscope */}
          <path
            d="M2.5 12 H6.5 L8.8 6.5 L11.8 17.5 L14.5 9.5 L16.6 12 H21.5"
            stroke={color}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeOpacity="0.28"
            strokeWidth="1.4"
          />
          <path
            className={animated ? 'kinetic-ecg' : undefined}
            d="M2.5 12 H6.5 L8.8 6.5 L11.8 17.5 L14.5 9.5 L16.6 12 H21.5"
            stroke={color}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.8"
          />
        </>
      )}

      {kind === 'release' && (
        <>
          {/* Converging Git Merge Train with Rising Commit Spark */}
          <path
            d="M7 19 V12 C7 9.5 12 9.5 12 7 V5"
            stroke={color}
            strokeLinecap="round"
            strokeOpacity="0.55"
            strokeWidth="1.5"
          />
          <path
            d="M17 19 V12 C17 9.5 12 9.5 12 7"
            stroke={color}
            strokeLinecap="round"
            strokeOpacity="0.35"
            strokeWidth="1.5"
          />
          <circle cx="7" cy="19" fill={color} fillOpacity="0.6" r="1.6" />
          <circle cx="17" cy="19" fill={color} fillOpacity="0.45" r="1.6" />
          <circle cx="12" cy="5" fill={color} r="1.8" />
          {animated && (
            <circle
              className={energized ? 'kinetic-merge-spark-fast' : 'kinetic-merge-spark'}
              cx="12"
              cy="12"
              fill="#ffffff"
              r="1.7"
            />
          )}
        </>
      )}

      {kind === 'cli' && (
        <>
          {/* Live CLI Terminal Prompt + Blinking Execution Cursor */}
          <rect
            height="15"
            rx="2.5"
            stroke={color}
            strokeOpacity="0.4"
            strokeWidth="1.4"
            width="18"
            x="3"
            y="4.5"
          />
          <polyline
            points="7.2 9.5 10.2 12 7.2 14.5"
            stroke={color}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.6"
          />
          <line
            className={animated ? 'animate-blink' : undefined}
            stroke={color}
            strokeLinecap="round"
            strokeWidth="1.8"
            x1="12.2"
            x2="16.8"
            y1="14.5"
            y2="14.5"
          />
        </>
      )}
    </svg>
  );
}

interface CardEdgeRailProps {
  rgb: [number, number, number];
  energized?: boolean;
  steady?: boolean;
}

/**
 * Subtle luminous vertical kinetic rail along the left edge of a card.
 */
export function CardEdgeRail({ rgb, energized = false, steady = false }: CardEdgeRailProps) {
  const [r, g, b] = rgb;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute top-2 bottom-2 left-0 w-[2px] overflow-hidden rounded-full"
      style={{
        backgroundColor: `rgba(${r}, ${g}, ${b}, ${steady ? 0.45 : 0.16})`,
      }}
    >
      {!steady && (
        <span
          className={cn(
            'block h-1/2 w-full rounded-full',
            energized ? 'kinetic-edge-beam-fast' : 'kinetic-edge-beam',
          )}
          style={{
            background: `linear-gradient(to bottom, transparent, rgba(${r}, ${g}, ${b}, 0.95), transparent)`,
          }}
        />
      )}
    </span>
  );
}
