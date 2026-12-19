import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import type { GateType } from '../engine/verification-runner.js';

export interface BlueprintStageDef {
  name: string;
  color: string;
  maxParallel: number;
}

export interface BlueprintGateDef {
  name: string;
  gateType: GateType;
  command: string;
  stageIndex: number | null;
  required: boolean;
  timeoutMs: number;
}

export interface BlueprintTaskTemplate {
  name: string;
  agentId: string;
  stage: number;
  dependsOnIndices: number[];
  ownedPaths: string[];
  promptTemplate: string;
  tags: string[];
}

export interface BlueprintConfig {
  stages: BlueprintStageDef[];
  enabledAgents: string[];
  defaultGates: BlueprintGateDef[];
  defaultRules: string;
  scaffoldFiles?: Record<string, string>;
  previewCommand?: string;
  taskTemplates: BlueprintTaskTemplate[];
}

export interface FactoryBlueprint {
  id: string;
  name: string;
  description: string;
  category: string;
  isBuiltin: boolean;
  autonomyMode: 'autopilot' | 'gates_only' | 'supervised';
  defaultBudgetUsd: number | null;
  config: BlueprintConfig;
  createdAt: string;
  updatedAt: string;
}

interface BlueprintRow {
  id: string;
  name: string;
  description: string;
  category: string;
  is_builtin: number;
  autonomy_mode: string;
  default_budget_usd: number | null;
  config_json: string;
  created_at: string;
  updated_at: string;
}

const BUILTIN_BLUEPRINTS: Array<{
  id: string;
  name: string;
  description: string;
  category: string;
  autonomyMode: 'autopilot' | 'gates_only' | 'supervised';
  defaultBudgetUsd: number;
  config: BlueprintConfig;
}> = [
  {
    id: 'bp_fullstack_saas',
    name: 'Full-Stack SaaS',
    description: 'Zero-to-one web app with frozen spec, parallel API + UI build, automated verification gates, and live preview.',
    category: 'web',
    autonomyMode: 'autopilot',
    defaultBudgetUsd: 15,
    config: {
      stages: [
        { name: 'Spec & Contracts', color: '#10E5A0', maxParallel: 1 },
        { name: 'Parallel Build', color: '#FF8A00', maxParallel: 3 },
        { name: 'Verify & QA', color: '#F43F5E', maxParallel: 2 },
        { name: 'Merge & Ship', color: '#38BDF8', maxParallel: 1 },
      ],
      enabledAgents: ['architect', 'developer', 'designer', 'qa', 'deploy'],
      defaultGates: [
        { name: 'Clean Git Commit', gateType: 'git_clean_commit', command: '', stageIndex: null, required: true, timeoutMs: 30_000 },
      ],
      defaultRules: 'Follow frozen .agentflow/SPEC.md strictly. Keep parallel edits inside your owned paths. Write unit tests for all new logic and commit atomically.',
      previewCommand: 'npm run dev',
      taskTemplates: [
        {
          name: 'Architecture & API Contract',
          agentId: 'architect',
          stage: 0,
          dependsOnIndices: [],
          ownedPaths: ['docs/', '.agentflow/', 'package.json'],
          promptTemplate: 'Analyze the goal and frozen spec. Establish project structure, schemas, and shared TypeScript types for: {{intent}}',
          tags: ['architecture', 'spec'],
        },
        {
          name: 'Backend API & Data Layer',
          agentId: 'developer',
          stage: 1,
          dependsOnIndices: [0],
          ownedPaths: ['server/', 'api/', 'src/server/'],
          promptTemplate: 'Implement backend API endpoints, validation, persistence, and unit tests according to .agentflow/SPEC.md for: {{intent}}',
          tags: ['backend', 'feature'],
        },
        {
          name: 'Frontend Experience & UI',
          agentId: 'designer',
          stage: 1,
          dependsOnIndices: [0],
          ownedPaths: ['src/', 'client/', 'public/'],
          promptTemplate: 'Build the responsive frontend UI wired to the frozen API contract for: {{intent}}',
          tags: ['frontend', 'design'],
        },
        {
          name: 'Integration QA & Edge Cases',
          agentId: 'qa',
          stage: 2,
          dependsOnIndices: [1, 2],
          ownedPaths: ['tests/', 'e2e/'],
          promptTemplate: 'Verify all acceptance criteria in .agentflow/SPEC.md, run full build and tests, and fix any integration defects.',
          tags: ['test', 'qa'],
        },
        {
          name: 'Release Readiness & Delivery',
          agentId: 'deploy',
          stage: 3,
          dependsOnIndices: [3],
          ownedPaths: ['.github/', 'Dockerfile', 'README.md'],
          promptTemplate: 'Verify production build, update README with run instructions, and prepare clean delivery summary.',
          tags: ['deploy', 'documentation'],
        },
      ],
    },
  },
  {
    id: 'bp_api_service',
    name: 'API Microservice',
    description: 'Typed REST/GraphQL service with OpenAPI contract, database migrations, security checks, and automated tests.',
    category: 'backend',
    autonomyMode: 'autopilot',
    defaultBudgetUsd: 10,
    config: {
      stages: [
        { name: 'Contract & Schema', color: '#10E5A0', maxParallel: 1 },
        { name: 'Core Services', color: '#FF8A00', maxParallel: 2 },
        { name: 'Hardening & Tests', color: '#F43F5E', maxParallel: 2 },
        { name: 'Ship', color: '#38BDF8', maxParallel: 1 },
      ],
      enabledAgents: ['architect', 'developer', 'qa', 'deploy'],
      defaultGates: [
        { name: 'Clean Git Commit', gateType: 'git_clean_commit', command: '', stageIndex: null, required: true, timeoutMs: 30_000 },
      ],
      defaultRules: 'Strict input validation, zero secrets in code, deterministic tests, conventional commits.',
      taskTemplates: [
        {
          name: 'OpenAPI & Data Schema',
          agentId: 'architect',
          stage: 0,
          dependsOnIndices: [],
          ownedPaths: ['docs/', 'schema/'],
          promptTemplate: 'Design the API contract, error envelope, and database schema for: {{intent}}',
          tags: ['architecture'],
        },
        {
          name: 'API Routes & Domain Logic',
          agentId: 'developer',
          stage: 1,
          dependsOnIndices: [0],
          ownedPaths: ['src/'],
          promptTemplate: 'Implement all API routes, middleware, persistence, and error handling for: {{intent}}',
          tags: ['backend'],
        },
        {
          name: 'Security & Integration Tests',
          agentId: 'qa',
          stage: 2,
          dependsOnIndices: [1],
          ownedPaths: ['tests/'],
          promptTemplate: 'Write comprehensive integration and security edge-case tests verifying every endpoint.',
          tags: ['test', 'qa'],
        },
      ],
    },
  },
  {
    id: 'bp_cli_tool',
    name: 'CLI / SDK Package',
    description: 'Publishable command-line tool or TypeScript SDK with strict types, unit tests, and clean packaging.',
    category: 'tooling',
    autonomyMode: 'autopilot',
    defaultBudgetUsd: 8,
    config: {
      stages: [
        { name: 'Design', color: '#10E5A0', maxParallel: 1 },
        { name: 'Implementation', color: '#FF8A00', maxParallel: 2 },
        { name: 'Verify & Pack', color: '#38BDF8', maxParallel: 1 },
      ],
      enabledAgents: ['architect', 'developer', 'qa'],
      defaultGates: [
        { name: 'Clean Git Commit', gateType: 'git_clean_commit', command: '', stageIndex: null, required: true, timeoutMs: 30_000 },
      ],
      defaultRules: 'Zero external bloat, clean exit codes, helpful --help output, 100% strict TypeScript.',
      taskTemplates: [
        {
          name: 'CLI Surface & Core Spec',
          agentId: 'architect',
          stage: 0,
          dependsOnIndices: [],
          ownedPaths: ['docs/', 'package.json'],
          promptTemplate: 'Define commands, flags, exit codes, and module boundaries for: {{intent}}',
          tags: ['architecture'],
        },
        {
          name: 'Core Engine & Commands',
          agentId: 'developer',
          stage: 1,
          dependsOnIndices: [0],
          ownedPaths: ['src/', 'bin/'],
          promptTemplate: 'Implement the CLI commands and core library logic for: {{intent}}',
          tags: ['feature'],
        },
        {
          name: 'Test Suite & Packaging',
          agentId: 'qa',
          stage: 2,
          dependsOnIndices: [1],
          ownedPaths: ['tests/', 'README.md'],
          promptTemplate: 'Add unit + CLI invocation tests and verify build & package integrity.',
          tags: ['test'],
        },
      ],
    },
  },
  {
    id: 'bp_mobile_app',
    name: 'Mobile App',
    description: 'Cross-platform mobile application with product spec, component screens, state layer, and automated tests.',
    category: 'mobile',
    autonomyMode: 'gates_only',
    defaultBudgetUsd: 15,
    config: {
      stages: [
        { name: 'Product & UX Spec', color: '#10E5A0', maxParallel: 1 },
        { name: 'Screens & Logic', color: '#FF8A00', maxParallel: 2 },
        { name: 'QA & Accessibility', color: '#F43F5E', maxParallel: 1 },
      ],
      enabledAgents: ['product', 'designer', 'developer', 'qa'],
      defaultGates: [
        { name: 'Clean Git Commit', gateType: 'git_clean_commit', command: '', stageIndex: null, required: true, timeoutMs: 30_000 },
      ],
      defaultRules: 'Ensure responsive mobile ergonomics, accessibility labels, offline resilience, and clean navigation.',
      taskTemplates: [
        {
          name: 'Mobile Flows & Data Spec',
          agentId: 'product',
          stage: 0,
          dependsOnIndices: [],
          ownedPaths: ['docs/'],
          promptTemplate: 'Define screen map, user journeys, and state model for: {{intent}}',
          tags: ['design'],
        },
        {
          name: 'App Implementation',
          agentId: 'developer',
          stage: 1,
          dependsOnIndices: [0],
          ownedPaths: ['lib/', 'src/'],
          promptTemplate: 'Implement screens, routing, state management, and services for: {{intent}}',
          tags: ['frontend', 'feature'],
        },
        {
          name: 'Widget & Flow Verification',
          agentId: 'qa',
          stage: 2,
          dependsOnIndices: [1],
          ownedPaths: ['test/', 'tests/'],
          promptTemplate: 'Add automated UI and logic tests covering primary user flows and edge cases.',
          tags: ['test'],
        },
      ],
    },
  },
  {
    id: 'bp_existing_repo',
    name: 'Existing Repo Feature',
    description: 'Attach an autonomous feature/refactor factory to an existing repository with repo-aware spec and strict gates.',
    category: 'existing',
    autonomyMode: 'gates_only',
    defaultBudgetUsd: 10,
    config: {
      stages: [
        { name: 'Analyze & Spec', color: '#10E5A0', maxParallel: 1 },
        { name: 'Build', color: '#FF8A00', maxParallel: 2 },
        { name: 'Verify & Heal', color: '#F43F5E', maxParallel: 1 },
      ],
      enabledAgents: ['architect', 'developer', 'qa'],
      defaultGates: [
        { name: 'Clean Git Commit', gateType: 'git_clean_commit', command: '', stageIndex: null, required: true, timeoutMs: 30_000 },
      ],
      defaultRules: 'Respect existing repository conventions, lint rules, and test suites. Keep changes minimal, modular, and well-tested.',
      taskTemplates: [
        {
          name: 'Codebase Audit & Technical Spec',
          agentId: 'architect',
          stage: 0,
          dependsOnIndices: [],
          ownedPaths: ['.agentflow/', 'docs/'],
          promptTemplate: 'Inspect the existing codebase and produce a crisp implementation plan with exact file touches for: {{intent}}',
          tags: ['research', 'architecture'],
        },
        {
          name: 'Feature Implementation',
          agentId: 'developer',
          stage: 1,
          dependsOnIndices: [0],
          ownedPaths: ['src/', 'server/'],
          promptTemplate: 'Implement the requested changes following repository patterns and the technical spec: {{intent}}',
          tags: ['feature'],
        },
        {
          name: 'Regression & Quality Verification',
          agentId: 'qa',
          stage: 2,
          dependsOnIndices: [1],
          ownedPaths: ['tests/'],
          promptTemplate: 'Add tests covering the new behavior, verify zero regressions across the existing suite.',
          tags: ['test', 'qa'],
        },
      ],
    },
  },
];

function toBlueprint(row: BlueprintRow): FactoryBlueprint {
  let config: BlueprintConfig = {
    stages: [],
    enabledAgents: [],
    defaultGates: [],
    defaultRules: '',
    taskTemplates: [],
  };
  try {
    config = JSON.parse(row.config_json) as BlueprintConfig;
  } catch {
    // keep safe empty default
  }

  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    category: row.category ?? 'custom',
    isBuiltin: row.is_builtin === 1,
    autonomyMode: (row.autonomy_mode as FactoryBlueprint['autonomyMode']) || 'autopilot',
    defaultBudgetUsd: row.default_budget_usd ?? null,
    config,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function seedBuiltinBlueprints(): void {
  const db = getDb();
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO blueprints (
      id, name, description, category, is_builtin,
      autonomy_mode, default_budget_usd, config_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `);

  for (const bp of BUILTIN_BLUEPRINTS) {
    stmt.run(
      bp.id,
      bp.name,
      bp.description,
      bp.category,
      bp.autonomyMode,
      bp.defaultBudgetUsd,
      JSON.stringify(bp.config),
      now,
      now,
    );
  }
}

export function listBlueprints(): FactoryBlueprint[] {
  seedBuiltinBlueprints();
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM blueprints ORDER BY is_builtin DESC, name ASC',
  ).all() as BlueprintRow[];
  return rows.map(toBlueprint);
}

export function getBlueprint(id: string): FactoryBlueprint {
  seedBuiltinBlueprints();
  const db = getDb();
  const row = db.prepare('SELECT * FROM blueprints WHERE id = ?').get(id) as BlueprintRow | undefined;
  if (!row) throw new AppError(404, `Blueprint not found: ${id}`);
  return toBlueprint(row);
}

export function createBlueprint(input: {
  name: string;
  description?: string;
  category?: string;
  autonomyMode?: 'autopilot' | 'gates_only' | 'supervised';
  defaultBudgetUsd?: number | null;
  config: BlueprintConfig;
}): FactoryBlueprint {
  const db = getDb();
  const id = `bp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO blueprints (
      id, name, description, category, is_builtin,
      autonomy_mode, default_budget_usd, config_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.name.trim(),
    input.description?.trim() ?? '',
    input.category?.trim() || 'custom',
    input.autonomyMode ?? 'autopilot',
    input.defaultBudgetUsd ?? null,
    JSON.stringify(input.config),
    now,
    now,
  );

  return getBlueprint(id);
}

export function deleteBlueprint(id: string): { deleted: true } {
  const db = getDb();
  const existing = db.prepare('SELECT id, is_builtin FROM blueprints WHERE id = ?')
    .get(id) as { id: string; is_builtin: number } | undefined;
  if (!existing) throw new AppError(404, 'Blueprint not found');
  if (existing.is_builtin === 1) throw new AppError(400, 'Built-in blueprints cannot be deleted');

  db.prepare('DELETE FROM blueprints WHERE id = ?').run(id);
  return { deleted: true };
}
