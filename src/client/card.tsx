/**
 * The configuration card: the plugin's own view on the Plugins page.
 *
 * It owns no state the Host already owns — every value is read from the
 * namespace form and every edit is written straight back through
 * `ctx.configForms`, so the YAML (or any other editor) and this card can never
 * disagree.
 */

import { useEffect, useState } from 'react'
import type { ConfigForm, ConfigFormSnapshot, PluginConfigViewProps, SettingsOp, Translate } from './types.ts'
import type { ClientContext } from './types.ts'
import {
  listOp,
  listsOf,
  resetOp,
  sizeOp,
  sizesOf,
  switchOp,
  switchesOf,
  unitToValue,
  type ListField,
  type ListKey,
  type SizeField,
  type SizeKey,
  type SwitchField,
} from './model.ts'
import { formFor, NAMESPACE } from './bind.ts'

/** What the card shows before the Host has answered. */
const PENDING: ConfigFormSnapshot = {
  status: 'loading',
  value: undefined,
  base: undefined,
  user: undefined,
  revision: undefined,
  writable: false,
}

/** Props the card renders with. */
export interface SettingsCardProps extends PluginConfigViewProps {
  readonly ctx: ClientContext
  readonly t: Translate
}

const style = {
  card: { display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '13px', lineHeight: '1.5' },
  intro: { margin: '0', opacity: 0.75 },
  group: { display: 'flex', flexDirection: 'column', gap: '6px' },
  legend: { margin: '4px 0 0', fontWeight: 600 },
  row: { display: 'flex', alignItems: 'center', gap: '8px' },
  label: { flex: '1 1 auto', display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' },
  input: { width: '110px', padding: '4px 6px', fontSize: '13px' },
  unit: { opacity: 0.7, minWidth: '34px' },
  reset: { padding: '2px 8px', fontSize: '12px', cursor: 'pointer' },
  hint: { opacity: 0.7, fontSize: '12px' },
  area: { width: '100%', boxSizing: 'border-box', minHeight: '54px', padding: '4px 6px', fontSize: '13px', fontFamily: 'inherit', resize: 'vertical' },
  error: { margin: '0', color: '#d4380d' },
  notice: { margin: '0', opacity: 0.8 },
} as const

/**
 * One numeric limit: edits are committed on blur or Enter, so a value typed
 * digit by digit never reaches the Host half-written.
 */
function SizeRow({ field, t, disabled, onCommit, onReset }: {
  readonly field: SizeField
  readonly t: Translate
  readonly disabled: boolean
  readonly onCommit: (key: SizeKey, value: number) => void
  readonly onReset: (key: SizeKey) => void
}) {
  const accepted = field.value === undefined ? '' : String(field.value)
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const commit = (): void => {
    if (draft === undefined) return
    const value = unitToValue(field.key, draft)
    const current = accepted === '' ? undefined : unitToValue(field.key, accepted)
    setDraft(undefined)
    if (value !== undefined && value !== current) onCommit(field.key, value)
  }
  return (
    <div style={style.row}>
      <label htmlFor={`turn-changes-${field.key}`} style={{ ...style.label, cursor: 'default' }}>
        <span>{t(field.labelKey)}</span>
      </label>
      {field.overridden ? <span style={style.hint}>{t('card.overridden')}</span> : null}
      <input
        id={`turn-changes-${field.key}`}
        type="number"
        min="1"
        step="any"
        style={style.input}
        value={draft ?? accepted}
        placeholder={t('card.loading')}
        disabled={disabled}
        onChange={event => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={event => { if (event.key === 'Enter') commit() }}
      />
      <span style={style.unit}>{t(`card.unit.${field.unit}`)}</span>
      {field.overridden
        ? <button type="button" style={style.reset} disabled={disabled} onClick={() => onReset(field.key)}>{t('card.reset')}</button>
        : null}
    </div>
  )
}

/** One category switch with its restore control. */
function SwitchRow({ field, t, disabled, onFlip, onReset }: {
  readonly field: SwitchField
  readonly t: Translate
  readonly disabled: boolean
  readonly onFlip: (key: SwitchField['key'], on: boolean) => void
  readonly onReset: (key: SwitchField['key']) => void
}) {
  return (
    <div style={style.row}>
      <label style={style.label}>
        <input
          type="checkbox"
          checked={field.on}
          disabled={disabled}
          onChange={event => onFlip(field.key, event.target.checked)}
        />
        <span>{t(field.labelKey)}</span>
      </label>
      {field.overridden
        ? (
          <>
            <span style={style.hint}>{t('card.overridden')}</span>
            <button type="button" style={style.reset} disabled={disabled} onClick={() => onReset(field.key)}>{t('card.reset')}</button>
          </>
        )
        : null}
    </div>
  )
}

/**
 * One path-rule list: a textarea of one entry per line, committed on blur so
 * typing a pattern never writes a half-finished list to the Host.
 */
function ListRow({ field, t, disabled, onCommit, onReset }: {
  readonly field: ListField
  readonly t: Translate
  readonly disabled: boolean
  readonly onCommit: (key: ListKey, text: string) => void
  readonly onReset: (key: ListKey) => void
}) {
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const commit = (): void => {
    if (draft === undefined) return
    const text = draft
    setDraft(undefined)
    if (text !== field.lines) onCommit(field.key, text)
  }
  return (
    <div style={style.group}>
      <label htmlFor={`turn-changes-${field.key}`} style={{ ...style.label, cursor: 'default' }}>
        <span>{t(field.labelKey)}</span>
      </label>
      {field.overridden ? <span style={style.hint}>{t('card.overridden')}</span> : null}
      <textarea
        id={`turn-changes-${field.key}`}
        style={style.area}
        value={draft ?? field.lines}
        placeholder={t('card.pathsPlaceholder')}
        disabled={disabled}
        spellCheck={false}
        onChange={event => setDraft(event.target.value)}
        onBlur={commit}
      />
      {field.overridden
        ? <button type="button" style={style.reset} disabled={disabled} onClick={() => onReset(field.key)}>{t('card.reset')}</button>
        : null}
    </div>
  )
}

/**
 * The card itself.
 * @param props - the shell's owner props plus this plugin's context and translation.
 */
export function SettingsCard({ ctx, t, view }: SettingsCardProps) {
  const [form, setForm] = useState<ConfigForm | undefined>(undefined)
  const [snapshot, setSnapshot] = useState<ConfigFormSnapshot>(PENDING)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const bound = formFor(ctx.configForms)
    if (bound === undefined) {
      setSnapshot({ ...PENDING, status: 'unavailable' })
      return undefined
    }
    setForm(bound)
    setSnapshot(bound.getSnapshot())
    return bound.subscribe(() => { setSnapshot(bound.getSnapshot()) })
  }, [ctx])

  if (view === 'summary') return null

  const write = (op: SettingsOp): void => {
    if (form === undefined) return
    setBusy(true)
    setFailed(false)
    void form.mutate([op], snapshot.revision).then(
      accepted => { if (!accepted) setFailed(true) },
      () => { setFailed(true) },
    ).finally(() => { setBusy(false) })
  }

  const disabled = busy || !snapshot.writable || form === undefined
  const switches = switchesOf(snapshot)
  const sizes = sizesOf(snapshot)
  const lists = listsOf(snapshot)

  return (
    <div style={style.card} data-turn-changes-settings>
      <p style={style.intro}>{t('card.intro')}</p>
      {snapshot.status === 'loading' ? <p style={style.notice}>{t('card.loading')}</p> : null}
      {snapshot.status === 'unavailable' ? <p style={style.notice}>{t('card.unavailable')}</p> : null}
      {snapshot.status === 'ready' && !snapshot.writable ? <p style={style.notice}>{t('card.readOnly')}</p> : null}
      <div style={style.group}>
        <p style={style.legend}>{t('card.group.show')}</p>
        {switches.map(field => (
          <SwitchRow
            key={field.key}
            field={field}
            t={t}
            disabled={disabled}
            onFlip={(key, on) => { write(switchOp(key, on)) }}
            onReset={key => { write(resetOp(key)) }}
          />
        ))}
      </div>
      <div style={style.group}>
        <p style={style.legend}>{t('card.group.budget')}</p>
        {sizes.map(field => (
          <SizeRow
            key={field.key}
            field={field}
            t={t}
            disabled={disabled}
            onCommit={(key, value) => { write(sizeOp(key, value)) }}
            onReset={key => { write(resetOp(key)) }}
          />
        ))}
      </div>
      <div style={style.group}>
        <p style={style.legend}>{t('card.group.paths')}</p>
        <p style={style.hint}>{t('card.pathsHint')}</p>
        {lists.map(field => (
          <ListRow
            key={field.key}
            field={field}
            t={t}
            disabled={disabled}
            onCommit={(key, text) => { write(listOp(key, text)) }}
            onReset={key => { write(resetOp(key)) }}
          />
        ))}
      </div>
      {busy ? <p style={style.notice}>{t('card.saving')}</p> : null}
      {failed ? <p style={style.error} role="alert">{t('card.saveFailed')}</p> : null}
    </div>
  )
}
