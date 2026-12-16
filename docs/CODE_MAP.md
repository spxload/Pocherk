# Карта модулей проекта «Рукопись + ДуплексПечать»

Живой навигатор по архитектуре. Все модули разделены по зонам ответственности: чистая логика (тестируется через `node:test`) изолирована от Canvas-рендеринга, UI и серверных AI-маршрутов.

## Структура директорий

| Путь | Назначение | Основные файлы |
|---|---|---|
| `server.ts` | Express-сервер (порт 3000) с Vite middleware в dev + серверные маршруты Gemini Vision | `POST /api/handwriting/analyze` (автонарезка и профиль почерка), `POST /api/handwriting/compare` (визуальная самопроверка и автоподгонка) |
| `src/modules/handwriting-bank/` | Банк почерка, хранение аллографов/лигатур/слов, матчинг связок | `types.ts`, `storage.ts` (IndexedDB + экспорт/импорт JSON), `ligatureMatcher.ts` (+ `.test.ts`), `defaultProfile.ts` |
| `src/modules/glyph-extractor/` | Автоматическое извлечение почерка из фото страниц | `imagePrep.ts` (удаление бумаги/клетки с сохранением альфа-чернил), `segmentation.ts` (строки/слова/долины разреза + baseline), `autoClonePipeline.ts` (оркестратор AI + CV + цикл самопроверки), `missingCharsSheet.ts`, `sampleHandwritingSheet.ts` |
| `src/modules/layout-engine/` | Чистая вёрстка конспекта, таблиц, импорт Word `.docx` и физика руки | `textParser.ts`, `docxToConspect.ts` (+ `.test.ts`), `ruHyphenator.ts`, `handPhysics.ts`, `pageComposer.ts` (+ `layoutEngine.test.ts`), `paperPresets.ts` |
| `src/modules/ink-renderer/` | High-DPI Canvas-рендерер (до 300 DPI) чернил, рукописных таблиц, символов, бумаги и тест-листов | `inkPalette.ts`, `symbolStrokeRenderer.ts`, `paperRenderer.ts`, `sheetRenderer.ts`, `calibrationRenderer.ts`, `handwritingPdfExporter.ts` |
| `src/modules/workspace-ui/` | Интерфейс студии рукописных конспектов | `ConspectWorkspace.tsx`, `HandwritingClonerView.tsx`, `PaperCalibrationView.tsx` |
| `src/modules/duplex-workspace/` | Сохранённая вкладка «Двусторонняя печать» (Word/PDF + приём готовых рукописных конспектов) | `DuplexWorkspace.tsx` |
| `src/components/`, `src/utils/`, `src/types/` | Проверенное ядро дуплекс-печати (планировщик проходов, профили принтеров, PDF-экспорт, мастер AirPrint) | `duplexPlanner.ts`, `pdfExporter.ts`, `printerProfiles.ts`, `DuplexWizardModal.tsx`, `PrintStage.tsx` |

## Ключевые потоки данных

1. **Конспект → Листы → Печать**
   `textParser` → `ruHyphenator` + `ligatureMatcher` → `pageComposer` (с учётом `paperPreset`, шага клетки, зеркальных полей и сдвигов мм) → `sheetRenderer` (Canvas 2D) → `handwritingPdfExporter` (PDF 1:1 мм) ИЛИ передача `ParsedDocument` напрямую во вкладку `DuplexWorkspace`.

2. **Фото рукописного текста → Клон почерка → Самопроверка**
   Фото → `imagePrep` (альфа-маска чернил без клетки) + `POST /api/handwriting/analyze` (Gemini Vision транскрипция, слова, ДНК стиля) → `segmentation` (нарезка аллографов `start/mid/end`, 2–3-буквенных лигатур и частых слов) → рендер тестового фрагмента тем же текстом → `POST /api/handwriting/compare` (визуальное сравнение с оригиналом) → автокоррекция параметров до сходимости → сохранение в IndexedDB (`storage.ts`).

## Быстрые команды проверки

- Unit-тесты чистой логики: `npx --yes tsx --test src/modules/**/*.test.ts src/utils/*.test.ts`
- Проверка типов: `npm run lint`
- Сборка: `npm run build`
