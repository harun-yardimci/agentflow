import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { eventBus } from '../engine/event-bus.js';
import { rankDocumentsBm25 } from '../lib/bm25.js';

export type PlaybookCategory = 'lesson' | 'style' | 'fix' | 'architecture' | 'security';

export interface PlaybookEntry {
  id: string;
  title: string;
  category: PlaybookCategory;
  triggerPattern: string;
  guidance: string;
  sourcePipelineId: string | null;
  sourceTaskId: string | null;
  confidence: number;
  usageCount: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface PlaybookRow {
  id: string;
  title: string;
  category: string;
  trigger_pattern: string;
  guidance: string;
  source_pipeline_id: string | null;
  source_task_id: string | null;
  confidence: number;
  usage_count: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

function toPlaybook(row: PlaybookRow): PlaybookEntry {
  return {
    id: row.id,
    title: row.title,
    category: (row.category as PlaybookCategory) || 'lesson',
    triggerPattern: row.trigger_pattern ?? '',
    guidance: row.guidance,
    sourcePipelineId: row.source_pipeline_id ?? null,
    sourceTaskId: row.source_task_id ?? null,
    confidence: Number(row.confidence ?? 0.8),
    usageCount: Number(row.usage_count ?? 0),
    enabled: row.enabled !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listPlaybooks(options?: { enabledOnly?: boolean; category?: string }): PlaybookEntry[] {
  const db = getDb();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options?.enabledOnly) {
    conditions.push('enabled = 1');
  }
  if (options?.category) {
    conditions.push('category = ?');
    params.push(options.category);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM playbooks ${where} ORDER BY confidence DESC, usage_count DESC, updated_at DESC`)
    .all(...params) as PlaybookRow[];

  return rows.map(toPlaybook);
}

export function createPlaybook(input: {
  title: string;
  category?: PlaybookCategory;
  triggerPattern?: string;
  guidance: string;
  sourcePipelineId?: string | null;
  sourceTaskId?: string | null;
  confidence?: number;
  enabled?: boolean;
}): PlaybookEntry {
  const db = getDb();
  const title = input.title.trim();
  const guidance = input.guidance.trim();
  if (!title) throw new AppError(400, 'Playbook title is required');
  if (!guidance) throw new AppError(400, 'Playbook guidance is required');

  const now = new Date().toISOString();
  const id = `pb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const category: PlaybookCategory = input.category ?? 'lesson';
  const triggerPattern = (input.triggerPattern ?? '*').trim() || '*';
  const confidence = Math.max(0.1, Math.min(1, input.confidence ?? 0.85));
  const enabled = input.enabled === false ? 0 : 1;

  db.prepare(`
    INSERT INTO playbooks (
      id, title, category, trigger_pattern, guidance,
      source_pipeline_id, source_task_id, confidence, usage_count, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(
    id,
    title.slice(0, 160),
    category,
    triggerPattern.slice(0, 240),
    guidance.slice(0, 2000),
    input.sourcePipelineId ?? null,
    input.sourceTaskId ?? null,
    confidence,
    enabled,
    now,
    now,
  );

  const created = db.prepare('SELECT * FROM playbooks WHERE id = ?').get(id) as PlaybookRow;
  return toPlaybook(created);
}

export function updatePlaybook(
  id: string,
  patch: Partial<{
    title: string;
    category: PlaybookCategory;
    triggerPattern: string;
    guidance: string;
    confidence: number;
    enabled: boolean;
  }>,
): PlaybookEntry {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM playbooks WHERE id = ?').get(id) as PlaybookRow | undefined;
  if (!existing) throw new AppError(404, 'Playbook not found');

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE playbooks
    SET title = ?,
        category = ?,
        trigger_pattern = ?,
        guidance = ?,
        confidence = ?,
        enabled = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    patch.title !== undefined ? patch.title.trim().slice(0, 160) : existing.title,
    patch.category ?? existing.category,
    patch.triggerPattern !== undefined ? patch.triggerPattern.trim().slice(0, 240) : existing.trigger_pattern,
    patch.guidance !== undefined ? patch.guidance.trim().slice(0, 2000) : existing.guidance,
    patch.confidence !== undefined ? Math.max(0.1, Math.min(1, patch.confidence)) : existing.confidence,
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
    now,
    id,
  );

  const updated = db.prepare('SELECT * FROM playbooks WHERE id = ?').get(id) as PlaybookRow;
  return toPlaybook(updated);
}

export function deletePlaybook(id: string): boolean {
  const db = getDb();
  const result = db.prepare('DELETE FROM playbooks WHERE id = ?').run(id);
  return result.changes > 0;
}

/**
 * Match cross-project playbooks against a task's title, prompt, rules, and tags using
 * hybrid BM25 semantic ranking + triggerPattern matching + historical confidence weighting.
 * Global playbooks (`triggerPattern === '*'`) always qualify; semantic matches also surface
 * relevant guidance even when exact trigger keywords weren't repeated verbatim.
 */
export function findRelevantPlaybooks(
  contextText: string,
  options?: { limit?: number; incrementUsage?: boolean },
): PlaybookEntry[] {
  const db = getDb();
  const limit = options?.limit ?? 5;
  const rows = db
    .prepare('SELECT * FROM playbooks WHERE enabled = 1 ORDER BY confidence DESC, usage_count DESC')
    .all() as PlaybookRow[];

  if (rows.length === 0) return [];

  const entries = rows.map(toPlaybook);
  const haystack = contextText.toLowerCase();

  // Compute BM25 semantic relevance across title, category, triggerPattern, and guidance body
  const bm25Meta = new Map<string, { score: number; matchedTerms: number }>();
  const bm25Ranked = rankDocumentsBm25(
    contextText,
    entries.map((entry) => ({
      item: entry,
      text: `${entry.title} ${entry.category} ${entry.triggerPattern} ${entry.guidance}`,
      boost: 0.7 + entry.confidence * 0.6,
    })),
  );
  for (const r of bm25Ranked) {
    bm25Meta.set(r.item.id, { score: r.score, matchedTerms: r.matchedTerms.length });
  }

  const scored: Array<{ entry: PlaybookEntry; score: number }> = [];

  for (const entry of entries) {
    const rawTrigger = entry.triggerPattern.trim().toLowerCase();
    const bm25 = bm25Meta.get(entry.id);
    const semanticScore = bm25?.score ?? 0;
    const semanticTerms = bm25?.matchedTerms ?? 0;

    if (!rawTrigger || rawTrigger === '*' || rawTrigger === 'all') {
      scored.push({ entry, score: 1.2 + entry.confidence + semanticScore * 0.8 });
      continue;
    }

    const tokens = rawTrigger
      .split(/[,|\s]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);

    let hits = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) {
        hits += 1;
      }
    }

    if (hits > 0) {
      const ratio = hits / Math.max(1, tokens.length);
      scored.push({ entry, score: 2.5 + ratio * 3 + entry.confidence + semanticScore });
    } else if (semanticTerms >= 2 && semanticScore >= 1.5) {
      // Semantic BM25 rescue: require >=2 distinct overlapping domain terms to avoid noisy single-word false positives
      scored.push({ entry, score: 1.5 + semanticScore + entry.confidence * 0.5 });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const selected = scored.slice(0, limit).map((item) => item.entry);

  if (options?.incrementUsage && selected.length > 0) {
    const bump = db.prepare('UPDATE playbooks SET usage_count = usage_count + 1 WHERE id = ?');
    for (const pb of selected) {
      bump.run(pb.id);
    }
  }

  return selected;
}

export function formatPlaybooksForPrompt(playbooks: PlaybookEntry[]): string {
  if (playbooks.length === 0) return '';
  const lines = playbooks.map(
    (pb) => `- **[${pb.category.toUpperCase()}] ${pb.title}**: ${pb.guidance}`,
  );
  return `## Cross-Project Playbook Memory\nApply these verified lessons learned from prior factories:\n${lines.join('\n')}`;
}

/**
 * Automatically distill a reusable cross-project lesson when a task recovers via Self-Healing.
 * Deduplicates by normalized title so repeated recoveries raise confidence instead of creating clutter.
 */
export function distillPlaybookFromHeal(input: {
  pipelineId: string;
  pipelineName: string;
  taskId: string;
  taskName: string;
  failedGateNames: string[];
  resolutionSummary: string;
  tags?: string[];
}): PlaybookEntry | null {
  const db = getDb();
  const gateLabel = input.failedGateNames.filter(Boolean).slice(0, 3).join(', ') || 'verification';
  const title = `Fix ${gateLabel} failure (${input.taskName.slice(0, 48)})`;
  const cleanSummary = input.resolutionSummary.replace(/\s+/g, ' ').trim().slice(0, 420);
  if (!cleanSummary) return null;

  const keywords = new Set<string>();
  for (const tag of input.tags ?? []) {
    if (tag.trim().length >= 2) keywords.add(tag.trim().toLowerCase());
  }
  for (const word of `${gateLabel} ${input.taskName}`.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length >= 4 && !['task', 'gate', 'check', 'build', 'from', 'with', 'that'].includes(word)) {
      keywords.add(word);
    }
  }
  const triggerPattern = keywords.size > 0 ? Array.from(keywords).slice(0, 6).join(', ') : '*';

  const existing = db
    .prepare('SELECT * FROM playbooks WHERE LOWER(title) = LOWER(?) LIMIT 1')
    .get(title) as PlaybookRow | undefined;

  if (existing) {
    const updated = updatePlaybook(existing.id, {
      confidence: Math.min(0.99, existing.confidence + 0.05),
      guidance: cleanSummary,
    });
    return updated;
  }

  const created = createPlaybook({
    title,
    category: 'fix',
    triggerPattern,
    guidance: `When '${gateLabel}' fails: ${cleanSummary}`,
    sourcePipelineId: input.pipelineId,
    sourceTaskId: input.taskId,
    confidence: 0.82,
  });

  eventBus.emit('playbook:recorded', {
    pipelineId: input.pipelineId,
    pipelineName: input.pipelineName,
    status: 'completed',
    playbookId: created.id,
    title: created.title,
    category: created.category,
  });

  return created;
}
