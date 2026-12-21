import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TaskDrawer } from '@/components/pipelines/TaskDrawer';
import { ModelProvider } from '@/context/ModelContext';
import type { Task } from '@/types';

function renderTask(status: Task['status']) {
  const task: Task = {
    id: 'task', name: 'Check totals', agentId: 'dev', model: 'codex', status,
    approval: 'auto', stage: 0, dependsOn: [], input: 'Check rounding', output: null,
    tokens: null, duration: null, priority: null, timeoutMs: 0, tags: [],
    taskType: 'planned', sourceTaskId: null, stageId: null, createdAt: null,
    worktreePath: null, worktreeStatus: null,
  };
  return renderToStaticMarkup(
    <ModelProvider>
      <TaskDrawer
        task={task} tasks={[task]} agents={[]} pipelineId="p"
        onClose={vi.fn()} onUpdate={vi.fn()} onRetry={vi.fn()}
        onAbort={vi.fn()} onStart={vi.fn()} onApprove={vi.fn()}
      />
    </ModelProvider>,
  );
}

describe('task detail actions', () => {
  it('shows Stop and explicit steering while the agent is running', () => {
    const html = renderTask('running');
    expect(html).toContain('aria-label="Steering instruction"');
    expect(html).toContain('aria-label="Steer"');
    expect(html).toContain('Stop');
    expect(html).toContain('Steering interrupts');
    expect(html).not.toContain('aria-label="Send"');
    expect(html).not.toContain('aria-label="Attach files to task"');
  });

  it('offers attachments and disables sending an empty follow-up', () => {
    const html = renderTask('completed');
    expect(html).toContain('aria-label="Follow-up message"');
    expect(html).toContain('aria-label="Attach files to task"');
    expect(html).toMatch(/<button(?=[^>]*disabled=)[^>]*aria-label="Send"/);
    expect(html).not.toContain('aria-label="Steer"');
  });

  it('allows retries without a message and warns about expired sessions', () => {
    const html = renderTask('failed');
    expect(html).toContain('aria-label="Retry guidance"');
    expect(html).toMatch(/<button(?![^>]*disabled=)[^>]*aria-label="Retry"/);
    expect(renderTask('auth_required')).toContain('Sign in again before retrying');
  });

  it.each([['queued', 'Start'], ['awaiting_approval', 'Approve']] as const)(
    'opens the brief for a task in %s', (status, action) => {
      const html = renderTask(status);
      expect(html).toContain('Task input');
      expect(html).toContain('Check rounding');
      expect(html).toContain(action);
      expect(html).not.toContain('composer-hint');
    },
  );
});
