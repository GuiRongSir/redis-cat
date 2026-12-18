import { Plus, ShieldBan, Trash2 } from 'lucide-react';
import { Input } from 'antd';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { newRuleId, normalizePattern, type RedactRule } from '../lib/redact';
import { Button, IconButton, Switch } from './ui';

/** Room for a generous set of shapes, bounded so one profile cannot grow forever. */
const RULE_LIMIT = 60;

interface RedactionRulesProps {
  rules: RedactRule[];
  onChange: (rules: RedactRule[]) => void;
}

/**
 * The key shapes whose values this connection keeps hidden. Each rule is a Redis
 * glob; a disabled row stays in the list but stops hiding until it is switched
 * back on. The rules are a form field — the profile carries them, and they are
 * saved with the rest of the dialog — so a server's secrets are named by its own
 * settings rather than by one list shared across every connection.
 */
export function RedactionRules({ rules, onChange }: RedactionRulesProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');

  const trimmed = normalizePattern(draft);
  const listed = trimmed !== null && rules.some((rule) => rule.pattern === trimmed);
  const canAdd = trimmed !== null && !listed && rules.length < RULE_LIMIT;

  function submit() {
    if (!canAdd) {
      return;
    }
    onChange([...rules, { id: newRuleId(), pattern: trimmed, enabled: true }]);
    setDraft('');
  }

  function toggle(id: string) {
    onChange(rules.map((rule) => (rule.id === id ? { ...rule, enabled: !rule.enabled } : rule)));
  }

  function remove(id: string) {
    onChange(rules.filter((rule) => rule.id !== id));
  }

  return (
    <div className="redact">
      {rules.length === 0 ? (
        <p className="redact__empty">{t('form.redactEmpty')}</p>
      ) : (
        <ul className="redact__list">
          {rules.map((rule) => (
            <li key={rule.id} className={`redact__row${rule.enabled ? '' : ' redact__row--off'}`}>
              <Switch
                checked={rule.enabled}
                label={t('form.redactToggle')}
                onChange={() => toggle(rule.id)}
              />
              <span className="redact__pattern mono" title={rule.pattern}>
                {rule.pattern}
              </span>
              <IconButton
                className="redact__delete"
                label={t('form.redactDelete')}
                onClick={() => remove(rule.id)}
              >
                <Trash2 size={13} aria-hidden="true" />
              </IconButton>
            </li>
          ))}
        </ul>
      )}

      <div className="redact__add">
        <Input
          className="input redact__input mono"
          type="text"
          value={draft}
          spellCheck={false}
          autoComplete="off"
          placeholder={t('form.redactPlaceholder')}
          aria-label={t('form.redactPlaceholder')}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
          }}
        />
        <Button
          variant="secondary"
          icon={<Plus size={13} aria-hidden="true" />}
          disabled={!canAdd}
          onClick={submit}
        >
          {t('form.redactAdd')}
        </Button>
      </div>

      {listed ? <p className="redact__dupe">{t('form.redactDupe')}</p> : null}

      <p className="redact__hint">
        <ShieldBan size={12} aria-hidden="true" />
        {t('form.redactHint')}
      </p>
    </div>
  );
}
