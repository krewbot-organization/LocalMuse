// A mail whose subject says that a password, or a way to recover or secure an account, was changed: the server lists
// these itself when a check-in passed one by (notices.ts). Only what has happened ("was changed"), never an offer or advice
// ("how to change your password"), so a newsletter isn't one.

/** What was changed, and the words for "changed" that go with it, per language; in either order, in one subject. */
const WORDS: Array<{ password: string; recovery: string; changed: string; off: string }> = [
  {
    password: "pass(?:word|code)",
    recovery:
      "recovery (?:e-?mail|phone|address|number|information|info|method)|two-(?:step|factor)|2-step|2fa|sign-in method|authenticator|security (?:info|settings|question)s?",
    changed: "(?:was|were|has been|have been|been|successfully|you) (?:\\w+ )?(?:changed|updated|reset|replaced)|changed$|^changed",
    off: "(?:was|were|has been|have been|been|successfully) (?:\\w+ )?(?:added|removed|deleted|disabled|turned off|switched off)|(?:added|removed|deleted|disabled|turned off|switched off)$",
  },
  {
    password: "passwort|kennwort",
    recovery: "wiederherstellungs\\p{L}*|zwei-faktor\\S*|zwei-schritt\\S*|bestätigung in zwei schritten|sicherheitseinstellungen",
    changed: "geändert|zurückgesetzt|aktualisiert",
    off: "entfernt|gelöscht|hinzugefügt|deaktiviert|ausgeschaltet|abgeschaltet",
  },
  {
    password: "mot de passe",
    recovery: "récupération|deux étapes|deux facteurs|double authentification",
    changed: "(?:été|bien) (?:modifi|chang|réinitialis)ée?s?|(?:modifi|chang|réinitialis)ée?s?$",
    off: "(?:supprim|ajout|désactiv)ée?s?",
  },
  {
    password: "contraseña|clave",
    recovery: "recuperación|dos pasos|dos factores",
    changed: "(?:cambi|modific|actualiz)(?:ad[oa]s?|ó)|restablecid[oa]|has cambiado",
    off: "(?:elimin|desactiv)ad[oa]s?|añadid[oa]s?",
  },
  {
    password: "password",
    recovery: "di recupero|due passaggi|due fattori",
    changed: "(?:modificat|cambiat|reimpostat|aggiornat)[oaie]",
    off: "(?:rimoss|eliminat|disattivat|aggiunt)[oaie]",
  },
  {
    password: "senha|palavra-passe",
    recovery: "de recuperação|duas etapas|dois fatores|dois passos",
    changed: "(?:alterad|mudad|redefinid|atualizad|modificad)[oa]s?",
    off: "(?:removid|desativad|adicionad)[oa]s?",
  },
  {
    password: "wachtwoord",
    recovery: "herstel(?:mail|e-mail|nummer|gegevens|adres)\\p{L}*|twee(?:staps|factor)\\S*|twee stappen",
    changed: "gewijzigd|veranderd|aangepast|hersteld",
    off: "verwijderd|toegevoegd|uitgeschakeld",
  },
  {
    password: "hasło",
    recovery: "odzyskiwani\\p{L}*|pomocnicz\\p{L}*|dwuetapow\\p{L}*|dwuskładnikow\\p{L}*",
    changed: "(?:zmienion|zresetowan|zaktualizowan)\\p{L}+",
    off: "(?:usunięt|dodan|wyłączon)\\p{L}+",
  },
  {
    password: "lösenord\\p{L}*|adgangskode\\p{L}*|passord\\p{L}*",
    recovery: "återställnings\\p{L}*|tvåstegs\\p{L}*|gendannelses\\p{L}*|totrins\\p{L}*|gjenopprettings\\p{L}*|totrinns\\p{L}*",
    changed: "ändrat|ändrats|ändrades|ændret|endret",
    off: "borttagen|borttaget|inaktiverad|fjernet|deaktiveret|deaktivert",
  },
  {
    password: "şifre\\p{L}*|parola\\p{L}*",
    recovery: "kurtarma|iki adımlı|iki faktörlü",
    changed: "değiştirildi|güncellendi|sıfırlandı",
    off: "kaldırıldı|kapatıldı|eklendi",
  },
  {
    password: "парол\\p{L}*",
    recovery: "восстановлени\\p{L}*|двухэтапн\\p{L}*|двухфакторн\\p{L}*",
    changed: "измен[её]н\\p{L}*|обновл[её]н\\p{L}*|сброшен\\p{L}*",
    off: "удал[её]н\\p{L}*|отключен\\p{L}*|добавлен\\p{L}*",
  },
];
/** Written without spaces between words. */
const JOINED: Array<{ password: RegExp; recovery: RegExp; changed: RegExp }> = [
  {
    password: /パスワード/u,
    recovery: /再設定用|[2２二]段階認証/u,
    changed: /(?:変更|更新|削除|追加|無効に|リセット|再設定)(?:され|し)ました/u,
  },
  {
    password: /密[码碼]/u,
    recovery: /恢复|救援|辅助|[两兩二]步[验驗][证證]/u,
    changed: /已(?:被|成功)?(?:更改|修改|变更|變更|重置|重設|关闭|關閉|停用|删除|添加)/u,
  },
  { password: /비밀번호/u, recovery: /복구|2단계/u, changed: /(?:변경|재설정|삭제|추가|해제)(?:되었|됐|했)/u },
];

const word = (w: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${w})(?![\\p{L}\\p{N}])`, "iu");
const LANGUAGES = WORDS.map((w) => ({
  password: word(w.password),
  recovery: word(w.recovery),
  changed: word(w.changed),
  off: word(w.off),
}));
/** An answer or a forwarded mail, a question, or about passwords in general. */
const NOT_ONE = /^\s*(?:re|fwd?|aw|wg|sv|tr|rv|odp)\s*:|[?？]\s*$|\b(?:newsletter|how|tips|polic(?:y|ies)|rules)\b/iu;

/** What a mail's subject says was changed, or undefined. */
export function changedBySubject(subject: string): "password" | "recovery" | undefined {
  const s = subject.slice(0, 300).replace(/\s+/g, " ").trim();
  if (NOT_ONE.test(s)) return undefined;
  for (const l of LANGUAGES) {
    if (l.recovery.test(s) && (l.changed.test(s) || l.off.test(s))) return "recovery";
    if (l.password.test(s) && l.changed.test(s)) return "password";
  }
  for (const l of JOINED) if (l.changed.test(s)) return l.recovery.test(s) ? "recovery" : l.password.test(s) ? "password" : undefined;
  return undefined;
}
