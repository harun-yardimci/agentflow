import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

function readSource(path) {
  return readFile(new URL(`../src/components/${path}`, import.meta.url), 'utf8');
}

// Match utilities on the same grid without depending on class order or spacing.
function assertGrid(source, ...columns) {
  const sections = [...source.matchAll(/<section\s+className="([^"]+)"/g)];
  assert.ok(sections.some(([, classes]) => {
    const tokens = classes.split(/\s+/);
    return ['grid', ...columns].every(token => tokens.includes(token));
  }), `Missing responsive grid with ${columns.join(', ')}`);
}

test('AgentsPage shows crew stats, search, responsive cards and a selected member editor', async () => {
  const source = await readSource('agents/AgentsPage.tsx');

  assert.match(source, /Crew Directory/);
  assertGrid(source, 'grid-cols-2', 'lg:grid-cols-4');
  assert.match(source, /<Input\b[^<]*placeholder="Search crew members/);
  assert.match(source, /<AgentCard\b[^<]*layout="row"/);
  assert.match(source, /<AgentCard\b[^<]*layout="card"/);
  assert.match(source, /onQuickAssign=\{handleQuickAssign\}/);
  assert.match(source, /<EmptyState\b/);
  assert.match(source, /agents\.find\([^;]*?\.id === selectedId\)\s*\?\? null/);
  assert.match(source, /selectedAgent\s*&&\s*\(\s*<AgentEditModal\b[^<]*agent=\{selectedAgent\}/);
});

test('ModelsPage shows provider detection, responsive model cards and recent usage', async () => {
  const source = await readSource('models/ModelsPage.tsx');

  assert.match(source, /Model Configuration/);
  assert.match(source, /Re-detect Providers/);
  assertGrid(source, 'grid-cols-1', 'md:grid-cols-2', 'xl:grid-cols-3');
  assert.match(source, /<ModelCard\b[^<]*onRecheck=\{detectProviders\}/);
  assert.match(source, /Recent Usage/);
  assert.match(source, /recentUsage\.length === 0 \?\s*\(\s*<EmptyState/);
  assert.match(source, /No model usage yet/);
  const usage = source.slice(source.indexOf('Recent Usage'));
  const mobile = usage.search(/className="[^"]*\bmd:hidden\b/);
  assert.ok(mobile > 0, 'Missing mobile usage list');
  for (const layout of [usage.slice(0, mobile), usage.slice(mobile)]) {
    assert.match(layout, /recentUsage\.map\(/);
    assert.match(layout, /\{item\.costLabel\}/);
  }
});

test('SettingsPage pairs each tab with content and keeps save, reset and security controls', async () => {
  const source = await readSource('settings/SettingsPage.tsx');

  assert.match(source, /<Tabs\b/);
  for (const tab of ['runtime', 'autonomy', 'notifications', 'integrations']) {
    assert.match(source, new RegExp(`<TabsTrigger\\b[^>]*value="${tab}"`));
    assert.match(source, new RegExp(`<TabsContent\\b[^>]*value="${tab}"`));
  }
  assert.match(source, /<Input\b/);
  assert.match(source, /<ToggleSwitch\b/);
  assert.match(source, /Save Changes/);
  assert.match(source, /Reset Changes/);
  assert.match(source, /Security Warning/);
});

test('LogPanel filters logs and displays their date, time and type', async () => {
  const source = await readSource('pipelines/LogPanel.tsx');

  assert.match(source, /Activity Log/);
  assert.match(source, /Search logs/);
  assert.match(source, /LOG_FILTERS\.map\(/);
  assert.match(source, /\.toLocaleDateString\(/);
  assert.match(source, /\.toLocaleTimeString\(/);
  assert.match(source, /<Badge\b[^>]*tone=\{TYPE_TONE\[log\.type\]\}/);
  assert.match(source, /splitHighlightedTokens\(log\.msg\)/);
  assert.match(source, /No logs match the current filter\./);
});
