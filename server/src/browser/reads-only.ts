/// <reference lib="dom" />
import { dismissesPopup, type ElementInfo } from "./actions.ts";
import { signedIn } from "./site-logins.ts";
import type { Tab } from "./tab.ts";

// What a run nobody follows may do on a site the browser is signed in to: read. The rule goes by what a control is,
// not by its label, so it holds in every language; what it doesn't know, it refuses.

/** A cookie as the browser keeps it, without its value. Times as Chrome's (microseconds since 1601). */
export interface SiteCookie {
  name: string;
  domain: string;
  expires: number;
  persistent: boolean;
  httpOnly: boolean;
}

const SESSION = /sess|auth|log(?:ged)?[-_]?in|token|sid$|user|remember|^_t$|aspnet|identity|account|member/i;

/** The cookies a page on `host` gets, and those of the site's other hosts (as the site-login check matches them). */
function cookiesOf(host: string, all: readonly SiteCookie[]): SiteCookie[] {
  const site = host.replace(/^www\./, "");
  return all.filter((c) => {
    const d = c.domain.replace(/^\./, "");
    return host === d || host.endsWith(`.${d}`) || d.endsWith(`.${site}`);
  });
}

/**
 * Whether the browser counts as signed in at `host`: a login cookie as the borrowed logins know them, or a session cookie
 * among `before`, those it had when the run began: one set since is a visitor's. Once the run opened a link that may sign
 * in (from a mail, or from another site it's signed in to), pass all of them.
 */
export function signedInAt(host: string, now: readonly SiteCookie[], before: readonly SiteCookie[]): boolean {
  if (cookiesOf(host, before).some((c) => c.httpOnly && SESSION.test(c.name))) return true;
  const cookies = cookiesOf(host, now);
  const labels = host.split(".");
  return labels.some((_, i) => signedIn(labels.slice(i).join("."), cookies));
}

/** The page or frame a step is in. */
export interface Place {
  host: string;
  /** The page keeps a login in its own storage. */
  stored: boolean;
}

export interface Control extends Place {
  /** Another page inside this one: what has the focus in there isn't known. */
  frame: boolean;
  /** A link to another page: its address. */
  link?: string;
  /** It only opens or closes something on the page (a menu, a tab, a section). */
  opens: boolean;
  /** A search box, alone or in a form that only searches. */
  search: boolean;
  /** It sends a form that only searches, as Enter in its box does. */
  searches: boolean;
  /** What the search form's button says, which Enter presses too: "Delete" beside a search box doesn't search. */
  sendsAs?: string;
  /** It's a list or tick box of a form that may only filter, or the button that sends it. That button's label decides. */
  filter?: string;
  /** It's in a list of pages. */
  paging: boolean;
  /** It sends a form. */
  submits: boolean;
  /** A click lands on the control itself, with nothing else to press in it. */
  whole: boolean;
}

/** Runs in the page. */
function describeControl(el: Element): Control {
  const controls =
    "button, input, textarea, select, option, a, summary, label, [role=button], [role=link], [role=menuitem], [role=tab], [role=switch], [role=checkbox], [role=radio], [contenteditable=true], [contenteditable='']";
  const c = el.closest(controls) ?? el;
  const tag = c.tagName.toLowerCase();
  const role = (c.getAttribute("role") || "").toLowerCase();
  const kind = (e: Element) => (e.getAttribute("type") || "").toLowerCase();
  const notText = ["checkbox", "radio", "button", "submit", "file", "reset", "image", "hidden", "range", "color"];
  const isText = (e: Element) => e.tagName === "INPUT" && !notText.includes(kind(e));
  const isTick = (e: Element) => e.tagName === "INPUT" && ["checkbox", "radio"].includes(kind(e));
  const isSubmit = (e: Element) =>
    (e.tagName === "BUTTON" && ["", "submit"].includes(kind(e))) || (e.tagName === "INPUT" && ["submit", "image"].includes(kind(e)));
  const isSearch = (e: Element) =>
    isText(e) &&
    (kind(e) === "search" ||
      (e.getAttribute("role") || "").toLowerCase() === "searchbox" ||
      !!e.closest("[role=search], search") ||
      /^(?:q|query|search|keywords?)$/i.test(e.getAttribute("name") || "") ||
      /^search\b/i.test(e.getAttribute("aria-label") || e.getAttribute("placeholder") || ""));
  const form = ((c as HTMLButtonElement).form ?? c.closest("form")) as HTMLFormElement | null;
  // As a selector, not form.elements: that leaves out image buttons.
  const parts = form
    ? [...new Set([...(Array.from(form.elements) as Element[]), ...Array.from(form.querySelectorAll("input, button, select, textarea"))])]
    : [];
  const texts = parts.filter(isText);
  const buttons = parts.filter(isSubmit);
  const plain = !!form && !parts.some((e) => e.tagName === "TEXTAREA" || kind(e) === "file") && !form.querySelector("[contenteditable]");
  // Ticks beside a search box are mostly rows to act on. A list there stays as the page set it.
  // Nor one that names an action of its own.
  const acts = (e: Element) =>
    kind(e) === "hidden" &&
    /^_?(?:action|cmd|command|op|operation|do|task|method)$/i.test(e.getAttribute("name") || "") &&
    !/^(?:|get|search|find|query)$/i.test((e as HTMLInputElement).value);
  const searchForm = plain && texts.length > 0 && texts.every(isSearch) && !parts.some((e) => isTick(e) || acts(e));
  const filterForm =
    plain &&
    !texts.length &&
    (form.getAttribute("method") || "").toLowerCase() === "get" &&
    buttons.length === 1 &&
    !buttons[0]!.getAttribute("name") &&
    !buttons[0]!.hasAttribute("formaction");
  const sends = !!form && isSubmit(c);
  const choice = tag === "select" || isTick(c);
  const popup = c.getAttribute("aria-haspopup");
  let link: string | undefined;
  if (tag === "a" && c.hasAttribute("href")) {
    const a = c as HTMLAnchorElement;
    if (/^https?:$/.test(a.protocol) && a.href.replace(/#.*$/, "") !== location.href.replace(/#.*$/, "")) link = a.href;
  }
  let stored = false;
  try {
    stored = [localStorage, sessionStorage].some((s) =>
      Object.keys(s).some((k) => /token|jwt|auth|session[-_.]?(?:id|key)|^session$/i.test(k) && !!s.getItem(k)),
    );
  } catch {
    // The page may not use storage: it keeps no login there.
  }
  const label = (e: Element) =>
    (e.getAttribute("aria-label") || (e as HTMLElement).innerText || (e as HTMLInputElement).value || "").trim();
  return {
    host: location.hostname,
    stored,
    frame: ["iframe", "frame", "object", "embed"].includes(tag),
    link,
    opens:
      !sends &&
      !choice &&
      !["switch", "checkbox", "radio"].includes(role) &&
      (tag === "summary" || role === "tab" || c.hasAttribute("aria-expanded") || (!!popup && popup !== "false")),
    search: isSearch(c) && (!form || searchForm),
    searches: sends && searchForm && c === buttons[0] && !c.hasAttribute("formaction"),
    ...(searchForm && buttons[0] ? { sendsAs: label(buttons[0]) } : {}),
    ...(filterForm && (choice || sends) ? { filter: label(buttons[0]!) } : {}),
    paging: !!c.closest("[aria-label*=pagina i], [class*=pagina i]"),
    submits: sends,
    whole: el === c && !c.querySelector(`${controls}, [onclick]`),
  };
}

/** A page's number or arrow: only in a list of pages (elsewhere a number may count votes). */
const PAGE = /^(?:\p{Nd}{1,4}|[‹›«»<>])$/u;
/** Labels of buttons that only show more, or narrow a list. Whole labels: a word not here is refused. */
const SHOWS = new RegExp(
  `^(?:${[
    "(?:show|load|see|view|read) more|(?:show|see|view) all|show less|(?:next|previous) page|search|filters?|apply filters|clear filters|sort|sort by",
    "mehr anzeigen|mehr laden|alle anzeigen|nächste seite|vorherige seite|suchen|filtern?|filter anwenden|sortieren",
    "voir plus|afficher plus|tout afficher|page suivante|page précédente|rechercher|filtrer|filtres|trier",
    "mostra altro|mostra tutto|pagina successiva|pagina precedente|cerca|filtri|filtra|ordina per",
    "ver más|mostrar más|ver todo|página siguiente|página anterior|buscar|filtros|filtrar|ordenar por",
    "ver mais|mostrar mais|carregar mais|ver tudo|próxima página",
    "הצג עוד|טען עוד|חיפוש|סינון|העמוד הבא|העמוד הקודם",
  ].join("|")})$`,
  "iu",
);
/** And of a search box's button. */
const FINDS = /^(?:|go|ok|find|look up|🔍|🔎)$/iu;
/** Words a bar or dialog may also use for the thing it's about ("Close" on a ticket). Escape closes a pop-up. */
const BARE = /^(?:x|close|dismiss|skip|later)$/i;

export type Act = "click" | "type" | "select" | { key: string };

/**
 * What the step may do on a signed-in site: true, the address to open instead of pressing the link, or false.
 * `unknown`: on a site someone may have sent the run to, where a digit chosen tells them something too.
 */
export function onlyReads(c: Control | undefined, info: ElementInfo | undefined, act: Act, unknown = false): boolean | { open: string } {
  const key = typeof act === "object" ? act.key : undefined;
  if (key === "Escape" || key === "Tab" || key === "Shift+Tab" || key === "PageDown" || key === "PageUp") return true;
  if (c?.frame) return false;
  if (unknown && (act === "type" || act === "select" || key?.startsWith("Arrow"))) return false;
  if (unknown && c && !c.link && (c.paging || /^[\s\p{N}\p{P}\p{S}]*$|^\s*\S\s*$/u.test(info?.name ?? ""))) return false;
  if (c?.sendsAs !== undefined && !SHOWS.test(c.sendsAs) && !FINDS.test(c.sendsAs)) c = { ...c, search: false, searches: false };
  if (key && /^(?:Arrow(?:Up|Down|Left|Right)|Home|End)$/.test(key)) {
    // On a list, a tick or a slider they change it.
    return !c || c.opens || c.searches || !!c.link || c.search;
  }
  // Any other key: a site's own shortcuts archive, delete and send.
  if (!c || !info || (key && key !== "Enter" && key !== "Space" && key !== " ")) return false;
  if (act === "type") return c.search;
  const filters = c.filter !== undefined && SHOWS.test(c.filter);
  if (act === "select") return filters;
  if (c.link) return { open: c.link };
  if (c.search || filters) return true;
  if (!c.whole) return false;
  if (c.opens || c.searches) return true;
  const name = info.name.trim();
  return !c.submits && (SHOWS.test(name) || (c.paging && PAGE.test(name)) || (!BARE.test(name) && dismissesPopup(info)));
}

/** The page itself, whatever has the focus. */
export const placeOf = (p: Tab) =>
  p.evaluate<undefined, Place>(`async () => {
    const { host, stored } = (${describeControl.toString()})(document.documentElement);
    // Or in the page's own database, where Firebase's sign-in is.
    const databases = stored ? [] : await indexedDB.databases().catch(() => []);
    return { host, stored: stored || databases.some((d) => /firebaseLocalStorage|auth|token|msal|session/i.test(d.name)) };
  }`);

export const controlAt = (p: Tab, ref: string) => p.callOn<undefined, Control>(ref, describeControl.toString());

export const focusedControl = (p: Tab) =>
  p.evaluate<undefined, Control | undefined>(
    `() => {
      const describe = ${describeControl.toString()};
      let el = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      return el && el !== document.body && el !== document.documentElement ? describe(el) : undefined;
    }`,
  );
