/**
 * llm-enhancer.js
 * Дополняет regex-поиск сущностей с помощью локально размещённой LLM (Ollama).
 * Все запросы остаются внутри сети — данные не покидают периметр / VPN.
 *
 * Зависит от: entity-finder.js (должна быть доступна функция resolveOverlaps).
 */
'use strict';

const LLM_VALID_CATEGORIES = [
  'PERSON', 'COMPANY', 'INN', 'KPP', 'OGRN', 'BIK', 'ACCOUNT',
  'SSN', 'TAXID', 'SWIFT', 'IBAN', 'EMAIL', 'PHONE', 'URL',
  'ADDRESS', 'CONTRACT', 'AMOUNT',
];

// ---------------------------------------------------------------------------
// Системный промпт (зависит от языка документа)
// ---------------------------------------------------------------------------

const LLM_SYSTEM_PROMPT_RU = `Ты — ассистент по анонимизации юридических документов. Найди в тексте ВСЕ персональные данные (ПДн) и конфиденциальные сущности. Документ может содержать текст на русском и английском языках.

Верни JSON-массив объектов с полями:
- "text": точный фрагмент из входного текста (должен совпадать ДОСЛОВНО, включая регистр и пунктуацию)
- "category": одна из категорий: PERSON, COMPANY, INN, KPP, OGRN, BIK, ACCOUNT, SSN, TAXID, SWIFT, IBAN, EMAIL, PHONE, URL, ADDRESS, CONTRACT, AMOUNT

Категории:
- PERSON — ФИО физических лиц (минимум имя и фамилия), не отдельные слова и не должности/роли
- COMPANY — наименования организаций / юрлиц (ООО, АО, ПАО, ИП, LLC, Ltd и т.п.)
- INN — ИНН (10 или 12 цифр)
- KPP — КПП (9 цифр)
- OGRN — ОГРН / ОГРНИП (13 или 15 цифр)
- BIK — БИК банка (9 цифр)
- ACCOUNT — расчётные и корреспондентские счета (20 цифр)
- SSN — номер социального страхования США
- TAXID — налоговый номер / EIN
- SWIFT — SWIFT / BIC код банка
- IBAN — номер счёта IBAN
- EMAIL — адреса электронной почты
- PHONE — номера телефонов
- URL — веб-адреса, сайты
- ADDRESS — почтовые адреса, индексы
- CONTRACT — номера договоров
- AMOUNT — денежные суммы

Правила:
- Включай только текст, который встречается во входных данных ДОСЛОВНО
- Не включай даты, общие юридические термины и заголовки разделов
- Верни ТОЛЬКО валидный JSON-массив, без каких-либо пояснений

Если сущностей не найдено, верни: []`;

const LLM_SYSTEM_PROMPT_EN = `You are a legal document anonymization assistant. Identify all personally identifiable information (PII) and sensitive entities in the provided text.

Return a JSON array of objects with:
- "text": the exact verbatim text from the input (must match exactly)
- "category": one of PERSON, COMPANY, INN, KPP, OGRN, BIK, ACCOUNT, SSN, TAXID, SWIFT, IBAN, EMAIL, PHONE, URL, ADDRESS, CONTRACT, AMOUNT

Rules:
- Only include text that appears verbatim in the input
- PERSON: full names (first + last at minimum), not single names or generic titles/roles
- COMPANY: company/organisation names (LLC, Ltd, Inc, ООО, АО, etc.)
- INN/KPP/OGRN/BIK/ACCOUNT: Russian company and bank identifiers (10–20 digit codes)
- ADDRESS: physical addresses, P.O. boxes, postcodes
- Do not include dates, generic legal terms, or section headings
- Return ONLY a valid JSON array, no commentary

If no entities found, return: []`;

/** Возвращает системный промпт под язык документа. */
function llmBuildSystemPrompt(language) {
  return language === 'en' ? LLM_SYSTEM_PROMPT_EN : LLM_SYSTEM_PROMPT_RU;
}

// ---------------------------------------------------------------------------
// Валидация URL
// ---------------------------------------------------------------------------

function llmValidateUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function llmBaseUrl(url) {
  return url.replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// Проверка доступности сервера
// ---------------------------------------------------------------------------

/**
 * Проверяет доступность LLM-сервера и возвращает список моделей.
 * @param {string} serverUrl
 * @returns {Promise<{ok: boolean, models: string[], error: string}>}
 */
async function llmHealthCheck(serverUrl) {
  if (!llmValidateUrl(serverUrl)) {
    return { ok: false, models: [], error: 'Некорректный URL' };
  }
  try {
    const resp = await fetch(`${llmBaseUrl(serverUrl)}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return { ok: false, models: [], error: `Сервер вернул ${resp.status}` };
    const data = await resp.json();
    const models = (data.models || []).map(m => m.name || m.model).filter(Boolean);
    return { ok: true, models, error: '' };
  } catch (err) {
    return { ok: false, models: [], error: err.message || 'Не удалось подключиться' };
  }
}

// ---------------------------------------------------------------------------
// Поиск сущностей LLM в одном фрагменте текста
// ---------------------------------------------------------------------------

/**
 * Отправляет фрагмент текста в LLM и возвращает найденные сущности.
 * @param {string}      serverUrl - базовый URL сервера Ollama
 * @param {string}      model     - имя модели (напр. 'llama3.1:8b')
 * @param {string}      language  - язык документа ('ru' | 'en' | 'both')
 * @param {string}      text      - текст для анализа
 * @param {Array}       existing  - сущности, уже найденные regex [{value, category}]
 * @param {AbortSignal} [signal]  - необязательный сигнал отмены
 * @returns {Promise<{entities: Array, error: string}>}
 */
async function llmDetectEntities(serverUrl, model, language, text, existing, signal) {
  const isEn = language === 'en';
  let userMsg = isEn
    ? `Identify all PII entities in this text:\n\n${text}`
    : `Найди все ПДн (персональные данные) в этом тексте:\n\n${text}`;

  if (existing.length > 0) {
    userMsg += isEn
      ? '\n\nAlready found by automated rules (verify these and find any the rules missed):\n'
      : '\n\nУже найдено автоматическими правилами (проверь их и найди пропущенное):\n';
    const seen = new Set();
    for (const e of existing) {
      const key = `${e.value}::${e.category}`;
      if (seen.has(key)) continue;
      seen.add(key);
      userMsg += `- "${e.value}" (${e.category})\n`;
    }
  }

  // Объединяем внешний сигнал отмены с таймаутом запроса
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 60000);
  if (signal) {
    signal.addEventListener('abort', () => controller.abort());
  }

  let resp;
  try {
    resp = await fetch(`${llmBaseUrl(serverUrl)}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: llmBuildSystemPrompt(language) },
          { role: 'user',   content: userMsg },
        ],
        stream: false,
        options: { temperature: 0.1 },
      }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeoutId);
    if (signal && signal.aborted) return { entities: [], error: 'cancelled' };
    return { entities: [], error: err.message || 'ошибка запроса' };
  }

  clearTimeout(timeoutId);

  if (!resp.ok) return { entities: [], error: `HTTP ${resp.status}` };

  let data;
  try { data = await resp.json(); } catch { return { entities: [], error: 'некорректный JSON в ответе' }; }

  const content = data?.message?.content || '';
  return { entities: llmParseResponse(content, text), error: '' };
}

// ---------------------------------------------------------------------------
// Разбор ответа модели
// ---------------------------------------------------------------------------

/**
 * Извлекает объекты сущностей из текстового ответа LLM.
 * Обрабатывает markdown-блоки кода, лишний текст вокруг JSON и т.п.
 */
function llmParseResponse(content, sourceText) {
  let jsonStr = content.trim();

  // Убираем markdown-ограждения ```
  const fenced = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) jsonStr = fenced[1].trim();

  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    // Пытаемся выделить подстроку с JSON-массивом
    const m = jsonStr.match(/\[[\s\S]*\]/);
    if (!m) return [];
    try { parsed = JSON.parse(m[0]); } catch { return []; }
  }

  if (!Array.isArray(parsed)) return [];

  const results = [];
  const seen = new Set();   // дедуп по "start::end::category"

  for (const item of parsed) {
    if (!item || typeof item.text !== 'string' || typeof item.category !== 'string') continue;
    if (!LLM_VALID_CATEGORIES.includes(item.category)) continue;

    // Находим каждое вхождение в исходном тексте
    let pos = 0;
    while (true) {
      const idx = sourceText.indexOf(item.text, pos);
      if (idx === -1) break;

      const key = `${idx}::${idx + item.text.length}::${item.category}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          start:    idx,
          end:      idx + item.text.length,
          category: item.category,
          value:    item.text,
        });
      }
      pos = idx + item.text.length;
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Основной конвейер дополнения
// ---------------------------------------------------------------------------

/**
 * Прогоняет поиск сущностей через LLM по всем параграфам, затем объединяет
 * с результатами regex. Параграфы группируются в чанки (~1500 символов),
 * чтобы у модели было достаточно контекста без чрезмерного размера промпта.
 *
 * @param {string}      serverUrl         - базовый URL Ollama
 * @param {string}      model             - имя модели
 * @param {string}      language          - язык документа ('ru' | 'en' | 'both')
 * @param {Array}       allParas          - [{virtualText, partName, paraIdx}, ...]
 * @param {Array}       regexEntities     - сущности из regex-прохода
 * @param {Set}         enabledCategories
 * @param {Function}    progressCb        - function(percent, message)
 * @param {AbortSignal} [signal]          - необязательный сигнал отмены
 * @returns {Promise<{entities: Array, errors: number}>}
 */
async function llmEnhanceEntities(serverUrl, model, language, allParas, regexEntities, enabledCategories, progressCb, signal) {
  if (!llmValidateUrl(serverUrl)) return { entities: [], errors: 0 };

  // Индексируем regex-сущности по ключу параграфа для быстрого поиска
  const regexByPara = Object.create(null);
  for (const e of regexEntities) {
    const k = `${e.partName}::${e.paraIdx}`;
    if (!regexByPara[k]) regexByPara[k] = [];
    regexByPara[k].push(e);
  }

  // Группируем подряд идущие параграфы в чанки до ~1500 символов
  const chunks = [];
  let cur = { text: '', paras: [], offsets: [] };

  for (const para of allParas) {
    const t = para.virtualText;
    if (!t || t.trim().length < 5) continue;

    if (cur.text.length > 0 && cur.text.length + t.length > 1500) {
      chunks.push(cur);
      cur = { text: '', paras: [], offsets: [] };
    }

    const offset = cur.text.length > 0 ? cur.text.length + 1 : 0;
    if (cur.text.length > 0) cur.text += '\n';
    cur.text += t;
    cur.paras.push(para);
    cur.offsets.push(offset);
  }
  if (cur.text.length > 0) chunks.push(cur);

  if (chunks.length === 0) return { entities: [], errors: 0 };

  let additional = [];
  let errorCount = 0;

  for (let ci = 0; ci < chunks.length; ci++) {
    // Проверка отмены
    if (signal && signal.aborted) break;

    const chunk = chunks[ci];

    // Собираем regex-сущности для параграфов этого чанка
    const chunkExisting = [];
    for (const cpara of chunk.paras) {
      const ck = `${cpara.partName}::${cpara.paraIdx}`;
      if (regexByPara[ck]) {
        for (const re of regexByPara[ck]) chunkExisting.push(re);
      }
    }

    const result = await llmDetectEntities(serverUrl, model, language, chunk.text, chunkExisting, signal);
    if (result.error) {
      errorCount++;
      if (result.error === 'cancelled') break;
    }

    // Сопоставляем каждую найденную LLM-сущность с её параграфом
    for (const found of result.entities) {
      if (!enabledCategories.has(found.category)) continue;

      for (let mpi = 0; mpi < chunk.paras.length; mpi++) {
        const mpara     = chunk.paras[mpi];
        const paraStart = chunk.offsets[mpi];
        const paraEnd   = paraStart + mpara.virtualText.length;

        if (found.start >= paraStart && found.end <= paraEnd) {
          const adjStart = found.start - paraStart;
          const adjEnd   = found.end - paraStart;

          // Пропускаем, если пересекается с существующей regex-сущностью в этом параграфе
          const mk = `${mpara.partName}::${mpara.paraIdx}`;
          const existing = regexByPara[mk] || [];
          const overlaps = existing.some(e => !(adjEnd <= e.start || adjStart >= e.end));

          if (!overlaps) {
            additional.push({
              partName:        mpara.partName,
              paraIdx:         mpara.paraIdx,
              paraText:        mpara.virtualText,
              start:           adjStart,
              end:             adjEnd,
              category:        found.category,
              value:           found.value,
              replacementText: '',
              enabled:         true,
            });
          }
          break;
        }
      }
    }

    if (progressCb) {
      const pct = Math.round(((ci + 1) / chunks.length) * 100);
      let msg = `Анализ LLM: фрагмент ${ci + 1} / ${chunks.length}`;
      if (errorCount > 0) msg += ` (ошибок: ${errorCount})`;
      progressCb(pct, msg);
    }
  }

  // Разрешаем пересечения среди LLM-сущностей внутри каждого параграфа
  if (additional.length > 1) {
    const byPara = Object.create(null);
    for (const ent of additional) {
      const ak = `${ent.partName}::${ent.paraIdx}`;
      if (!byPara[ak]) byPara[ak] = [];
      byPara[ak].push(ent);
    }
    additional = [];
    for (const key of Object.keys(byPara)) {
      let paraEnts = byPara[key];
      if (paraEnts.length > 1) {
        paraEnts = resolveOverlaps(paraEnts);
      }
      for (const pe of paraEnts) additional.push(pe);
    }
  }

  return { entities: additional, errors: errorCount };
}
