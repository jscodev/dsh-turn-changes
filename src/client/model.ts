/**
 * The card's field model: which config keys it shows and how a field edit turns
 * into a settings write.
 *
 * Everything here is a pure function of a Host snapshot, so the shape of the
 * card is testable without a renderer and without the browser half of the Host.
 */

import type { ConfigFormSnapshot, SettingsOp } from './types.ts'

/** Category switches, in the order the card lists them. */
export const SWITCH_KEYS = [
  'showAdded',
  'showModified',
  'showDeleted',
  'showOutside',
  'showBinary',
  'showOversized',
] as const

/** Path-rule lists, in the order the card lists them. */
export const LIST_KEYS = ['excludePaths', 'includePaths'] as const

/** Numeric limits, in the order the card lists them. */
export const SIZE_KEYS = ['maxFiles', 'maxFileBytes', 'budgetBytes'] as const

/** One category switch of the card. */
export type SwitchKey = typeof SWITCH_KEYS[number]

/** One numeric limit of the card. */
export type SizeKey = typeof SIZE_KEYS[number]

/** One path-rule list of the card. */
export type ListKey = typeof LIST_KEYS[number]

/** Unit a numeric limit is edited in. */
export type SizeUnit = 'files' | 'mib'

/** A switch as the card renders it. */
export interface SwitchField {
  readonly key: SwitchKey
  /** `card.<key>` in the card's locale namespace. */
  readonly labelKey: string
  readonly on: boolean
  /** The user layer names this field, so the card offers a restore control. */
  readonly overridden: boolean
}

/** A numeric limit as the card renders it. */
export interface SizeField {
  readonly key: SizeKey
  /** `card.<key>` in the card's locale namespace. */
  readonly labelKey: string
  /** Value in {@link unit}, or undefined while the Host has not answered. */
  readonly value: number | undefined
  readonly unit: SizeUnit
  readonly overridden: boolean
}

/** Bytes in one mebibyte; the card edits byte limits in MiB. */
export const MIB = 1024 * 1024

/** A path-rule list as the card renders it: one entry per line. */
export interface ListField {
  readonly key: ListKey
  /** `card.<key>` in the card's locale namespace. */
  readonly labelKey: string
  /** Entries joined by newlines, or the empty string when none are set. */
  readonly lines: string
  readonly overridden: boolean
}

/** @param layer - a settings layer (the raw user dictionary, if any). */
function names(layer: unknown, key: string): boolean {
  if (layer === null || typeof layer !== 'object') return false
  return Object.prototype.hasOwnProperty.call(layer, key)
}

/**
 * Project the category switches of a snapshot.
 *
 * An unanswered snapshot leaves every switch on, which is the shipped default
 * and keeps the card from claiming a category is hidden before the Host speaks.
 * @param snapshot - the Host's current view of this namespace.
 * @returns one field per switch, in card order.
 */
export function switchesOf(snapshot: ConfigFormSnapshot): readonly SwitchField[] {
  const value = snapshot.value ?? {}
  return SWITCH_KEYS.map(key => ({
    key,
    labelKey: `card.${key}`,
    on: value[key] !== false,
    overridden: names(snapshot.user, key),
  }))
}

/**
 * Project the numeric limits of a snapshot.
 *
 * Byte limits are reported in MiB for editing; an unanswered value stays
 * undefined so the card shows a placeholder instead of inventing a default it
 * does not own.
 * @param snapshot - the Host's current view of this namespace.
 * @returns one field per limit, in card order.
 */
export function sizesOf(snapshot: ConfigFormSnapshot): readonly SizeField[] {
  const value = snapshot.value ?? {}
  return SIZE_KEYS.map(key => ({
    key,
    labelKey: `card.${key}`,
    value: bytesToUnit(key, value[key]),
    unit: key === 'maxFiles' ? 'files' : 'mib',
    overridden: names(snapshot.user, key),
  }))
}

/** @param key - the limit. @param raw - the accepted value, of unknown shape. */
function bytesToUnit(key: SizeKey, raw: unknown): number | undefined {  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  return key === 'maxFiles' ? raw : raw / MIB
}

/**
 * Project the path-rule lists of a snapshot.
 *
 * An unanswered snapshot shows the lists empty rather than inventing entries.
 * @param snapshot - the Host's current view of this namespace.
 * @returns one field per list, in card order.
 */
export function listsOf(snapshot: ConfigFormSnapshot): readonly ListField[] {
  const value = snapshot.value ?? {}
  return LIST_KEYS.map(key => ({
    key,
    labelKey: `card.${key}`,
    lines: linesOf(value[key]),
    overridden: names(snapshot.user, key),
  }))
}

/** @param raw - the accepted value, of unknown shape. */
function linesOf(raw: unknown): string {
  if (!Array.isArray(raw)) return ''
  return raw.filter((entry): entry is string => typeof entry === 'string').join('\n')
}

/**
 * Read a textarea back into entries: whitespace trimmed, blank lines dropped.
 * @param text - what the field holds.
 * @returns the entries to store.
 */
export function linesToValue(text: string): string[] {
  const entries: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') entries.push(trimmed)
  }
  return entries
}

/**
 * @param field - the list that was edited.
 * @param text - the field's contents.
 */
export function listOp(field: ListKey, text: string): SettingsOp {
  const entries = linesToValue(text)
  // An emptied list is unset, not written as `[]`: unsetting re-inherits the
  // schema default, while `[]` would read as the user's own choice forever.
  if (entries.length === 0) return { op: 'unset', path: [field] }
  return { op: 'set', path: [field], value: entries }
}

/**
 * Read an edited number back into the unit the configuration stores.
 * @param key - the limit being edited.
 * @param text - what the field holds.
 * @returns the value to write, or undefined when the text is not a usable number.
 */
export function unitToValue(key: SizeKey, text: string): number | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  const value = key === 'maxFiles' ? Math.round(parsed) : Math.round(parsed * MIB)
  if (!Number.isFinite(value) || value <= 0) return undefined
  return value
}

/** @param field - the switch that was flipped. @param on - its new state. */
export function switchOp(field: SwitchKey, on: boolean): SettingsOp {
  return { op: 'set', path: [field], value: on }
}

/** @param field - the limit that was edited. @param value - the value to write. */
export function sizeOp(field: SizeKey, value: number): SettingsOp {
  return { op: 'set', path: [field], value }
}

/**
 * Clear one field so it re-inherits the schema default.
 * @param field - the field to unset.
 */
export function resetOp(field: SwitchKey | SizeKey | ListKey): SettingsOp {
  return { op: 'unset', path: [field] }
}
