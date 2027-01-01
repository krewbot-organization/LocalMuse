// Small checks on what somebody wrote, without a model.
import { sharesWord } from "../feed/topics.ts";

/** A few words of a title or promise that say nothing of what it's about. */
const FILLER = new Set(
  "about also and answer are asks back can come could does for from get has have her him his how if it its let know make me need needs not on our please she should tell that the them then they this time to up us was what when whether which who will with work works would yes you your der die das den dem ein eine einen mit für und ob ist sind wann was wie ihr ihm sie uns passt geht kann les des une pour avec est que qui quand los las una para con por che per del della sono".split(
    " ",
  ),
);
const THANKS = new Set(
  "thanks thank you very much so many a lot ok okay great good perfect super nice cool awesome wonderful lovely all alright fine got it noted sounds cheers danke vielen dank dir ihnen schön gut prima toll alles klar merci beaucoup bien parfait gracias muchas vale perfecto grazie mille bene perfetto obrigado obrigada bedankt dankjewel dzięki dziękuję tack 👍 🙏 😊".split(
    " ",
  ),
);
const wordsOf = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** "Send the quote" without its verb: what it's about. Two words stay as they are ("Fotos schicken"). */
export const subjectOf = (what: string) => {
  const words = what.trim().split(/\s+/);
  return (words.length > 2 ? words.slice(1) : words).filter((w) => !FILLER.has(wordsOf(w).join(""))).join(" ");
};
/** Whether `text` names what `what` is about. */
export const mentions = (text: string, what: string) => {
  const subject = subjectOf(what);
  return /\p{L}{3}|\p{N}/u.test(subject) && sharesWord(subject, text);
};
/** Both are about the same: each word of one is in the other ("Send the quote", "Get the quote ready" aren't). */
export const sameSubject = (a: string, b: string) => {
  const all = (x: string, y: string) => wordsOf(subjectOf(x)).every((w) => sharesWord(w, subjectOf(y)));
  return mentions(a, b) && all(a, b) && all(b, a);
};
/** "Great, thanks!": neither a question nor anything to answer, and no go for anything. */
export const onlyThanks = (text: string) => wordsOf(text).every((w) => THANKS.has(w));
const GREETING = new Set(
  "hi hello hey dear best regards kind warm greetings yours sincerely hallo liebe lieber beste viele grüße grüsse gruß herzliche freundliche freundlichen mit lg vg mfg bonjour salut bonne journée cordialement bien à vous toi hola saludos un saludo abrazo ciao saluti cordiali un caro olá abraço beijos hoi groetjes groeten met vriendelijke cześć pozdrawiam hej hälsningar mvh".split(
    " ",
  ),
);
/** "Hi Max,": a greeting, then only names. */
const isGreeting = (line: string) => {
  const [first, ...names] = line.match(/[\p{L}\p{N}'’-]+/gu) ?? [];
  return !!first && GREETING.has(first.toLowerCase()) && names.length <= 3 && /,\s*$/.test(line) && names.every((w) => /^\p{Lu}/u.test(w));
};
/** How many sentences say something: not only thanks, a greeting or names. Counts rather too many than too few. */
export const sentencesIn = (text: string, names: string) => {
  const known = new Set(wordsOf(names));
  return text
    .replace(/https?:\/\/\S+/g, "link")
    .replace(/([^\n]{50})\r?\n(?=\p{Ll})/gu, "$1 ") // a line the mail app wrapped
    .replace(/(\d)\.(?=\d| \p{Ll})/gu, "$1") // "am 12. um 10", "3.50"
    .split(/[.!?？؟。！;…\n]+/)
    .filter(
      (s) =>
        !isGreeting(s) &&
        !/^\s*(?:sent from my|von meinem) (?:\S+ )?(?:iphone|ipad|android|samsung|galaxy|pixel|phone|mobile|handy|smartphone|huawei|xiaomi)\b[^,:]{0,20}$/i.test(
          s,
        ),
    )
    .filter((s) => wordsOf(s).some((w) => !THANKS.has(w) && !GREETING.has(w) && !known.has(w))).length;
};
/** Every number in `what` stands in `text` too. */
export const numbersIn = (what: string, text: string) => {
  const has = new Set<string>(text.match(/\d+/g) ?? []);
  return (what.match(/\d+/g) ?? []).every((n) => has.has(n));
};
