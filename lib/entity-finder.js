/**
 * entity-finder.js
 * Гибридный поиск сущностей: регулярки + правила + контрольные суммы.
 * Зависит от validators.js (должен быть загружен первым).
 *
 * HOOK: для подключения NLP-модели (spaCy/Natasha через ONNX Runtime Web)
 * замените тело findEntitiesNLP() на вызов модели и смержьте результаты
 * с matches из findEntitiesRegex().
 */
'use strict';

// ---------------------------------------------------------------------------
// Метаданные категорий (используются и в UI, и в воркере)
// ---------------------------------------------------------------------------
const CATEGORIES = {
  PERSON:  { label: 'ФИО / Name',     placeholder: 'ФИО',      color: '#4CAF50', defaultOn: true  },
  COMPANY: { label: 'Юрлицо / Company',placeholder: 'КОМПАНИЯ', color: '#2196F3', defaultOn: true  },
  INN:     { label: 'ИНН',            placeholder: 'ИНН',      color: '#9C27B0', defaultOn: true  },
  KPP:     { label: 'КПП',            placeholder: 'КПП',      color: '#AB47BC', defaultOn: true  },
  OGRN:    { label: 'ОГРН/ОГРНИП',   placeholder: 'ОГРН',     color: '#7B1FA2', defaultOn: true  },
  BIK:     { label: 'БИК',            placeholder: 'БИК',      color: '#E65100', defaultOn: true  },
  ACCOUNT: { label: 'Р/с, К/с',       placeholder: 'СЧЁТ',     color: '#F57C00', defaultOn: true  },
  SSN:     { label: 'SSN (США)',       placeholder: 'SSN',      color: '#E91E63', defaultOn: true  },
  TAXID:   { label: 'Tax ID / EIN',   placeholder: 'TAXID',    color: '#FF5722', defaultOn: true  },
  SWIFT:   { label: 'SWIFT',          placeholder: 'SWIFT',    color: '#FF8F00', defaultOn: true  },
  IBAN:    { label: 'IBAN',           placeholder: 'IBAN',     color: '#FFA000', defaultOn: true  },
  EMAIL:   { label: 'Email',          placeholder: 'EMAIL',    color: '#D32F2F', defaultOn: true  },
  PHONE:   { label: 'Телефон / Phone',placeholder: 'ТЕЛЕФОН',  color: '#C62828', defaultOn: true  },
  URL:     { label: 'URL / сайт',     placeholder: 'URL',      color: '#B71C1C', defaultOn: true  },
  ADDRESS: { label: 'Адрес / Address',placeholder: 'АДРЕС',    color: '#5D4037', defaultOn: true  },
  CONTRACT:{ label: 'Номер договора', placeholder: 'ДОГОВОР',  color: '#455A64', defaultOn: false },
  AMOUNT:  { label: 'Суммы / Amount', placeholder: 'СУММА',    color: '#546E7A', defaultOn: false },
};

// ---------------------------------------------------------------------------
// Утилиты
// ---------------------------------------------------------------------------

/** Экранирует спецсимволы RegExp */
function escRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Добавляет найденные совпадения в массив matches.
 * valueGroupIdx: если указан, используем эту группу как текст сущности,
 *                иначе m[0] (весь матч).
 */
function collect(matches, text, regex, category, options = {}) {
  const { validator, valueGroupIdx } = options;
  let m;
  regex.lastIndex = 0;

  while ((m = regex.exec(text)) !== null) {
    // Определяем, какой именно фрагмент считается «значением» (который надо заменить)
    let valueStr, valueStart, valueEnd;

    if (valueGroupIdx !== undefined && m[valueGroupIdx] !== undefined) {
      // Только значение (без лейбла), лейбл остаётся в документе
      valueStr   = m[valueGroupIdx];
      // Находим позицию группы внутри полного матча
      const groupOffset = m[0].lastIndexOf(valueStr); // упрощённо для коротких матчей
      valueStart = m.index + groupOffset;
      valueEnd   = valueStart + valueStr.length;
    } else {
      valueStr   = m[0];
      valueStart = m.index;
      valueEnd   = m.index + m[0].length;
    }

    if (validator && !validator(valueStr)) continue;

    matches.push({
      start:    valueStart,
      end:      valueEnd,
      category,
      value:    valueStr,
    });
  }
}

// ---------------------------------------------------------------------------
// Основная функция
// ---------------------------------------------------------------------------

/**
 * Ищет сущности в тексте.
 * @param {string} text - текст параграфа или блока
 * @param {Set<string>} enabledCategories - активные категории
 * @param {Object} [knowledgeBase] - база из блока реквизитов {persons:[], companies:[]}
 * @param {string} [language] - 'ru' | 'en' | 'both' (default: 'ru')
 * @returns {Array<{start,end,category,value}>}
 */
function findEntities(text, enabledCategories, knowledgeBase = null, language = 'ru') {
  const matches = [];
  const en = (cat) => enabledCategories.has(cat);
  const isRu = language === 'ru' || language === 'both';
  const isEn = language === 'en' || language === 'both';

  // ── 1. Email (наиболее специфичный, матчим первым) ──────────────────────
  if (en('EMAIL')) {
    collect(matches, text,
      /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g,
      'EMAIL');
  }

  // ── 2. URL ───────────────────────────────────────────────────────────────
  if (en('URL')) {
    collect(matches, text,
      /https?:\/\/[^\s,;«»"'<>()\[\]{}\n]{3,}/g,
      'URL');
    collect(matches, text,
      /(?<![а-яёА-ЯЁa-zA-Z\d.])www\.[a-zA-Z0-9\-]{2,}\.[a-zA-Z]{2,}[^\s,;«»"'<>()\[\]{}\n]*/g,
      'URL');
  }

  // ── 3. ИНН (с лейблом — матчим значение через группу) ───────────────────
  if (en('INN') && isRu) {
    // С лейблом: заменяем только цифры, лейбл «ИНН:» остаётся
    collect(matches, text,
      /(?:ИНН|inn)[:\s№#]{0,5}(\d{10}|\d{12})(?!\d)/gi,
      'INN',
      { validator: (v) => validateINN(v), valueGroupIdx: 1 });

    // Без лейбла, но с валидацией контрольной суммы (в блоке реквизитов)
    collect(matches, text,
      /(?<![:\d])(\d{10}|\d{12})(?!\d)/g,
      'INN',
      { validator: (v) => validateINN(v), valueGroupIdx: 1 });
  }

  // ── 4. КПП ───────────────────────────────────────────────────────────────
  if (en('KPP') && isRu) {
    collect(matches, text,
      /(?:КПП|kpp)[:\s]{0,5}(\d{4}[\dA-Z]{2}\d{3})(?!\d)/gi,
      'KPP',
      { valueGroupIdx: 1 });
  }

  // ── 5. ОГРН / ОГРНИП ─────────────────────────────────────────────────────
  if (en('OGRN') && isRu) {
    collect(matches, text,
      /(?:ОГРН(?:ИП)?|ogrn(?:ip)?)[:\s]{0,5}(\d{13}|\d{15})(?!\d)/gi,
      'OGRN',
      { validator: (v) => validateOGRN(v), valueGroupIdx: 1 });

    collect(matches, text,
      /(?<!\d)(\d{13}|\d{15})(?!\d)/g,
      'OGRN',
      { validator: (v) => validateOGRN(v), valueGroupIdx: 1 });
  }

  // ── 6. БИК ───────────────────────────────────────────────────────────────
  if (en('BIK') && isRu) {
    collect(matches, text,
      /(?:БИК|bik)[:\s]{0,5}(0[4-9]\d{7})(?!\d)/gi,
      'BIK',
      { valueGroupIdx: 1 });

    collect(matches, text,
      /(?<!\d)(04\d{7})(?!\d)/g,
      'BIK',
      { validator: (v) => validateBIK(v), valueGroupIdx: 1 });
  }

  // ── 7. Расчётный / корреспондентский счёт ────────────────────────────────
  if (en('ACCOUNT') && isRu) {
    collect(matches, text,
      /(?:р\/?[сc]|к\/?[сc]|расч[её]тный\s+сч[её]т|корр?\.?\s*сч[её]т|р\/счёт|к\/счёт)[:\s]{0,5}(\d{20})(?!\d)/gi,
      'ACCOUNT',
      { valueGroupIdx: 1 });
  }

  // ── 7a. SSN (США) ────────────────────────────────────────────────────────
  if (en('SSN') && isEn) {
    // С лейблом
    collect(matches, text,
      /(?:SSN|Social\s+Security\s+(?:Number|No\.?))[:\s#]{0,5}(\d{3}[-\s]\d{2}[-\s]\d{4})\b/gi,
      'SSN',
      { valueGroupIdx: 1 });
    // Без лейбла: только формат XXX-XX-XXXX, без 000/666/9xx в первом блоке
    collect(matches, text,
      /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
      'SSN');
  }

  // ── 7b. Tax ID / EIN ─────────────────────────────────────────────────────
  if (en('TAXID') && isEn) {
    // С лейблом EIN / Tax ID / FEIN
    collect(matches, text,
      /(?:EIN|FEIN|Federal\s+Tax\s+ID|Tax\s+(?:ID|Identification)\s+(?:Number|No\.?))[:\s#]{0,5}(\d{2}-\d{7})\b/gi,
      'TAXID',
      { valueGroupIdx: 1 });
    // Без лейбла: формат XX-XXXXXXX (не совпадает с другими форматами)
    collect(matches, text,
      /\b(\d{2}-\d{7})\b/g,
      'TAXID',
      { valueGroupIdx: 1 });
  }

  // ── 8. SWIFT ─────────────────────────────────────────────────────────────
  if (en('SWIFT')) {
    collect(matches, text,
      /(?:SWIFT|свифт)[:\s]{0,5}([A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)\b/gi,
      'SWIFT',
      { valueGroupIdx: 1 });
    // Без лейбла — только полные 8/11-буквенные коды
    collect(matches, text,
      /\b([A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)\b/g,
      'SWIFT');
  }

  // ── 9. IBAN ──────────────────────────────────────────────────────────────
  if (en('IBAN')) {
    collect(matches, text,
      /\b([A-Z]{2}\d{2}[A-Z0-9]{4}[\dA-Z]{7,28})\b/g,
      'IBAN');
  }

  // ── 10. Телефоны ─────────────────────────────────────────────────────────
  if (en('PHONE')) {
    // Российские
    collect(matches, text,
      /(?:\+7|8)[\s\-\(]?\(?\d{3}\)?[\s\-]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2}(?:\s*(?:доб|ext)\.?\s*\d{2,6})?/g,
      'PHONE');
    // Международные (не +7)
    collect(matches, text,
      /\+(?!7)[1-9]\d{0,2}[\s\-]?\(?\d{1,4}\)?[\s\-]?\d{2,4}[\s\-]?\d{2,4}(?:[\s\-]?\d{1,4})?/g,
      'PHONE');
  }

  // ── 11. Юрлица ───────────────────────────────────────────────────────────
  if (en('COMPANY')) {
    if (isRu) {
      // ── А. Полные письменные формы во всех падежах + кавычки ────────────────
      collect(matches, text,
        /(?:Обществ(?:о|а|у|ом|е)\s+с\s+ограниченной\s+ответственностью|Публичн(?:ое|ого|ому|ым|ом)\s+акционерн(?:ое|ого|ому|ым|ом)\s+обществ(?:о|а|у|ом|е)|Открыт(?:ое|ого|ому|ым|ом)\s+акционерн(?:ое|ого|ому|ым|ом)\s+обществ(?:о|а|у|ом|е)|Закрыт(?:ое|ого|ому|ым|ом)\s+акционерн(?:ое|ого|ому|ым|ом)\s+обществ(?:о|а|у|ом|е)|Акционерн(?:ое|ого|ому|ым|ом)\s+обществ(?:о|а|у|ом|е)|Некоммерческ(?:ое|ого|ому|им|ом)\s+партн[её]рство|Автономн(?:ая|ой|ую|ою)\s+некоммерческ(?:ая|ой|ую|ою)\s+организаци[яию])\s+(?:«[^»\n]{1,100}»|"[^"\n]{1,100}")/gi,
        'COMPANY');

      // ── Б. Полные письменные формы без кавычек (все падежи) ─────────────────
      collect(matches, text,
        /(?:Обществ(?:о|а|у|ом|е)\s+с\s+ограниченной\s+ответственностью|Публичн(?:ое|ого|ому|ым|ом)\s+акционерн(?:ое|ого|ому|ым|ом)\s+обществ(?:о|а|у|ом|е)|Открыт(?:ое|ого|ому|ым|ом)\s+акционерн(?:ое|ого|ому|ым|ом)\s+обществ(?:о|а|у|ом|е)|Закрыт(?:ое|ого|ому|ым|ом)\s+акционерн(?:ое|ого|ому|ым|ом)\s+обществ(?:о|а|у|ом|е)|Акционерн(?:ое|ого|ому|ым|ом)\s+обществ(?:о|а|у|ом|е))\s+[А-ЯЁA-Z][А-ЯЁа-яёA-Za-z0-9\-\s]{1,80}(?=[,;.\n(]|именуем|в\s+лице|далее|$)/gi,
        'COMPANY');

      // ── В. Аббревиатуры ОПФ + кавычки ───────────────────────────────────────
      collect(matches, text,
        /(?:ООО|ОАО|ЗАО|АО|ПАО|НКО|АНО|ГУП|МУП|ФГУП|КФХ|СНТ|ТСЖ|КПК|ПК)\s+(?:«[^»\n]{1,80}»|"[^"\n]{1,80}")/g,
        'COMPANY');

      // ── Г. Аббревиатуры ОПФ + короткое имя (2–6 заглавных букв) ────────────
      collect(matches, text,
        /(?:ООО|ОАО|ЗАО|АО|ПАО|НКО|АНО|ГУП|МУП|ФГУП|КФХ|ТСЖ)\s+([А-ЯЁA-Z]{2,6})(?=\b)/g,
        'COMPANY');

      // ── Д. Аббревиатуры ОПФ + длинное название без кавычек ──────────────────
      collect(matches, text,
        /(?:ООО|ОАО|ЗАО|АО|ПАО|НКО|АНО|ГУП|МУП|ФГУП)\s+[А-ЯЁA-Z][А-ЯЁа-яёA-Za-z0-9\-]*(?:\s+[А-ЯЁA-Z0-9][А-ЯЁа-яёA-Za-z0-9\-]*){0,5}(?=[,;.\n(«]|именуем|в\s+лице|далее|\s+[а-яёa-z]|$)/g,
        'COMPANY');

      // ── Е. ИП с ФИО ─────────────────────────────────────────────────────────
      collect(matches, text,
        /(?:Индивидуальный\s+предприниматель|ИП)\s+[А-ЯЁ][а-яё]{1,25}\s+[А-ЯЁ][а-яё]{1,25}(?:\s+[А-ЯЁ][а-яё]{1,25})?/gi,
        'COMPANY');

      // ── З. «Именуемое в дальнейшем "..."» ───────────────────────────────────
      collect(matches, text,
        /именуем(?:ое|ый|ая)\s+(?:в\s+дальнейшем\s+)?[«"]([А-ЯЁа-яёA-Za-z][^»"\n]{1,60})[»"]/gi,
        'COMPANY',
        { valueGroupIdx: 1 });
    }

    if (isEn) {
      // ── Ж. Суффиксные формы: "Name Corp.", "Name Inc.", "Name Ltd." и т.п. ──
      collect(matches, text,
        /[A-Z][A-Za-z0-9\s&'\-]{1,60}?\s+(?:Corporation|Incorporated|Limited|Company|Partners|Associates|Group|Holdings|Enterprises|Solutions|Services|Technologies|Industries|International)\b/g,
        'COMPANY');

      // ── Ж2. Суффиксы-аббревиатуры (LLC, LLP, LP, PLC, PLLC, PC, GmbH и др.) ─
      collect(matches, text,
        /[A-Z][A-Za-z0-9\s&'\-]{1,60}?\s+(?:LLC|LLP|LP|PLLC|PC|PLC|GmbH|SE\b|AG\b|NV\b|BV\b|SA\b|SAS\b|SRL\b)(?=[,.\s\n;("']|$)/g,
        'COMPANY');

      // ── Ж2а. UAE Free Zone типы: FZ-LLC, FZ LLC, FZE, FZCO ──────────────────
      collect(matches, text,
        /[A-Z][A-Za-z0-9\s&'\-]{1,60}?\s+(?:FZ[-\s]LLC|FZE\b|FZCO\b|DMCC\b|DIFC\b)(?=[,.\s\n;("']|$)/g,
        'COMPANY');

      // ── Ж3. Префиксные аббревиатуры + имя в кавычках ────────────────────────
      collect(matches, text,
        /(?:LLC|Ltd\.?|Inc\.?|Corp\.?|GmbH|PLC)\s+"[^"\n]{1,60}"/g,
        'COMPANY');

      // ── Ж4. "hereinafter referred to as / known as / called «...»" ──────────
      collect(matches, text,
        /(?:hereinafter\s+(?:referred\s+to\s+as|called|known\s+as)|referred\s+to\s+as)\s+"([^"\n]{1,60})"/gi,
        'COMPANY',
        { valueGroupIdx: 1 });

      // ── Ж5. "the [Party / Client / Contractor / Vendor / Supplier]" по контексту
      collect(matches, text,
        /(?:between|party\s*(?:1|2|one|two|A|B)|client|contractor|employer|vendor|supplier|buyer|seller|licensor|licensee)[:\s]+("?[A-Z][A-Za-z0-9\s&'\-]{2,60}?(?:LLC|LLP|LP|Inc\.?|Corp\.?|Ltd\.?|PLC|GmbH)?)"?(?=[,;\n.]|$)/gi,
        'COMPANY',
        { valueGroupIdx: 1 });
    }
  }

  // ── 12. ФИО / Person Name ────────────────────────────────────────────────
  if (en('PERSON')) {
    if (isRu) {
      // Полное ФИО во всех падежах (отчество идентифицируется по суффиксам -овн/-евн/-ович/-евич)
      // \b не используется — в JS \b не работает с кириллицей (\w = ASCII only)
      collect(matches, text,
        /[А-ЯЁ][а-яё]{1,25}\s+[А-ЯЁ][а-яё]{1,25}\s+[А-ЯЁ][а-яё]+(?:овна|евна|овны|евны|овне|евне|овну|евну|овной|евной|ович|евич|овича|евича|овичу|евичу|овичем|евичем|овиче|евиче|ич(?![а-яё])|ична)(?![а-яё])/g,
        'PERSON');
      // ФИО заглавными буквами (нотариальный/договорной формат, все падежи)
      collect(matches, text,
        /[А-ЯЁ]{3,25}\s+[А-ЯЁ]{3,25}\s+[А-ЯЁ]+(?:ОВНА|ЕВНА|ОВНЫ|ЕВНЫ|ОВНЕ|ЕВНЕ|ОВНУ|ЕВНУ|ОВНОЙ|ЕВНОЙ|ОВИЧ|ЕВИЧ|ОВИЧА|ЕВИЧА|ОВИЧУ|ЕВИЧУ|ОВИЧЕМ|ЕВИЧЕМ|ОВИЧЕ|ЕВИЧЕ)(?![А-ЯЁа-яё])/g,
        'PERSON');
      // Фамилия + Инициалы
      collect(matches, text,
        /[А-ЯЁ][а-яё]{2,25}\s+[А-ЯЁ]\.[А-ЯЁ]\./g,
        'PERSON');
      // Инициалы + Фамилия
      collect(matches, text,
        /[А-ЯЁ]\.[А-ЯЁ]\.\s*[А-ЯЁ][а-яё]{2,25}/g,
        'PERSON');
    }

    if (isEn) {
      // Имена с обращением: Mr./Mrs./Ms./Dr./Prof. + First [Middle] Last
      collect(matches, text,
        /(?:Mr\.?|Mrs\.?|Ms\.?|Miss\b|Dr\.?|Prof\.?|Sir\b|Mx\.?)\s+[A-Z][a-z]{1,25}(?:\s+[A-Z][a-z]{1,25}){0,2}/g,
        'PERSON');

      // Имена по контексту договора (signed by / between / represented by и т.п.)
      collect(matches, text,
        /(?:signed\s+by|executed\s+by|represented\s+by|on\s+behalf\s+of|between|undersigned)[:\s,]+([A-Z][a-z]{2,25}(?:\s+[A-Z]\.)?(?:\s+[A-Z][a-z]{2,25}){1,2})(?=[,;\n.(]|$)/gi,
        'PERSON',
        { valueGroupIdx: 1 });

      // First Last в строках после "Name:", "Full Name:", "Employee:", "Client:"
      collect(matches, text,
        /(?:Full\s+)?Name[:\s]+([A-Z][a-z]{1,25}(?:\s+[A-Z][a-z]{1,25}){1,2})/gi,
        'PERSON',
        { valueGroupIdx: 1 });

      // Блок подписи: "For [ALL-CAPS COMPANY] [First Last]"
      // Компания матчится только как слова из заглавных букв (ALL-CAPS), имя — Title Case
      collect(matches, text,
        /(?:For|Signed\s+by)\s+(?:[A-Z][A-Z0-9]*\s+)+([A-Z][a-z]{2,25}\s+[A-Z][a-z]{2,25})(?=\s|$)/g,
        'PERSON',
        { valueGroupIdx: 1 });

      // First Last непосредственно перед должностью (Director, CEO, Manager…)
      collect(matches, text,
        /([A-Z][a-z]{2,25}\s+[A-Z][a-z]{2,25})\s+(?:Director|CEO|CFO|COO|CTO|President|Manager|Officer|Chairman|Secretary|Treasurer|Partner|Principal|Authorized\s+Signatory|Signatory|Representative)\b/g,
        'PERSON',
        { valueGroupIdx: 1 });
    }

    // Из базы знаний (блок реквизитов) — для обоих языков
    if (knowledgeBase && knowledgeBase.persons) {
      for (const person of knowledgeBase.persons) {
        if (person.length < 5) continue;
        const re = new RegExp(escRe(person), 'g');
        collect(matches, text, re, 'PERSON');
        // Уменьшённые формы (фамилия + инициалы) для русских ФИО
        const parts = person.split(/\s+/);
        if (parts.length === 3) {
          const shortForm = `${escRe(parts[0])}\\s+${escRe(parts[1][0])}\\.${escRe(parts[2][0])}\\.`;
          collect(matches, text, new RegExp(shortForm, 'g'), 'PERSON');
        }
      }
    }
  }

  // ── 13. Адреса / Address ─────────────────────────────────────────────────
  if (en('ADDRESS')) {
    if (isRu) {
      // Адрес с явным «г.» перед городом
      collect(matches, text,
        /(?:г(?:ород)?\.?\s+|г\.\s*)[А-ЯЁ][а-яёА-ЯЁ\s\-]{1,30}[,\s]+(?:ул(?:ица)?|пр(?:осп(?:ект)?)?|пер(?:еулок)?|бул(?:ьвар)?|пл(?:ощадь)?|ш(?:оссе)?|наб(?:ережная)?|тупик|пр-кт|б-р|ш-е)\.?\s+[^,\n]{2,60},?\s*д\.?\s*\d[^,\n]{0,20}/gi,
        'ADDRESS');
      // Индекс + регион (область/край/республика) + улица
      collect(matches, text,
        /\d{6},\s*[А-ЯЁ][а-яё\s\-]+(?:область|край|республика|АО)[^,\n]{0,10},[^,\n]{0,60},\s*(?:г\.|ул\.|д\.)[^,\n]{0,60}/gi,
        'ADDRESS');
      // Индекс + город (без «г.» и без региона) + улица + дом  — «125196, Москва, ул. Лесная, д. 7»
      collect(matches, text,
        /\d{6},\s*[А-ЯЁ][а-яёА-ЯЁ\-]{1,30},\s*(?:ул(?:ица)?|пр(?:осп(?:ект)?)?|пер(?:еулок)?|бул(?:ьвар)?|пл(?:ощадь)?|ш(?:оссе)?|наб(?:ережная)?|тупик)\.?\s+[^,\n]{2,40},?\s*д\.?\s*\d[^,\n]{0,20}/gi,
        'ADDRESS');
      // Бизнес-/торговый центр с этажом — «БЦ "Белые Сады", 11 этаж»
      collect(matches, text,
        /(?:БЦ|ТЦ|ДЦ|МФЦ|Бизнес-?центр|Торговый\s+центр)\s+(?:«[^»\n]{1,60}»|"[^"\n]{1,60}")[^,\n]{0,40}(?:,\s*\d{1,2}\s*этаж)?/gi,
        'ADDRESS');
    }

    if (isEn) {
      // Address / Адрес с лейблом — захватываем всё значение
      collect(matches, text,
        /(?:Address|Адрес)\s*[:\-]\s*([A-Za-z0-9][^\n]{5,200})/gi,
        'ADDRESS',
        { valueGroupIdx: 1 });

      // US-адрес: номер дома + улица + тип + (suite/apt) + город + штат + ZIP
      collect(matches, text,
        /\d{1,5}[a-zA-Z]?\s+[A-Z][a-zA-Z]{1,30}(?:\s+[A-Za-z]{1,30}){0,3}\s+(?:Street|Avenue|Boulevard|Drive|Road|Lane|Court|Way|Circle|Place|Highway|Parkway|Trail|Terrace|St|Ave|Blvd|Dr|Rd|Ln|Ct|Hwy|Pkwy)\.?(?:[,\s]+(?:Suite|Ste|Apt|Unit|Floor|Fl|#)\.?\s*[A-Za-z0-9]+)?[,\s]+[A-Z][a-zA-Z\s]{2,30}[,\s]+[A-Z]{2}\s+\d{5}(?:-\d{4})?/gi,
        'ADDRESS');

      // Международный адрес: номер + улица (с сокращением) + необязательный блок здания + ≥1 город/страна
      collect(matches, text,
        /\d{1,5}[a-zA-Z]?\s+[A-Z][a-zA-Z]{1,30}(?:\s+[A-Za-z]{1,30}){0,4}\s+(?:Street|Avenue|Boulevard|Drive|Road|Lane|Court|Way|Ave|St|Rd|Dr|Blvd|Ln)\.?(?:\s*,\s*(?:bldg\.?|building|office|fl\.?|floor|apt\.?|suite|ste\.?|unit)\.?\s*[\w\.]+)*(?:\s*,\s*[A-Za-z][A-Za-z\s\-]{1,40}){1,5}(?:\s*,\s*\d{4,10})?/gi,
        'ADDRESS');

      // UK-адрес: номер + улица + город + постиндекс (AB1 1AB)
      collect(matches, text,
        /\d{1,5}[a-zA-Z]?\s+[A-Z][a-zA-Z\s]{2,50}[,\s]+[A-Za-z\s]{2,40}[,\s]+[A-Z]{1,2}\d[A-Z\d]?\s+\d[A-Z]{2}/gi,
        'ADDRESS');

      // Только UK постиндекс в контексте адреса
      collect(matches, text,
        /(?:postcode|postal\s+code)[:\s]+([A-Z]{1,2}\d[A-Z\d]?\s+\d[A-Z]{2})/gi,
        'ADDRESS',
        { valueGroupIdx: 1 });

      // P.O. Box / P.B. (международный формат)
      collect(matches, text,
        /(?:P\.?\s*O\.?\s*Box|P\.?\s*B\.?)\s*[:\s#]*\d{1,10}(?:[,\s]+[A-Za-z][A-Za-z,\s\.]{2,80})?/gi,
        'ADDRESS');

      // Адрес с Floor / Ground Floor / Premises No. (UAE/UK/EU офисы)
      collect(matches, text,
        /[A-Za-z0-9]+,\s+(?:Ground\s+Floor|[1-9]\d*(?:st|nd|rd|th)?\s+Floor|Basement|Mezzanine)(?:,\s+Premises\s+(?:No\.?|#)?\s*[A-Za-z0-9\-]+)?(?:,\s+[A-Za-z][A-Za-z0-9\s]{2,50}){1,5}/gi,
        'ADDRESS');

      // Улица без номера + город/страна (например: Tecom street, Dubai, ..., UAE)
      collect(matches, text,
        /[A-Z][a-zA-Z]{2,40}\s+(?:street|avenue|road|lane|boulevard|drive|way)\s*,\s*[A-Za-z][A-Za-z\s]{1,40}(?:,\s*[A-Za-z0-9][A-Za-z0-9\s\.]{1,60}){1,4}/gi,
        'ADDRESS');
    }
  }

  // ── 14. Номер договора (по умолчанию выключено) ──────────────────────────
  if (en('CONTRACT')) {
    collect(matches, text,
      /№\s*[А-ЯЁа-яёA-Za-z0-9][А-ЯЁа-яёA-Za-z0-9\/\-\.]{1,30}/g,
      'CONTRACT');
    collect(matches, text,
      /(?:договор|контракт|соглашение)\s+(?:от\s+)?№?\s*[А-ЯЁа-яёA-Za-z0-9][А-ЯЁа-яёA-Za-z0-9\/\-\.]{1,30}/gi,
      'CONTRACT');
  }

  // ── 15. Суммы (по умолчанию выключено) ───────────────────────────────────
  if (en('AMOUNT')) {
    collect(matches, text,
      /\d[\d\s]{0,15}(?:[.,]\d{2})?\s*(?:руб(?:лей|ля|ль)?\.?|р\.(?!\/[сc])|₽|тысяч(?:и|а)?(?:\s+рублей)?|млн\.?(?:\s+руб\.?)?|USD|EUR|€|\$)/gi,
      'AMOUNT');
  }

  return resolveOverlaps(matches);
}

// ---------------------------------------------------------------------------
// Пользовательские категории
// ---------------------------------------------------------------------------

/**
 * Ищет сущности по пользовательским категориям (regex из настроек).
 * @param {string} text
 * @param {Array<{key,pattern,flags}>} customCategories
 * @param {Set<string>} enabledCategories
 * @returns {Array<{start,end,category,value}>}
 */
function findCustomEntities(text, customCategories, enabledCategories) {
  if (!customCategories || customCategories.length === 0) return [];
  const matches = [];
  for (const cat of customCategories) {
    if (!enabledCategories.has(cat.key) || !cat.pattern) continue;
    let regex;
    try {
      regex = new RegExp(cat.pattern, cat.flags || 'gi');
    } catch (_) {
      continue; // невалидная регулярка — пропускаем
    }
    collect(matches, text, regex, cat.key);
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Разрешение пересечений
// ---------------------------------------------------------------------------

/**
 * Из перекрывающихся матчей оставляем:
 * 1. Раньше начинающийся
 * 2. При одинаковом start — длиннее
 */
function resolveOverlaps(matches) {
  matches.sort((a, b) =>
    a.start !== b.start ? a.start - b.start : (b.end - b.start) - (a.end - a.start)
  );

  const result = [];
  let lastEnd = -1;

  for (const m of matches) {
    if (m.start >= lastEnd) {
      result.push(m);
      lastEnd = m.end;
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Эвристика блока реквизитов
// ---------------------------------------------------------------------------

/**
 * Находит блок «Реквизиты сторон» в конце документа (русский и английский).
 * Возвращает {text, offset} — подстроку fullText и смещение её начала.
 */
function detectRequisitesBlock(fullText) {
  const patterns = [
    // Русские
    /реквизиты\s+сторон/i,
    /банковские\s+реквизиты/i,
    /подписи\s+сторон/i,
    /юридические\s+адреса\s+сторон/i,
    /адреса[,\s]+реквизиты/i,
    // Английские
    /signatures?\s+of\s+(?:the\s+)?parties/i,
    /party\s+(?:details|information)/i,
    /bank(?:ing)?\s+details/i,
    /contact\s+(?:details|information)/i,
    /(?:in\s+witness\s+whereof|executed\s+by\s+the\s+parties)/i,
    /signature\s+page/i,
  ];

  for (const pat of patterns) {
    const idx = fullText.search(pat);
    if (idx !== -1) {
      return { text: fullText.slice(idx), offset: idx };
    }
  }

  // Fallback: последние 25% текста
  const start = Math.max(0, Math.floor(fullText.length * 0.75));
  return { text: fullText.slice(start), offset: start };
}

/**
 * Извлекает «базу знаний» о сторонах из блока реквизитов (RU + EN).
 * @param {string} requisitesText
 * @param {string} [language] - 'ru' | 'en' | 'both'
 * @returns {{persons: string[], companies: string[]}}
 */
function buildKnowledgeBase(requisitesText, language = 'ru') {
  const persons   = [];
  const companies = [];

  // Компании
  const companyMatches = findEntities(requisitesText, new Set(['COMPANY']), null, language);
  for (const m of companyMatches) companies.push(m.value);

  if (language === 'ru' || language === 'both') {
    // Русские персоны (полные ФИО с отчеством)
    const personFull = /[А-ЯЁ][а-яё]{1,25}\s+[А-ЯЁ][а-яё]{1,25}\s+[А-ЯЁ][а-яё]{1,25}(?:ович|евич|овна|евна|ич\b|ична)/g;
    let m;
    while ((m = personFull.exec(requisitesText)) !== null) {
      persons.push(m[0]);
    }
  }

  if (language === 'en' || language === 'both') {
    let m;

    // Английские персоны с обращением (Mr./Dr./Prof. и т.п.)
    const personEn = /(?:Mr\.?|Mrs\.?|Ms\.?|Miss\b|Dr\.?|Prof\.?)\s+[A-Z][a-z]{1,25}(?:\s+[A-Z][a-z]{1,25}){0,2}/g;
    while ((m = personEn.exec(requisitesText)) !== null) {
      persons.push(m[0]);
    }

    // Name: First Last
    const nameLabel = /(?:Full\s+)?Name[:\s]+([A-Z][a-z]{1,25}(?:\s+[A-Z][a-z]{1,25}){1,2})/gi;
    while ((m = nameLabel.exec(requisitesText)) !== null) {
      persons.push(m[1]);
    }

    // Имена из блока подписей: между строкой _____ и «Title:»
    // Параграфы объединяются без пробелов → «SiddikovaAleksei», сплитуем по camelCase
    // Нежадный {0,300}? — берём до ПЕРВОГО «Title:», иначе захватим роли тоже
    const sigBlock = /_{5,}([\s\S]{0,300}?)Title:/gi;
    while ((m = sigBlock.exec(requisitesText)) !== null) {
      const sigText = m[1].replace(/([a-z])([A-Z])/g, '$1 $2');
      const nameMatches = sigText.match(/[A-Z][a-z]{2,25}\s+[A-Z][a-z]{2,25}/g);
      if (nameMatches) nameMatches.forEach(n => persons.push(n.trim()));
    }

    // «represented by / acting as» без Title → имя до запятой / скобки
    const repBy = /(?:represented\s+by|acting\s+(?:as|through)|in\s+the\s+person\s+of)[:\s,]+([A-Z][a-z]{2,25}(?:\s+[A-Z][a-z]{2,25}){1,2})(?=[,;(\n]|$)/gi;
    while ((m = repBy.exec(requisitesText)) !== null) {
      persons.push(m[1]);
    }
  }

  return { persons: [...new Set(persons)], companies: [...new Set(companies)] };
}
