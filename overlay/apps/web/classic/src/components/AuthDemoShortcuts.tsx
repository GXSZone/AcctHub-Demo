import { Sparkles } from 'lucide-react';
import { useI18n } from '../i18n';
import { labels } from './labels';

const roles = ['member', 'agent', 'agentB', 'admin'] as const;
export function AuthDemoShortcuts({ onQuickFill }: { onQuickFill: (role: (typeof roles)[number]) => void }) {
  const m = labels[useI18n().locale];
  return (
    <div
      className="mt-4 p-3 rounded-xl border text-xs"
      style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
    >
      <div className="flex items-center gap-1.5 font-medium mb-2" style={{ color: 'var(--ink-secondary)' }}>
        <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
        {m.authDemoShortcuts}
      </div>
      <div className="flex flex-wrap gap-2">
        {roles.map((role, index) => (
          <button
            key={role}
            type="button"
            id={`demo-${role}`}
            onClick={() => onQuickFill(role)}
            className="px-2.5 py-1 rounded-lg border font-medium cursor-pointer"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-surface)' }}
          >
            {[m.authMemberBtn, m.authAgentBtn + ' A', m.authAgentBtn + ' B', m.authAdminBtn][index]}
          </button>
        ))}
      </div>
    </div>
  );
}
