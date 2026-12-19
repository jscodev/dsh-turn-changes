/**
 * Browser half of the plugin: it puts the configuration card on the Plugins
 * page and registers its copy.
 *
 * The card seats at `plugins.bundle.config`, keyed by this package's name: the
 * Plugins page renders that seat on the bundle's own page for whoever registered
 * the key, and passes no form, so the card binds the namespace form itself.
 */

import { createElement } from 'react'
import { dictionaries, NS } from './locale.ts'
import { SettingsCard } from './card.tsx'
import type { ClientContext, PluginConfigViewProps, Translate } from './types.ts'

/** Package name: the key the Plugins page looks the card up by. */
export const BUNDLE = 'dsh-turn-changes'

/** Seats the page declares for a bundle's own configuration. */
export const SEAT = 'plugins.bundle.config'

/** Services this client half needs from the shell. */
export const inject = ['slots', 'configForms', 'locale']

/** Re-exported so the field model can be inspected without a renderer. */
export {
  switchesOf,
  sizesOf,
  listsOf,
  switchOp,
  sizeOp,
  listOp,
  resetOp,
  unitToValue,
  linesToValue,
  SWITCH_KEYS,
  SIZE_KEYS,
  LIST_KEYS,
  MIB,
} from './model.ts'
export { formFor, NAMESPACE } from './bind.ts'

/**
 * Contribute the card.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, dictionaries), 'turn-changes: dictionaries')
  const t: Translate = ctx.locale.bind(NS)
  ctx.effect(
    () => ctx.slots.inject(SEAT, () => ctx.slots.register({
      name: SEAT,
      key: BUNDLE,
      label: () => t('card.label'),
    }, (props: PluginConfigViewProps) => createElement(SettingsCard, { ...props, ctx, t }))),
    'turn-changes: settings card',
  )
}
