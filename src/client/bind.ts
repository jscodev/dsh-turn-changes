/**
 * Which settings entry the card binds.
 *
 * A form is addressed by the profile entry id, not by the settings namespace, so
 * this is the one place that names the id: it is the row the plugin's own
 * `cordis.patch.yml` inserts. Binding stays a pure function of the shell's
 * service so a wrong id is caught by a test rather than by a blank card.
 */

import type { ConfigForm, ConfigForms } from './types.ts'

/** Profile entry id of this plugin, as its patch declares it. */
export const NAMESPACE = 'turn-changes'

/**
 * Bind the namespace form.
 * @param forms - the shell's shared configuration forms service.
 * @param id - the profile entry id to bind.
 * @returns the form, or undefined when the shell serves no such entry.
 */
export function formFor(forms: ConfigForms, id: string = NAMESPACE): ConfigForm | undefined {
  try {
    return forms.get(id)
  } catch {
    return undefined
  }
}
