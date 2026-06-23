/**
 * processor.js — Web Worker
 * Выполняет тяжёлую обработку вне UI-потока.
 *
 * Протокол сообщений:
 *   popup → worker:  { type:'PARSE', buffer, filename, options:{enabledCategories} }
 *   popup → worker:  { type:'APPLY', entities, mode, buffer, filename, exportMapping }
 *
 *   worker → popup:  { type:'PROGRESS', percent, message }
 *   worker → popup:  { type:'ENTITIES', entities, stats }
 *   worker → popup:  { type:'RESULT', buffer, mapping, filename }
 *   worker → popup:  { type:'ERROR', message }
 */
'use strict';

// Загружаем зависимости относительно расположения воркера (worker/)
importScripts(
  '../vendor/jszip.min.js',
  '../lib/validators.js',
  '../lib/entity-finder.js',
  '../lib/replacer.js',
  '../lib/docx-parser.js',
  '../lib/llm-enhancer.js'
);

// ---------------------------------------------------------------------------
// Обработчик сообщений
// ---------------------------------------------------------------------------

self.onmessage = async (e) => {
  const { type } = e.data;

  try {
    if (type === 'PARSE') {
      await handleParse(e.data);
    } else if (type === 'APPLY') {
      await handleApply(e.data);
    } else if (type === 'MARKUP') {
      await handleMarkup(e.data);
    }
  } catch (err) {
    self.postMessage({ type: 'ERROR', message: err.message || String(err) });
  }
};

// ---------------------------------------------------------------------------
// PARSE: парсинг .docx и поиск сущностей
// ---------------------------------------------------------------------------

async function handleParse({ buffer, filename, options }) {
  progress(5, 'Открываем файл…');

  const { zip, parts } = await parseDocx(buffer);
  progress(30, 'Анализируем структуру документа…');

  // Включённые категории
  const enabledCategories = new Set(options.enabledCategories || Object.keys(CATEGORIES));
  const language = options.language || 'ru';
  const exclusionSet = new Set((options.exclusionWords || []).map(w => w.trim().toLowerCase()).filter(Boolean));
  const customCats = options.customCategories || [];
  const llmEnabled   = options.llmEnabled || false;
  const llmServerUrl = options.llmServerUrl || '';
  const llmModel     = options.llmModel || '';

  // Регистрируем пользовательские категории в CATEGORIES (нужно для Replacer)
  for (const cat of customCats) {
    CATEGORIES[cat.key] = {
      label:       cat.label,
      placeholder: cat.placeholder || cat.label.toUpperCase().slice(0, 10),
      color:       cat.color || '#8B5CF6',
      defaultOn:   true,
    };
  }

  // Получаем все параграфы
  const allParas = getAllParagraphs(parts);
  const fullDocText = getFullDocumentText(parts);

  progress(40, 'Ищем блок реквизитов…');

  // Строим базу знаний из блока реквизитов
  const { text: reqText } = detectRequisitesBlock(fullDocText);
  const knowledgeBase = buildKnowledgeBase(reqText, language);

  const langLabel = language === 'en' ? 'EN' : language === 'both' ? 'RU+EN' : 'RU';
  progress(50, `[${langLabel}] Найдено ${knowledgeBase.persons.length} персон, ${knowledgeBase.companies.length} компаний в реквизитах`);

  const entities = [];
  let entityId = 0;

  const total = allParas.length;

  // Когда LLM включена — оставляем место под её фазу (regex до 60%), иначе regex до 90%
  const llmActive = llmEnabled && llmServerUrl && llmModel;
  const regexSpan = llmActive ? 5 : 35;

  progress(55, 'Ищем сущности…');

  for (let i = 0; i < allParas.length; i++) {
    const para = allParas[i];
    if (!para.virtualText.trim()) continue;

    const builtinFound = findEntities(para.virtualText, enabledCategories, knowledgeBase, language);
    const customFound  = customCats.length > 0
      ? findCustomEntities(para.virtualText, customCats, enabledCategories)
      : [];
    const found = customFound.length > 0
      ? resolveOverlaps([...builtinFound, ...customFound])
      : builtinFound;

    for (const match of found) {
      if (exclusionSet.has(match.value.trim().toLowerCase())) continue;
      entities.push({
        id:              String(++entityId),
        partName:        para.partName,
        paraIdx:         para.paraIdx,
        paraText:        para.virtualText,
        start:           match.start,
        end:             match.end,
        category:        match.category,
        value:           match.value,
        replacementText: '',
        enabled:         true,
      });
    }

    if (i % 20 === 0) {
      const pct = 55 + Math.round((i / total) * regexSpan);
      progress(pct, `Обработано параграфов: ${i + 1} / ${total}`);
    }
  }

  // ── Фаза 2: дополнение через LLM (опционально) ────────────────────────
  if (llmActive) {
    progress(61, 'LLM: подключаемся к серверу…');

    const health = await llmHealthCheck(llmServerUrl);
    if (health.ok) {
      progress(63, 'LLM: анализируем документ…');

      const llmResult = await llmEnhanceEntities(
        llmServerUrl,
        llmModel,
        language,
        allParas,
        entities,
        enabledCategories,
        function (pct, msg) {
          progress(63 + Math.round(pct * 0.30), msg);
        }
      );

      // Фильтруем исключения и добавляем к сущностям
      for (const llmEnt of llmResult.entities) {
        if (exclusionSet.has(llmEnt.value.trim().toLowerCase())) continue;
        llmEnt.id = String(++entityId);
        entities.push(llmEnt);
      }

      let llmMsg = `LLM: найдено дополнительно ${llmResult.entities.length} сущностей`;
      if (llmResult.errors > 0) llmMsg += ` (ошибок: ${llmResult.errors})`;
      progress(95, llmMsg);
    } else {
      progress(95, 'LLM-сервер недоступен — используем только regex');
    }

    // После объединения переупорядочиваем по позиции в документе и пере-нумеруем
    entities.sort(function (a, b) {
      if (a.partName !== b.partName) return a.partName < b.partName ? -1 : 1;
      if (a.paraIdx !== b.paraIdx) return a.paraIdx - b.paraIdx;
      return a.start - b.start;
    });
    for (let i = 0; i < entities.length; i++) entities[i].id = String(i + 1);
  }

  // Предвычисляем плейсхолдеры (placeholder всегда для превью; при APPLY используем режим пользователя)
  const previewReplacer = new Replacer('placeholder');
  previewReplacer.precompute(entities);

  // Статистика
  const stats = { total: entities.length, byCategory: {} };
  for (const e of entities) {
    stats.byCategory[e.category] = (stats.byCategory[e.category] || 0) + 1;
  }

  progress(100, 'Готово');

  self.postMessage({ type: 'ENTITIES', entities, stats });
}

// ---------------------------------------------------------------------------
// APPLY: применение замен и сборка результирующего .docx
// ---------------------------------------------------------------------------

async function handleApply({ entities, mode, buffer, filename, exportMapping }) {
  progress(5, 'Открываем файл для обработки…');

  const { zip, parts } = await parseDocx(buffer);
  progress(20, 'Применяем замены…');

  // Если пользователь изменил режим замены — пересчитываем replacementText
  // (entities.replacementText уже содержит то, что ввёл/принял пользователь)
  // При режиме mask/delete переопределяем replacementText
  if (mode !== 'placeholder') {
    const r = new Replacer(mode);
    for (const entity of entities) {
      if (entity.enabled) {
        entity.replacementText = r.getReplacement(entity.value, entity.category);
      }
    }
  }

  progress(40, 'Пересобираем параграфы…');
  await applyEntityReplacements(zip, parts, entities);

  progress(80, 'Упаковываем файл…');
  const resultBuffer = await serializeDocx(zip);

  // Маппинг
  let mapping = null;
  if (exportMapping) {
    mapping = {};
    for (const e of entities) {
      if (e.enabled && e.replacementText && mode === 'placeholder') {
        mapping[e.replacementText] = e.value;
      }
    }
  }

  const resultFilename = filename.replace(/\.docx$/i, '_anonymized.docx');

  progress(100, 'Готово');

  self.postMessage({ type: 'RESULT', buffer: resultBuffer, mapping, filename: resultFilename });
}

// ---------------------------------------------------------------------------
// MARKUP: скачать исходный файл с пометками [КАТЕГОРИЯ: текст]
// ---------------------------------------------------------------------------

async function handleMarkup({ entities, buffer, filename }) {
  progress(5, 'Открываем файл для разметки…');
  const { zip, parts } = await parseDocx(buffer);
  progress(30, 'Добавляем разметку…');

  const markupEntities = entities
    .filter(e => e.enabled !== false)
    .map(e => ({
      ...e,
      replacementText: `⟪${(CATEGORIES[e.category] || {}).placeholder || e.category}: ${e.value}⟫`,
    }));

  // Светло-зелёная подсветка размеченных фрагментов
  await applyMarkupWithHighlights(zip, parts, markupEntities, '90EE90');
  progress(80, 'Упаковываем файл…');
  const resultBuffer = await serializeDocx(zip);
  const resultFilename = filename.replace(/\.docx$/i, '_marked.docx');
  progress(100, 'Готово');
  self.postMessage({ type: 'RESULT', buffer: resultBuffer, mapping: null, filename: resultFilename });
}

// ---------------------------------------------------------------------------
// Вспомогательные
// ---------------------------------------------------------------------------

function progress(percent, message) {
  self.postMessage({ type: 'PROGRESS', percent, message });
}
