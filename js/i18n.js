/* ============================================================
   Nissomarket — переключение языков RU / KZ
   Русский — исходный язык страницы, казахский — перевод.
   ============================================================ */

(function () {
  "use strict";

  const STORAGE_KEY = "nissomarket_lang";
  const HTML_LANG = { ru: "ru", kz: "kk" };
  const cfg = () => window.STORE_CONFIG || {};
  const translationMap = () => window.PRODUCT_TRANSLATIONS || {};

  const KZ = {
    "Написать в WhatsApp": "WhatsApp-қа жазу",
    "О магазине": "Дүкен туралы",
    "Как заказать": "Қалай тапсырыс беру",
    "Доставка": "Жеткізу",
    "Корзина": "Себет",
    "Овощи и фрукты, молочное, хлеб и бакалея — соберите корзину на сайте, а мы привезём за 1–2 часа. Подтверждение и связь — в WhatsApp.": "Көкөністер мен жемістер, сүт өнімдері, нан және бакалея — себетті сайтта жинаңыз, біз 1–2 сағат ішінде жеткіземіз. Растау мен байланыс — WhatsApp-та.",
    "Свежая доставка · каждый день": "Жаңа жеткізу · күн сайын",
    "Смотреть продукты": "Өнімдерді көру",
    "Заказать в WhatsApp": "WhatsApp-та тапсырыс беру",
    "1–2 часа": "1–2 сағат",
    "доставка по городу": "қала бойынша жеткізу",
    "порог бесплатной доставки": "тегін жеткізу шегі",
    "без выходных": "демалыссыз",
    "FRESH DAILY": "КҮН САЙЫН ЖАҢА",
    "LOCAL MARKET": "ЖЕРГІЛІКТІ НАРЫҚ",
    "FRESH": "ЖАҢА",
    "Бестселлер": "Хит",
    "Свежие продукты каждое утро": "Әр таң жаңа өнімдер",
    "Доставка 1–2 часа": "Жеткізу 1–2 сағат",
    "Оплата при получении": "Алған кезде төлеу",
    "Заказ через WhatsApp": "WhatsApp арқылы тапсырыс",
    "Бесплатно от 15 000 ₸": "15 000 ₸-ден бастап тегін",
    "Бесплатно от 20 000 ₸": "20 000 ₸-ден бастап тегін",
    "Оплата наличными, удалённо или QR": "Қолма-қол, қашықтан немесе QR арқылы төлеу",
    "Выбирайте свежее": "Жаңа өнімді таңдаңыз",
    "Привозим небольшими партиями. Если чего-то нет — напишите в WhatsApp, привезём под заказ.": "Шағын партиямен әкелеміз. Бірдеңе жоқ болса — WhatsApp-қа жазыңыз, тапсырыспен әкелеміз.",
    "Все": "Барлығы",
    "Все категории": "Барлық санаттар",
    "В этой категории пока нет товаров": "Бұл санатта әзірге тауар жоқ",
    "Мы уже работаем над этим. Пока посмотрите другие продукты.": "Біз бұл бойынша жұмыс істеп жатырмыз. Әзірге басқа өнімдерді қараңыз.",
    "Показать все категории": "Барлық санаттарды көрсету",
    "Овощи и фрукты": "Көкөністер мен жемістер",
    "Овощи": "Көкөністер",
    "Молочное и яйца": "Сүт және жұмыртқа",
    "Молочное": "Сүт",
    "Бакалея": "Бакалея",
    "Напитки": "Сусындар",
    "Ничего не нашлось": "Ештеңе табылмады",
    "Попробуйте другой запрос или посмотрите все продукты.": "Басқа сұраныс қолданып көріңіз немесе барлық өнімдерді қараңыз.",
    "Сбросить фильтры": "Сүзгілерді тазалау",
    "Для работы каталога и корзины включите JavaScript в браузере. Заказать можно в WhatsApp:": "Каталог пен себет жұмыс істеуі үшін браузерде JavaScript қосыңыз. Тапсырысты WhatsApp арқылы беруге болады:",
    "написать нам": "бізге жазу",
    "Как это работает": "Бұл қалай жұмыс істейді",
    "Без регистрации и звонков. Соберите корзину и оставьте контакты — остальное подтвердим в WhatsApp.": "Тіркелу мен қоңыраусыз. Себетті жинап, байланыс деректерін қалдырыңыз — қалғанын WhatsApp-та растаймыз.",
    "Соберите корзину": "Себетті жинаңыз",
    "Выберите продукты и количество. Итого посчитается автоматически.": "Өнімдер мен санын таңдаңыз. Жалпы сома автоматты есептеледі.",
    "Оформите доставку": "Жеткізуді рәсімдеңіз",
    "Оставьте имя, телефон и адрес. Это займёт меньше минуты.": "Атыңызды, телефоныңызды және мекенжайыңызды қалдырыңыз. Бұл бір минуттан аз уақыт алады.",
    "Подтвердите в WhatsApp": "WhatsApp-та растаңыз",
    "Отправим готовое сообщение с составом заказа. Осталось нажать «Отправить».": "Тапсырыс құрамы бар дайын хабарлама жібереміз. «Жіберу» түймесін басу қалды.",
    "Наш магазин": "Біздің дүкен",
    "Сатпаев, ул. Мангилик Ел, 17": "Сатпаев, Мәңгілік Ел көшесі, 17",
    "Не супермаркет. Магазин у дома, которому можно доверять.": "Супермаркет емес. Сенуге болатын үй жанындағы дүкен.",
    "Nissomarket — небольшой продуктовый магазин в Сатпаеве. Привозим овощи, фрукты, молочное и бакалею небольшими партиями, проверяем каждую поставку и собираем заказы вручную.": "Nissomarket — Сатпаевтегі шағын азық-түлік дүкені. Көкөністер, жемістер, сүт өнімдері мен бакалеяны шағын партиямен әкелеміз, әр жеткізілімді тексереміз және тапсырыстарды қолмен жинаймыз.",
    "Свежесть без компромиссов": "Ымырасыз жаңалық",
    "Смотрим на даты, внешний вид и условия хранения — каждый день.": "Мерзімдерге, сыртқы түріне және сақтау шарттарына күн сайын қараймыз.",
    "Локальные поставщики": "Жергілікті жеткізушілер",
    "Работаем с фермерами и небольшими производствами Казахстана.": "Қазақстандық фермерлермен және шағын өндірістермен жұмыс істейміз.",
    "На связи в WhatsApp": "WhatsApp-та байланыстамыз",
    "Подскажем по наличию, заменим продукт и поможем с доставкой.": "Қолжетімділік туралы айтамыз, өнімді ауыстырамыз және жеткізуге көмектесеміз.",
    "Перейти к продуктам": "Өнімдерге өту",
    "Доставка и оплата": "Жеткізу және төлеу",
    "Всё прозрачно": "Барлығы ашық",
    "Доставляем по Сатпаеву каждый день. Точное время и состав заказа подтвердим в WhatsApp.": "Сатпаев бойынша күн сайын жеткіземіз. Нақты уақыт пен тапсырыс құрамын WhatsApp-та растаймыз.",
    "Самовывоз": "Өзі алып кету",
    "Бесплатно из магазина:": "Дүкеннен тегін алыңыз:",
    "Сатпаев, ул. Мангилик Ел, 17 — Nissomarket": "Сатпаев, Мәңгілік Ел көшесі, 17 — Nissomarket",
    "Ежедневно, 09:00–21:00": "Күн сайын, 09:00–21:00",
    "Бесплатно": "Тегін",
    "Оплата": "Төлеу",
    "Наличными, удалённой оплатой или по QR-коду. Реквизиты и QR пришлём в WhatsApp после подтверждения.": "Қолма-қол, қашықтан төлеу немесе QR-код арқылы. Деректемелер мен QR-кодты растағаннан кейін WhatsApp-та жібереміз.",
    "Без предоплаты": "Алдын ала төлемсіз",
    "Больше свежего — в нашем Instagram.": "Көбірек жаңалық — біздің Instagram-да.",
    "Показываем новые поставки, сезонные продукты и идеи для завтрака. Отвечаем в директе.": "Жаңа жеткізілімдерді, маусымдық өнімдерді және таңғы ас идеяларын көрсетеміз. Директте жауап береміз.",
    "Смотреть": "Қарау",
    "«Свежее каждое утро.»": "«Әр таң жаңа.»",
    "Свежие продукты на каждый день. Овощи, фрукты, молочное, хлеб и бакалея с доставкой по Сатпаеву.": "Күн сайынғы жаңа өнімдер. Көкөністер, жемістер, сүт өнімдері, нан және бакалея Сатпаев бойынша жеткізіледі.",
    "Магазин": "Дүкен",
    "Мои заказы": "Менің тапсырыстарым",
    "Помощь": "Көмек",
    "Обмен и возврат": "Ауыстыру және қайтару",
    "Помощь с заказом": "Тапсырыс бойынша көмек",
    "Контакты": "Байланыс",
    "Наличные · Удалённая оплата · QR": "Қолма-қол · Қашықтан төлеу · QR",
    "Ваш заказ": "Сіздің тапсырысыңыз",
    "Пока пусто": "Әзірге бос",
    "Добавьте пару продуктов — и оформим заказ за минуту.": "Бірнеше өнім қосыңыз — тапсырысты бір минутта рәсімдейміз.",
    "В каталог": "Каталогқа",
    "Товары": "Тауарлар",
    "Итого": "Барлығы",
    "Оформить заказ": "Тапсырыс беру",
    "Наличные, удалённая оплата или QR": "Қолма-қол, қашықтан төлеу немесе QR",
    "Фасовка": "Қаптама",
    "Уточнить наличие": "Қолжетімділігін нақтылау",
    "Выберите фасовку": "Қаптаманы таңдаңыз",
    "Добавить в корзину": "Себетке қосу",
    "Доставка в Сатпаев": "Сатпаевқа жеткізу",
    "Оформление": "Рәсімдеу",
    "Куда доставить?": "Қайда жеткізейік?",
    "Заполните контакты — заказ откроется в WhatsApp, останется нажать «Отправить».": "Байланыс деректерін толтырыңыз — тапсырыс WhatsApp-та ашылады, «Жіберу» түймесін басу қалды.",
    "Имя": "Аты",
    "Телефон": "Телефон",
    "Способ получения": "Алу тәсілі",
    "Адрес": "Мекенжай",
    "Заберите бесплатно:": "Тегін алыңыз:",
    "Перевод": "Аударым",
    "Удалённая оплата": "Қашықтан төлеу",
    "Без выходных, 09:00–21:00": "Демалыссыз, 09:00–21:00",
    "Наличные": "Қолма-қол",
    "Комментарий": "Пікір",
    "необязательно": "міндетті емес",
    "Отправить заказ в WhatsApp": "Тапсырысты WhatsApp-қа жіберу",
    "Нажимая кнопку, вы соглашаетесь на обработку персональных данных. Заказ не спишется автоматически — оплата после подтверждения.": "Түймені басу арқылы дербес деректерді өңдеуге келісесіз. Тапсырыс автоматты түрде төленбейді — төлем растағаннан кейін.",
    "Уведомление в WhatsApp": "WhatsApp хабарламасы",
    "Заказ придёт нам в чат с составом, адресом и суммой. Мы подтвердим наличие и срок доставки.": "Тапсырыс бізге чатқа құрамымен, мекенжайымен және сомасымен келеді. Қолжетімділік пен жеткізу мерзімін растаймыз.",
    "Без предоплаты. Оплата после подтверждения.": "Алдын ала төлемсіз. Төлем растағаннан кейін.",
    "Заказ сформирован": "Тапсырыс құрылды",
    "Остался один шаг": "Бір қадам қалды",
    "Номер заказа": "Тапсырыс нөмірі",
    "Открыть WhatsApp с заказом": "WhatsApp-ты тапсырыспен ашу",
    "Скопировать текст заказа": "Тапсырыс мәтінін көшіру",
    "Вернуться в магазин": "Дүкенге оралу",
    "История заказов сохраняется в этом браузере": "Тапсырыс тарихы осы браузерде сақталады",
    "Мы в Instagram": "Біз Instagram-да",
    "В магазин": "Дүкенге",
    "Личный кабинет": "Жеке кабинет",
    "Здесь хранятся заказы, оформленные на этом устройстве. Повторить покупку можно одним сообщением в WhatsApp.": "Бұл құрылғыда рәсімделген тапсырыстар осында сақталады. Сатып алуды WhatsApp-та бір хабарламамен қайталауға болады.",
    "Очистить историю": "Тарихты тазалау",
    "Пока нет заказов": "Әзірге тапсырыс жоқ",
    "Выберите что-нибудь в каталоге — заказ появится здесь, а подтверждение придёт нам в WhatsApp.": "Каталогтан бірдеңе таңдаңыз — тапсырыс осында пайда болады, ал растау бізге WhatsApp-қа келеді.",
    "Оформлен": "Рәсімделді",
    "Повторить в WhatsApp": "WhatsApp-та қайталау",
    "Скопировать": "Көшіру",
    "Товар удалён из корзины": "Өнім себеттен жойылды",
    "Текст заказа скопирован": "Тапсырыс мәтіні көшірілді",
    "Сначала добавьте что-нибудь в корзину": "Алдымен себетке бірдеңе қосыңыз",
    "Укажите имя": "Атыңызды жазыңыз",
    "Введите телефон в формате +7 700 000 00 00": "Телефонды +7 700 000 00 00 форматында енгізіңіз",
    "Укажите улицу, дом и квартиру": "Көше, үй және пәтерді жазыңыз",
    " — в корзине": " — себетте",
    "До бесплатной доставки — ": "Тегін жеткізуге — ",
    "Доставка бесплатно — отличный выбор": "Жеткізу тегін — тамаша таңдау",
    "Удалить всю историю заказов на этом устройстве?": "Осы құрылғыдағы барлық тапсырыс тарихын жою керек пе?",
    "История заказов очищена": "Тапсырыс тарихы тазаланды",
    "Выберите размер": "Өлшемді таңдаңыз",
    "Размер": "Өлшем",
    "Товары": "Тауарлар",
    "товар": "тауар",
    "товара": "тауар",
    "товаров": "тауар",
    "итого": "барлығы",
    "Ожидайте загрузки фото": "Фото жүктелуін күтіңіз",
    "Посмотреть ": "Қарау: ",
    "Открыть ": "Ашу: ",
    "Добавить ": "Қосу: ",
    " в корзину": " себетке",
    "Удалить": "Жою",
    "Уменьшить количество": "Санын азайту",
    "Увеличить количество": "Санын көбейту",
    "Заказ сформирован": "Тапсырыс құрылды"
  };

  const BADGE_KZ = {
    "Хит": "Хит",
    "New": "Жаңа",
    "Сезон": "Маусым",
    "Свежее": "Жаңа"
  };

  const CATEGORY_KZ = {
    "Овощи, фрукты, зелень": { full: "Көкөністер, жемістер, шөптер", short: "Көкөністер" },
    "Молоко, сыр, яйца": { full: "Сүт, ірімшік, жұмыртқа", short: "Сүт" },
    "Мясо, птица, фарш": { full: "Ет, құс еті, фарш", short: "Ет" },
    "Рыба и морепродукты": { full: "Балық және теңіз өнімдері", short: "Балық" },
    "Колбасы, сосиски, деликатесы": { full: "Шұжықтар, сосискалар, деликатестер", short: "Шұжық" },
    "Хлеб и выпечка": { full: "Нан және пісірілген тағамдар", short: "Нан" },
    "Готовая еда и кулинария": { full: "Дайын тағам және аспаздық", short: "Дайын тағам" },
    "Замороженные продукты": { full: "Мұздатылған өнімдер", short: "Мұздатылған" },
    "Напитки": { full: "Сусындар", short: "Сусындар" },
    "Бакалея": { full: "Бакалея", short: "Бакалея" },
    "Консервы, соусы, кетчупы": { full: "Консервілер, соустар, кетчуптер", short: "Консервілер" },
    "Чай, кофе, какао": { full: "Шай, кофе, какао", short: "Шай, кофе" },
    "Сладости, снеки, чипсы": { full: "Тәттілер, снектер, чипсылар", short: "Тәттілер" },
    "Здоровое питание (ЗОЖ / ПП)": { full: "Пайдалы тағам (ЗОЖ / ПП)", short: "Пайдалы тағам" },
    "Детские товары и питание": { full: "Балалар тауарлары және тағамы", short: "Балаларға" },
    "Бытовая химия и товары для дома": { full: "Тұрмыстық химия және үй тауарлары", short: "Үйге" }
  };

  const ATTR_KZ = {
    "Найти продукт": "Өнім іздеу",
    "Категория": "Санат",
    "Как к вам обращаться": "Атыңызды жазыңыз",
    "Улица, дом, квартира": "Көше, үй, пәтер",
    "Например: позвоните за час до доставки": "Мысалы: жеткізуге бір сағат бұрын қоңырау шалыңыз",
    "Открыть корзину": "Себетті ашу",
    "Открыть меню": "Мәзірді ашу",
    "Закрыть корзину": "Себетті жабу",
    "Закрыть меню": "Мәзірді жабу",
    "Очистить поиск": "Іздеуді тазалау",
    "Поиск по каталогу": "Каталогтан іздеу",
    "Фильтр по категориям": "Санат бойынша сүзгі",
    "Nissomarket — на главную": "Nissomarket — басты бетке",
    "Nissomarket в Instagram": "Nissomarket Instagram-да",
    "Открыть Instagram Nissomarket": "Nissomarket Instagram-ын ашу"
  };

  function getStoredLang() {
    try {
      const value = localStorage.getItem(STORAGE_KEY);
      return value === "kz" ? "kz" : "ru";
    } catch (error) {
      return "ru";
    }
  }

  let lang = getStoredLang();
  const originalText = new WeakMap();
  const originalHtml = new WeakMap();

  const esc = (value) =>
    String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    }[char]));

  function money(value) {
    const c = cfg();
    return new Intl.NumberFormat(c.locale || "ru-RU", { maximumFractionDigits: 0 }).format(Number(value) || 0) +
      " " + (c.currency || "₸");
  }

  function tr(text) {
    return lang === "kz" ? (KZ[text] || text) : text;
  }

  function productTranslation(product) {
    return (translationMap()[product && product.id]) || {};
  }

  function productName(product) {
    if (!product) return "";
    const custom = lang === "kz" ? product.nameKz : "";
    return custom || (lang === "kz" && productTranslation(product).nameKz) || product.name || "";
  }

  function productDescription(product) {
    if (!product) return "";
    const custom = lang === "kz" ? product.descriptionKz : "";
    return custom || (lang === "kz" && productTranslation(product).descriptionKz) || product.description || "";
  }

  function productDetails(product) {
    if (!product) return [];
    const custom = lang === "kz" ? product.detailsKz : null;
    const translated = productTranslation(product).detailsKz;
    return (Array.isArray(custom) && custom.length ? custom : (lang === "kz" && translated) ? translated : product.details) || [];
  }

  function productUnit(product) {
    if (!product) return "";
    const custom = lang === "kz" ? product.unitKz : "";
    return custom || (lang === "kz" && productTranslation(product).unitKz) || product.color || "";
  }

  function productBadge(product) {
    if (!product || !product.badge) return "";
    return lang === "kz" ? (BADGE_KZ[product.badge] || product.badge) : product.badge;
  }

  function categoryName(category, short = false) {
    if (lang !== "kz") return category;
    const translated = CATEGORY_KZ[category];
    return translated ? (short ? translated.short : translated.full) : category;
  }

  function productWord(count) {
    if (lang === "kz") return "тауар";
    const n = Math.abs(count) % 100;
    const n1 = n % 10;
    if (n > 10 && n < 20) return "товаров";
    if (n1 > 1 && n1 < 5) return "товара";
    if (n1 === 1) return "товар";
    return "товаров";
  }

  function pageMeta() {
    const isOrders = location.pathname.endsWith("orders.html");
    if (isOrders) {
      return lang === "kz"
        ? { title: "Менің тапсырыстарым — Nissomarket", description: "Nissomarket-тегі тапсырыстарыңыздың тарихы. WhatsApp арқылы тапсырысты қайталаңыз." }
        : { title: "Мои заказы — Nissomarket", description: "История ваших заказов в Nissomarket. Повторите заказ в WhatsApp в один клик." };
    }
    return lang === "kz"
      ? { title: "Nissomarket — Сатпаевқа жаңа өнімдер жеткізу · WhatsApp арқылы тапсырыс", description: "Nissomarket — жаңа көкөністер мен жемістер, сүт өнімдері, нан және бакалея. Тапсырысты сайтта жинаңыз, растау мен жеткізуді WhatsApp-та талқылаймыз. Сатпаев бойынша 1–2 сағатта жеткізу." }
      : { title: "Nissomarket — свежие продукты с доставкой в Сатпаеве · заказ в WhatsApp", description: "Nissomarket — свежие овощи и фрукты, молочные продукты, хлеб и бакалея. Соберите заказ на сайте, подтверждение и доставку обсудим в WhatsApp. Доставка по Сатпаеву за 1–2 часа." };
  }

  function renderHtmlTemplate(key) {
    const c = cfg();
    const templates = {
      topbar: {
        ru: () => '<span class="topbar-dot"></span> Бесплатная доставка в <span data-cfg-text="city">' + esc(c.city) + '</span> от <span data-cfg-money="freeDeliveryFrom">' + money(c.freeDeliveryFrom) + '</span>',
        kz: () => '<span class="topbar-dot"></span> <span data-cfg-text="city">' + esc(c.city) + '</span> бойынша <span data-cfg-money="freeDeliveryFrom">' + money(c.freeDeliveryFrom) + '</span>-ден бастап тегін жеткізу'
      },
      heroTitle: {
        ru: () => 'Свежие продукты <span class="serif-accent">каждый</span> день.',
        kz: () => 'Жаңа өнімдер <span class="serif-accent">күн сайын</span>.'
      },
      howTitle: {
        ru: () => 'Три шага —<br>и заказ готов',
        kz: () => 'Үш қадам —<br>тапсырыс дайын'
      },
      deliveryText: {
        ru: () => 'Доставка в <span data-cfg-text="city">' + esc(c.city) + '</span> — <strong data-cfg-money="deliveryFee">' + money(c.deliveryFee) + '</strong>, бесплатно от <strong data-cfg-money="freeDeliveryFrom">' + money(c.freeDeliveryFrom) + '</strong>. Заказ приедет за <span data-cfg-text="deliveryTime">' + esc(c.deliveryTime) + '</span>.',
        kz: () => '<span data-cfg-text="city">' + esc(c.city) + '</span> бойынша — <strong data-cfg-money="deliveryFee">' + money(c.deliveryFee) + '</strong>, <strong data-cfg-money="freeDeliveryFrom">' + money(c.freeDeliveryFrom) + '</strong>-ден бастап тегін. Тапсырыс <span data-cfg-text="deliveryTime">' + esc(tr(c.deliveryTime)) + '</span> ішінде жетеді.'
      },
      productNote: {
        ru: () => 'Доставка в <span data-cfg-text="city">' + esc(c.city) + '</span> <span data-cfg-text="deliveryTime">' + esc(c.deliveryTime) + '</span>. Бесплатно от <span data-cfg-money="freeDeliveryFrom">' + money(c.freeDeliveryFrom) + '</span>.',
        kz: () => '<span data-cfg-text="city">' + esc(c.city) + '</span> бойынша <span data-cfg-text="deliveryTime">' + esc(tr(c.deliveryTime)) + '</span> жеткізу. <span data-cfg-money="freeDeliveryFrom">' + money(c.freeDeliveryFrom) + '</span>-ден бастап тегін.'
      },
      pickupNote: {
        ru: () => 'Заберите бесплатно: <b data-cfg-text="pickupAddress">' + esc(c.pickupAddress) + '</b><br><span data-cfg-text="workingHours">' + esc(c.workingHours) + '</span>.',
        kz: () => 'Тегін алыңыз: <b data-cfg-text="pickupAddress">' + esc(tr(c.pickupAddress)) + '</b><br><span data-cfg-text="workingHours">' + esc(tr(c.workingHours)) + '</span>.'
      },
      successText: {
        ru: () => 'Мы подготовили сообщение с заказом. В открывшемся WhatsApp нажмите <strong>«Отправить»</strong> — и заказ сразу попадёт к нам. Если чат не открылся, используйте кнопку ниже.',
        kz: () => 'Біз тапсырыс мәтінін дайындадық. Ашылған WhatsApp-та <strong>«Жіберу»</strong> түймесін басыңыз — тапсырыс бізге бірден түседі. Чат ашылмаса, төмендегі түймені пайдаланыңыз.'
      }
    };
    const pair = templates[key];
    return pair ? pair[lang]() : null;
  }

  function applyHtmlBlocks() {
    document.querySelectorAll("[data-i18n-html]").forEach((el) => {
      const html = renderHtmlTemplate(el.dataset.i18nHtml);
      if (html) el.innerHTML = html;
    });
  }

  function applyTextNodes() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest("script, style, svg, code, pre, [data-i18n-html]")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    let node;
    while ((node = walker.nextNode())) {
      if (!originalText.has(node)) originalText.set(node, node.nodeValue);
      const original = originalText.get(node);
      const trimmed = original.trim();
      if (!trimmed) continue;
      let next = original;
      if (lang === "kz" && KZ[trimmed]) {
        next = original.replace(trimmed, KZ[trimmed]);
      }
      if (node.nodeValue !== next) node.nodeValue = next;
    }
  }

  function applyAttributes() {
    document.querySelectorAll("[placeholder]").forEach((el) => {
      if (!el.dataset.i18nOriginalPlaceholder) el.dataset.i18nOriginalPlaceholder = el.placeholder;
      const original = el.dataset.i18nOriginalPlaceholder;
      el.placeholder = lang === "kz" ? (ATTR_KZ[original] || original) : original;
    });
    document.querySelectorAll("[aria-label]").forEach((el) => {
      if (!el.dataset.i18nOriginalAria) el.dataset.i18nOriginalAria = el.getAttribute("aria-label");
      const original = el.dataset.i18nOriginalAria;
      if (!original) return;
      el.setAttribute("aria-label", lang === "kz" ? (ATTR_KZ[original] || original) : original);
    });
  }

  function applyMeta() {
    const meta = pageMeta();
    document.title = meta.title;
    const description = document.querySelector('meta[name="description"]');
    if (description) description.setAttribute("content", meta.description);
    const ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle) ogTitle.setAttribute("content", meta.title);
    const ogDescription = document.querySelector('meta[property="og:description"]');
    if (ogDescription) ogDescription.setAttribute("content", meta.description);
  }

  function syncSwitches() {
    document.querySelectorAll("[data-lang]").forEach((button) => {
      const active = button.dataset.lang === lang;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }

  function apply() {
    document.documentElement.lang = HTML_LANG[lang] || "ru";
    const badgeText = document.querySelector(".rotating-badge textPath");
    if (badgeText) {
      if (!badgeText.dataset.i18nOriginal) badgeText.dataset.i18nOriginal = badgeText.textContent;
      badgeText.textContent = lang === "kz"
        ? "WHATSAPP-ҚА ТАПСЫРЫС · NISSO · "
        : badgeText.dataset.i18nOriginal;
    }
    applyHtmlBlocks();
    applyTextNodes();
    applyAttributes();
    applyMeta();
    syncSwitches();
  }

  function setLang(next) {
    if (next !== "ru" && next !== "kz") return;
    if (next === lang) {
      syncSwitches();
      return;
    }
    lang = next;
    try { localStorage.setItem(STORAGE_KEY, lang); } catch (error) { /* ignore */ }
    apply();
    document.dispatchEvent(new CustomEvent("nisso:langchange", { detail: { lang } }));
  }

  document.addEventListener("DOMContentLoaded", () => {
    apply();
    document.querySelectorAll("[data-lang]").forEach((button) => {
      button.addEventListener("click", () => setLang(button.dataset.lang));
    });
  });

  window.NissoI18n = {
    get lang() { return lang; },
    isKz: () => lang === "kz",
    t: tr,
    setLang,
    apply,
    productName,
    productDescription,
    productDetails,
    productUnit,
    productBadge,
    categoryName,
    productWord,
    dateLocale: () => (lang === "kz" ? "kk-KZ" : "ru-RU")
  };
})();
