/**
 * Structural faces the browser half needs from the Host's client packages.
 *
 * The card talks to three services the shell provides (`slots`, `configForms`,
 * `locale`) and to nothing else: the client packages that own them are supplied
 * by the running Host, so a value import of their types would make this package
 * depend on a version it does not ship. These declarations restate the small
 * surface used here; each is a subset of the contract the Host publishes.
 */

/** Sync state of one settings namespace, as the Host's form reports it. */
export interface ConfigFormSnapshot {
  /** `loading` until the first accepted section, `unavailable` when the namespace is not exposed here. */
  status: 'loading' | 'ready' | 'unavailable'
  /** Schema-resolved values; undefined before the first acceptance. */
  value: Record<string, unknown> | undefined
  /** Composition layer the Host resolved {@link value} over. */
  base: unknown
  /** Raw user layer as stored; a field's presence marks it overridden. */
  user: unknown
  /** Revision fencing the next write; undefined before the first Host view. */
  revision: number | undefined
  /** Whether the Host document accepts writes. */
  writable: boolean
}

/** One path-addressed edit carried by a settings write. */
export type SettingsOp =
  | { op: 'set', path: string[], value: unknown }
  | { op: 'unset', path: string[] }

/** Accepted values and serialized writes of one Host entry. */
export interface ConfigForm {
  /** @returns the current snapshot (stable reference until the next change). */
  getSnapshot: () => ConfigFormSnapshot
  /** Observe snapshot replacements. */
  subscribe: (listener: () => void) => () => void
  /** Queue one atomic namespace mutation. */
  mutate: (ops: readonly SettingsOp[], expectedRevision?: number) => Promise<boolean>
  /** Queue one field write. */
  set: (field: string, value: unknown) => Promise<boolean>
  /** Queue one field clear, so the field re-inherits the composition layer. */
  unset: (field: string) => Promise<boolean>
}

/** The shared configuration forms service (`ctx.configForms`). */
export interface ConfigForms {
  /** @param entryId - profile entry id (the settings namespace). */
  get: (entryId: string) => ConfigForm
}

/** The subset of the slot registry this page needs. */
export interface SlotsService {
  /** Run the registration once the named slot exists. */
  inject: (name: string, callback: () => unknown) => void
  /** Register one entry; a keyed slot reads its key from `options.key`. */
  register: (options: Record<string, unknown>, component: unknown) => unknown
}

/** Translate one key of a dictionary namespace. */
export type Translate = (key: string, params?: Record<string, unknown>) => string

/** The subset of the locale service this page needs. */
export interface LocaleService {
  register: (namespace: string, dictionaries: Record<string, Record<string, string>>) => void
  bind: (namespace: string) => Translate
}

/** The browser plugin context this client half runs in. */
export interface ClientContext {
  slots: SlotsService
  configForms: ConfigForms
  locale: LocaleService
  effect: (callback: () => void | (() => void), label?: string) => void
}

/** Owner props every configuration contribution is rendered with. */
export interface PluginConfigViewProps {
  /** `summary` renders a one-liner; `page` renders the form. */
  readonly view: 'summary' | 'page'
}
