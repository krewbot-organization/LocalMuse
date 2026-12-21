// The date of birth's Always for every site's forms (owner 2026-12-21). Its own module, importing nothing: kinds.ts and
// the approval code both read it, and a value imported between them would load kinds.ts before its own constants.

/** A sensitive detail's Always for forms on every site: "date of birth → any site". */
export const ANY_SITE = " → any site";
/** A sensitive detail going in a website's form, as the any-site Always covers it: "date of birth → form on example.com". */
export const FORM_ON = "form on ";
