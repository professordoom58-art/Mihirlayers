/**
 * Extension namespace, i.e. the CEP bundle id.
 *
 * Kept in its own module (instead of reading `cep.config.ts`) so the
 * ExtendScript layer can import it without dragging panel/Vite types into the
 * ES3 host program. Keep in sync with `id` in `cep.config.ts`.
 */
export const ns = "com.mihirlayers.cep";
