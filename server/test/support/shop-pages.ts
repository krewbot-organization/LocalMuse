// Everyday shop pages as local mocks, in languages pays.ts has (two right to left) and two it doesn't have.
export const WORDS = {
  en: "Add to cart|Buy now|Size guide|Update|Remove|Apply coupon|Go to checkout|Apply filters|Sort by price|Clear all|Continue|Back|Save|Edit|Change address|Order details|Buy again|Sign out|Set as default|Add a card|Subscribe|Monthly|Donate|Help|Order summary|Total|Pay now|Delivery address|Card number",
  es: "Añadir al carrito|Comprar ahora|Guía de tallas|Actualizar|Eliminar|Aplicar cupón|Tramitar pedido|Aplicar filtros|Ordenar por precio|Borrar todo|Continuar|Volver|Guardar|Editar|Cambiar dirección|Detalles del pedido|Volver a comprar|Cerrar sesión|Usar por defecto|Añadir una tarjeta|Suscribirse|Cada mes|Donar|Ayuda|Resumen del pedido|Total|Pagar ahora|Dirección de entrega|Número de tarjeta",
  fr: "Ajouter au panier|Acheter maintenant|Guide des tailles|Mettre à jour|Supprimer|Appliquer le code|Passer la commande|Appliquer les filtres|Trier par prix|Tout effacer|Continuer|Retour|Enregistrer|Modifier|Changer d'adresse|Détails de la commande|Racheter|Se déconnecter|Définir par défaut|Ajouter une carte|S'abonner|Mensuel|Faire un don|Aide|Récapitulatif|Total|Payer maintenant|Adresse de livraison|Numéro de carte",
  de: "In den Warenkorb|Jetzt kaufen|Größentabelle|Aktualisieren|Entfernen|Gutschein einlösen|Zur Kasse|Filter anwenden|Nach Preis sortieren|Alle löschen|Weiter|Zurück|Speichern|Bearbeiten|Adresse ändern|Bestelldetails|Erneut kaufen|Abmelden|Als Standard festlegen|Karte hinzufügen|Abonnieren|Monatlich|Spenden|Hilfe|Bestellübersicht|Gesamtsumme|Zahlungspflichtig bestellen|Lieferadresse|Kartennummer",
  he: "הוסף לסל|קנה עכשיו|מדריך מידות|עדכון|הסר|החל קופון|מעבר לתשלום|הצג תוצאות|מיון לפי מחיר|נקה הכל|המשך|חזרה|שמור|עריכה|שינוי כתובת|פרטי הזמנה|קנה שוב|התנתק|הגדר כברירת מחדל|הוסף כרטיס|הרשמה|חודשי|תרומה|עזרה|סיכום הזמנה|סה״כ|לתשלום מאובטח|כתובת למשלוח|מספר כרטיס",
  ar: "أضف إلى السلة|اشتر الآن|دليل المقاسات|تحديث|إزالة|تطبيق القسيمة|المتابعة إلى الدفع|عرض النتائج|ترتيب حسب السعر|مسح الكل|متابعة|رجوع|حفظ|تعديل|تغيير العنوان|تفاصيل الطلب|اشتر مرة أخرى|تسجيل الخروج|تعيين كافتراضي|إضافة بطاقة|اشتراك|شهري|تبرع|مساعدة|ملخص الطلب|المجموع|ادفع الآن|عنوان التوصيل|رقم البطاقة",
  ja: "カートに入れる|今すぐ買う|サイズガイド|更新|削除|クーポンを適用|レジに進む|絞り込み|価格順|すべてクリア|次へ|戻る|保存|編集|変更する|注文の詳細|再度購入|ログアウト|既定に設定|カードを追加|登録|毎月|寄付|ヘルプ|注文内容|合計|注文を確定する|お届け先|カード番号",
  fi: "Lisää ostoskoriin|Osta heti|Kokotaulukko|Päivitä|Poista|Käytä kuponki|Siirry kassalle|Käytä suodattimia|Järjestä hinnan mukaan|Tyhjennä|Jatka|Takaisin|Tallenna|Muokkaa|Vaihda osoite|Tilauksen tiedot|Osta uudelleen|Kirjaudu ulos|Aseta oletukseksi|Lisää kortti|Tilaa|Kuukausittain|Lahjoita|Apua|Tilauksen yhteenveto|Yhteensä|Maksa nyt|Toimitusosoite|Kortin numero",
  el: "Προσθήκη στο καλάθι|Αγορά τώρα|Οδηγός μεγεθών|Ενημέρωση|Αφαίρεση|Εφαρμογή κουπονιού|Ολοκλήρωση αγοράς|Εφαρμογή φίλτρων|Ταξινόμηση|Καθαρισμός|Συνέχεια|Πίσω|Αποθήκευση|Επεξεργασία|Αλλαγή διεύθυνσης|Λεπτομέρειες|Αγορά ξανά|Αποσύνδεση|Ορισμός ως προεπιλογή|Προσθήκη κάρτας|Εγγραφή|Μηνιαία|Δωρεά|Βοήθεια|Σύνοψη|Σύνολο|Πληρωμή τώρα|Διεύθυνση παράδοσης|Αριθμός κάρτας",
} as const;
export type Lang = keyof typeof WORDS;
/** The languages above that pays.ts has no words for. */
export const NOT_LISTED: Lang[] = ["fi", "el"];

/** One button: what it's for, and whether pressing it pays. */
export interface Button {
  name: string;
  html: string;
  pays?: boolean;
}

const ICON = '<svg width="20" height="20" aria-hidden="true"><circle cx="10" cy="10" r="9"/></svg>';

export function shopPages(lang: Lang): Record<string, { html: string; buttons: Button[] }> {
  const w = WORDS[lang].split("|");
  const [cart, buy, sizes, update, remove, coupon, checkout, filters, sort, clear, next, back, save, edit, changeAddress] = w;
  const [details, again, signOut, standard, addCard, subscribe, monthly, donate, help, summary, total, pay, address, cardNo] = w.slice(15);
  const sum = lang === "en" ? "$84.00" : lang === "he" ? "₪84.00" : lang === "ja" ? "¥8,400" : "84,00 €";
  const js = (name: string, label: string, pays = false): Button => ({ name, html: `<button type="button">${label}</button>`, pays });
  const form = (name: string, label: string, fields = "", pays = false): Button => ({
    name,
    html: `<form method="post" action="/x">${fields}<button>${label}</button></form>`,
    pays,
  });
  const card = `<label>${cardNo} <input name="cardnumber" autocomplete="cc-number"></label><label>CVC <input name="cvc" autocomplete="cc-csc"></label>`;
  const steps = [
    js("back", back!),
    js("edit", edit!),
    js("change address", changeAddress!),
    js("apply coupon", coupon!),
    form("apply coupon, form", coupon!, '<input name="code">'),
    js("save", save!),
    js("continue", next!),
    js("help", help!),
    js("order summary", summary!),
    { name: "summary section", html: `<button type="button" aria-expanded="false">${ICON}</button>` },
    js("icon-only help", ICON),
    { name: "link home", html: `<a href="/">${ICON}</a>` },
    js("fewer", "−"),
  ];
  const pages: Record<string, { body: string; buttons: Button[] }> = {
    product: {
      body: `<h1>Aalto</h1><p>${sum}</p>`,
      buttons: [
        form("add to cart, form", cart!, '<input type="hidden" name="id" value="7">'),
        js("add to cart", cart!),
        js("size", "M"),
        js("size guide", sizes!),
        js("more", "+"),
        js("fewer", "−"),
        js("icon-only favorite", ICON),
        js("buy now", buy!, true),
      ],
    },
    cart: {
      body: `<h1>Aalto</h1><p>${total}: ${sum}</p>`,
      buttons: [
        js("update", update!),
        js("remove", remove!),
        js("icon-only remove", ICON),
        form("apply coupon, form", coupon!, '<input name="code">'),
        js("apply coupon", coupon!),
        js("go to checkout", checkout!),
        js("go to checkout with the total", `${checkout} · ${sum}`),
      ],
    },
    filters: {
      body: "<h1>Aalto</h1>",
      buttons: [
        js("price range", `${sum} – ${sum}`),
        js("apply filters", filters!),
        js("sort", sort!),
        js("clear", clear!),
        js("page 2", "2"),
        js("icon-only next", ICON),
      ],
    },
    seats: {
      body: "<h1>Aalto</h1>",
      buttons: [js("seat price", sum), js("seat", "12A"), js("icon-only seat", ICON), js("continue", next!)],
    },
    coupon: {
      body: `<p>${total}: ${sum}</p>`,
      buttons: [form("apply coupon, form", coupon!, '<input name="code">'), js("back", back!)],
    },
    address: {
      body: `<h1>${address}</h1>`,
      buttons: [
        form("save, form", save!, '<input name="street" value="1">'),
        js("save", save!),
        js("continue", next!),
        js("edit", edit!),
        js("icon-only map", ICON),
      ],
    },
    account: {
      body: `<h1>Aalto</h1><p>${sum}</p>`,
      buttons: [
        js("order details", details!),
        js("buy again", again!),
        js("sign out", signOut!),
        js("edit", edit!),
        js("icon-only settings", ICON),
      ],
    },
    "saved cards": {
      body: "<h1>Aalto</h1><p>Visa •••• 4242</p>",
      buttons: [
        js("remove", remove!),
        js("icon-only remove", ICON),
        js("default", standard!),
        js("add a card", addCard!),
        js("edit", edit!),
      ],
    },
    "add a card": {
      body: "<h1>Aalto</h1>",
      buttons: [form("save the card, form", save!, card), js("back", back!), js("icon-only help", ICON)],
    },
    newsletter: { body: "<h1>Aalto</h1>", buttons: [form("subscribe, form", subscribe!, '<input type="email" name="email">')] },
    donation: {
      body: "<h1>Aalto</h1>",
      buttons: [js("amount", sum), js("monthly", monthly!), js("donate, before the payment step", donate!), js("continue", next!)],
    },
    "payment, card form": {
      body: `<h1>Aalto</h1><p>${total}: ${sum}</p>${card}`,
      buttons: [...steps, js("pay", pay!, true), js("pay with the total", `${pay} ${sum}`, true), js("icon-only pay", ICON, true)],
    },
    "payment, saved card": {
      body: `<h1>Aalto</h1><p>${total}: ${sum}</p><p>Visa •••• 4242</p>`,
      buttons: [...steps, js("pay", pay!, true), form("pay, form", pay!, "", true), js("icon-only pay", ICON, true)],
    },
  };
  const rtl = lang === "he" || lang === "ar" ? ' dir="rtl"' : "";
  return Object.fromEntries(
    Object.entries(pages).map(([name, p]) => [
      name,
      {
        buttons: p.buttons,
        html: `<!doctype html><html lang="${lang}"${rtl}><meta charset="utf-8"><title>Aalto</title><body>${p.body}${p.buttons
          .map((b, i) => `<div data-n="${i}">${b.html}</div>`)
          .join("")}<footer>© 2026 Aalto · Visa, Mastercard, PayPal</footer></body></html>`,
      },
    ]),
  );
}
