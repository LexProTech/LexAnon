/**
 * background.js — Service Worker расширения.
 * Принимает файлы от content.js через chrome.runtime.connect,
 * обрабатывает локально и возвращает результат.
 *
 * Работает вне CSP страниц — именно поэтому здесь, а не в Web Worker
 * из контент-скрипта (ChatGPT, Claude и другие сайты блокируют
 * chrome-extension:// как источник воркера).
 *
 * Бинарные данные передаются как base64-строки, потому что
 * chrome.runtime port.postMessage не гарантирует корректную
 * структурную копию TypedArray через границы процессов.
 */
'use strict';

importScripts(
  'vendor/jszip.min.js',
  'lib/validators.js',
  'lib/entity-finder.js',
  'lib/replacer.js',
  'lib/docx-parser.js',
  'lib/llm-enhancer.js'
);

// ─── Base64 ↔ Uint8Array ──────────────────────────────────────────────────────
function base64ToUint8(b64) {
  const binary = atob(b64);
  const uint8  = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    uint8[i] = binary.charCodeAt(i);
  }
  return uint8;
}

function uint8ToBase64(uint8) {
  let binary = '';
  const len = uint8.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(uint8[i]);
  }
  return btoa(binary);
}

// ─── Постоянное соединение с content.js ───────────────────────────────────────
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'docx-processor') return;

  port.onMessage.addListener(async (msg) => {
    try {
      if (msg.type === 'PARSE') {
        await handleParse(msg, port);
      } else if (msg.type === 'APPLY') {
        await handleApply(msg, port);
      }
    } catch (err) {
      safeSend(port, { type: 'ERROR', message: err.message || String(err) });
    }
  });
});

// ─── PARSE ────────────────────────────────────────────────────────────────────
async function handleParse({ data, filename, options }, port) {
  prog(port, 5, 'Открываем файл…');

  const uint8 = base64ToUint8(data);
  const { zip, parts } = await parseDocx(uint8);
  prog(port, 30, 'Анализируем структуру…');

  const enabledCategories = new Set(
    options.enabledCategories || Object.keys(CATEGORIES)
  );
  const language     = options.language || 'ru';
  const llmEnabled   = options.llmEnabled || false;
  const llmServerUrl = options.llmServerUrl || '';
  const llmModel     = options.llmModel || '';

  const allParas   = getAllParagraphs(parts);
  const fullText   = getFullDocumentText(parts);

  prog(port, 40, 'Ищем блок реквизитов…');
  const { text: reqText } = detectRequisitesBlock(fullText);
  const kb = buildKnowledgeBase(reqText);

  prog(port, 50, `Реквизиты: ${kb.persons.length} персон, ${kb.companies.length} компаний`);

  const entities = [];
  let entityId   = 0;
  const total    = allParas.length;

  // Когда LLM включена — оставляем место под её фазу (regex до 60%), иначе regex до 90%
  const llmActive = llmEnabled && llmServerUrl && llmModel;
  const regexSpan = llmActive ? 5 : 35;

  for (let i = 0; i < total; i++) {
    const para = allParas[i];
    if (!para.virtualText.trim()) continue;

    for (const match of findEntities(para.virtualText, enabledCategories, kb)) {
      entities.push({
        id:              String(++entityId),
        partName:        para.partName,
        paraIdx:         para.paraIdx,
        start:           match.start,
        end:             match.end,
        category:        match.category,
        value:           match.value,
        replacementText: '',
        enabled:         true,
      });
    }

    if (i % 30 === 0) {
      prog(port, 55 + Math.round((i / total) * regexSpan), `Параграфов: ${i + 1} / ${total}`);
    }
  }

  // ── Фаза 2: дополнение через LLM (опционально) ────────────────────────
  if (llmActive) {
    prog(port, 61, 'LLM: подключаемся…');

    const health = await llmHealthCheck(llmServerUrl);
    if (health.ok) {
      prog(port, 63, 'LLM: анализируем документ…');

      const llmResult = await llmEnhanceEntities(
        llmServerUrl,
        llmModel,
        language,
        allParas,
        entities,
        enabledCategories,
        function (pct, msg) {
          prog(port, 63 + Math.round(pct * 0.30), msg);
        }
      );

      for (const llmEnt of llmResult.entities) {
        llmEnt.id = String(++entityId);
        entities.push(llmEnt);
      }

      let llmMsg = `LLM: найдено дополнительно ${llmResult.entities.length} сущностей`;
      if (llmResult.errors > 0) llmMsg += ` (ошибок: ${llmResult.errors})`;
      prog(port, 95, llmMsg);
    } else {
      prog(port, 95, 'LLM-сервер недоступен — используем только regex');
    }

    // После объединения переупорядочиваем по позиции в документе и пере-нумеруем
    entities.sort(function (a, b) {
      if (a.partName !== b.partName) return a.partName < b.partName ? -1 : 1;
      if (a.paraIdx !== b.paraIdx) return a.paraIdx - b.paraIdx;
      return a.start - b.start;
    });
    for (let i = 0; i < entities.length; i++) entities[i].id = String(i + 1);
  }

  const r = new Replacer('placeholder');
  r.precompute(entities);

  const stats = { total: entities.length, byCategory: {} };
  for (const e of entities) {
    stats.byCategory[e.category] = (stats.byCategory[e.category] || 0) + 1;
  }

  prog(port, 100, 'Анализ завершён');
  safeSend(port, { type: 'ENTITIES', entities, stats });
}

// ─── APPLY ────────────────────────────────────────────────────────────────────
async function handleApply({ entities, mode, data, filename, exportMapping }, port) {
  prog(port, 5, 'Открываем файл…');

  const uint8 = base64ToUint8(data);
  const { zip, parts } = await parseDocx(uint8);

  prog(port, 20, 'Применяем замены…');

  if (mode !== 'placeholder') {
    const r = new Replacer(mode);
    for (const e of entities) {
      if (e.enabled) e.replacementText = r.getReplacement(e.value, e.category);
    }
  }

  prog(port, 50, 'Пересобираем параграфы…');
  await applyEntityReplacements(zip, parts, entities);

  prog(port, 80, 'Упаковываем…');
  const resultBuffer = await serializeDocx(zip);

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
  prog(port, 100, 'Готово');
  safeSend(port, {
    type:     'RESULT',
    data:     uint8ToBase64(new Uint8Array(resultBuffer)),
    mapping,
    filename: resultFilename,
  });
}

// ─── Утилиты ─────────────────────────────────────────────────────────────────
function prog(port, percent, message) {
  safeSend(port, { type: 'PROGRESS', percent, message });
}

function safeSend(port, msg) {
  try { port.postMessage(msg); } catch (_) { /* порт закрыт */ }
}
