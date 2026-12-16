import JSZip from 'jszip';
import {
  createCalibrationBackDiagramPng,
  createCalibrationFrontDiagramPng,
} from './calibrationDrawings';

export type SampleDocId = 'contract-5p' | 'report-4p' | 'calibration-2p';

interface DocxParagraphSpec {
  text: string;
  font?: 'Times New Roman' | 'Calibri';
  bold?: boolean;
  sizePt?: number;
  align?: 'left' | 'center' | 'right' | 'both';
  spaceAfterPt?: number;
  spaceBeforePt?: number;
  color?: string;
  pageBreakBefore?: boolean;
}

interface DocxTableSpec {
  font?: 'Times New Roman' | 'Calibri';
  headers: string[];
  rows: string[][];
  headerFill?: string;
  borderColor?: string;
}

interface DocxImageSpec {
  rId: string;
  fileName: string;
  data: Uint8Array;
  widthMm: number;
  heightMm: number;
  pageBreakBefore?: boolean;
}

interface DocxStripBannerSpec {
  text: string;
  fill: string;
  borderColor: string;
  textColor: string;
}

type DocxBlock =
  | { type: 'p'; spec: DocxParagraphSpec }
  | { type: 'table'; spec: DocxTableSpec }
  | { type: 'img'; spec: DocxImageSpec }
  | { type: 'strip'; spec: DocxStripBannerSpec }
  | { type: 'pageBreak' };

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderParagraphXml(p: DocxParagraphSpec, defaultFont: string): string {
  const font = p.font ?? defaultFont;
  const sz = (p.sizePt ?? 12) * 2; // OpenXML half-points
  const before = Math.round((p.spaceBeforePt ?? 0) * 20);
  const after = Math.round((p.spaceAfterPt ?? 6) * 20);
  const align = p.align ?? 'left';
  const color = p.color ?? '000000';

  return `
    <w:p>
      <w:pPr>
        ${p.pageBreakBefore ? '<w:pageBreakBefore/>' : ''}
        <w:spacing w:before="${before}" w:after="${after}" w:line="276" w:lineRule="auto"/>
        <w:jc w:val="${align}"/>
      </w:pPr>
      <w:r>
        <w:rPr>
          <w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>
          ${p.bold ? '<w:b/>' : ''}
          <w:color w:val="${color}"/>
          <w:sz w:val="${sz}"/>
          <w:szCs w:val="${sz}"/>
        </w:rPr>
        <w:t xml:space="preserve">${escapeXml(p.text)}</w:t>
      </w:r>
    </w:p>
  `;
}

function renderTableXml(table: DocxTableSpec, defaultFont: string): string {
  const font = table.font ?? defaultFont;
  const colCount = table.headers.length;
  const totalTwips = 9350;
  const colWidth = Math.floor(totalTwips / colCount);
  const headerFill = table.headerFill ?? 'F2F2F2';
  const borderColor = table.borderColor ?? '000000';

  const renderCell = (text: string, isHeader: boolean) => `
    <w:tc>
      <w:tcPr>
        <w:tcW w:w="${colWidth}" w:type="dxa"/>
        <w:shd w:val="clear" w:color="auto" w:fill="${isHeader ? headerFill : 'FFFFFF'}"/>
        <w:tcMar>
          <w:top w:w="80" w:type="dxa"/>
          <w:left w:w="120" w:type="dxa"/>
          <w:bottom w:w="80" w:type="dxa"/>
          <w:right w:w="120" w:type="dxa"/>
        </w:tcMar>
      </w:tcPr>
      <w:p>
        <w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>
        <w:r>
          <w:rPr>
            <w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>
            ${isHeader ? '<w:b/>' : ''}
            <w:color w:val="000000"/>
            <w:sz w:val="20"/>
          </w:rPr>
          <w:t xml:space="preserve">${escapeXml(text)}</w:t>
        </w:r>
      </w:p>
    </w:tc>
  `;

  const headerRow = `<w:tr>${table.headers.map((h) => renderCell(h, true)).join('')}</w:tr>`;
  const bodyRows = table.rows
    .map((row) => `<w:tr>${row.map((cell) => renderCell(cell, false)).join('')}</w:tr>`)
    .join('');

  return `
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="${totalTwips}" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="${borderColor}"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="${borderColor}"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="${borderColor}"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="${borderColor}"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="${borderColor}"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="${borderColor}"/>
        </w:tblBorders>
      </w:tblPr>
      ${headerRow}
      ${bodyRows}
    </w:tbl>
    <w:p><w:pPr><w:spacing w:after="120"/></w:pPr></w:p>
  `;
}

function renderImageXml(img: DocxImageSpec, docPrId: number): string {
  const cx = Math.round(img.widthMm * 36000);
  const cy = Math.round(img.heightMm * 36000);
  return `
    <w:p>
      <w:pPr>
        ${img.pageBreakBefore ? '<w:pageBreakBefore/>' : ''}
        <w:spacing w:before="60" w:after="140"/>
        <w:jc w:val="center"/>
      </w:pPr>
      <w:r>
        <w:drawing>
          <wp:inline distT="0" distB="0" distL="0" distR="0"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
            <wp:extent cx="${cx}" cy="${cy}"/>
            <wp:docPr id="${docPrId}" name="${escapeXml(img.fileName)}"/>
            <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                  <pic:nvPicPr>
                    <pic:cNvPr id="${docPrId}" name="${escapeXml(img.fileName)}"/>
                    <pic:cNvPicPr/>
                  </pic:nvPicPr>
                  <pic:blipFill>
                    <a:blip r:embed="${img.rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
                    <a:stretch><a:fillRect/></a:stretch>
                  </pic:blipFill>
                  <pic:spPr>
                    <a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
                    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                  </pic:spPr>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
  `;
}

function renderStripBannerXml(strip: DocxStripBannerSpec, defaultFont: string): string {
  // Exact 166mm width (9411 twips) centered to match the 166mm diagram PNG width 1:1.
  // Side ▲ columns are 772 twips wide so their centers sit at 386 twips (6.8mm) from each edge,
  // aligning vertically with the ▲ ticks inside cal_front.png / cal_back.png AND Side 1 vs Side 2.
  const totalTwips = 9411;
  const sideCol = 772;
  const midCol = totalTwips - sideCol * 2;
  const colWidths = [sideCol, midCol, sideCol];
  const cellTexts = ['▲', strip.text, '▲'];

  const cells = cellTexts
    .map(
      (txt, idx) => `
    <w:tc>
      <w:tcPr>
        <w:tcW w:w="${colWidths[idx]}" w:type="dxa"/>
        <w:shd w:val="clear" w:color="auto" w:fill="${strip.fill}"/>
        <w:vAlign w:val="center"/>
        <w:tcMar>
          <w:top w:w="70" w:type="dxa"/>
          <w:left w:w="40" w:type="dxa"/>
          <w:bottom w:w="70" w:type="dxa"/>
          <w:right w:w="40" w:type="dxa"/>
        </w:tcMar>
      </w:tcPr>
      <w:p>
        <w:pPr>
          <w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>
          <w:jc w:val="center"/>
        </w:pPr>
        <w:r>
          <w:rPr>
            <w:rFonts w:ascii="${defaultFont}" w:hAnsi="${defaultFont}" w:cs="${defaultFont}"/>
            <w:b/>
            <w:color w:val="${strip.textColor}"/>
            <w:sz w:val="${idx === 1 ? 22 : 24}"/>
            <w:szCs w:val="${idx === 1 ? 22 : 24}"/>
          </w:rPr>
          <w:t xml:space="preserve">${escapeXml(txt)}</w:t>
        </w:r>
      </w:p>
    </w:tc>`
    )
    .join('');

  return `
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="${totalTwips}" w:type="dxa"/>
        <w:jc w:val="center"/>
        <w:tblLayout w:type="fixed"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="8" w:space="0" w:color="${strip.borderColor}"/>
          <w:left w:val="single" w:sz="8" w:space="0" w:color="${strip.borderColor}"/>
          <w:bottom w:val="single" w:sz="8" w:space="0" w:color="${strip.borderColor}"/>
          <w:right w:val="single" w:sz="8" w:space="0" w:color="${strip.borderColor}"/>
          <w:insideH w:val="none"/>
          <w:insideV w:val="none"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="${sideCol}"/>
        <w:gridCol w:w="${midCol}"/>
        <w:gridCol w:w="${sideCol}"/>
      </w:tblGrid>
      <w:tr>${cells}</w:tr>
    </w:tbl>
    <w:p><w:pPr><w:spacing w:before="0" w:after="80"/></w:pPr></w:p>
  `;
}

async function buildDocxBuffer(
  blocks: DocxBlock[],
  defaultFont: 'Times New Roman' | 'Calibri',
  margins?: { topTwips: number; rightTwips: number; bottomTwips: number; leftTwips: number }
): Promise<ArrayBuffer> {
  const zip = new JSZip();

  const images = blocks
    .filter((b): b is { type: 'img'; spec: DocxImageSpec } => b.type === 'img')
    .map((b) => b.spec);

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`
  );

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );

  const imageRels = images
    .map(
      (img) =>
        `<Relationship Id="${img.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${img.fileName}"/>`
    )
    .join('\n  ');

  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  ${imageRels}
</Relationships>`
  );

  for (const img of images) {
    if (img.data.byteLength > 0) {
      zip.file(`word/media/${img.fileName}`, img.data);
    }
  }

  const defaultSz = defaultFont === 'Times New Roman' ? 24 : 22;

  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="${defaultFont}" w:hAnsi="${defaultFont}" w:cs="${defaultFont}"/>
        <w:color w:val="000000"/>
        <w:sz w:val="${defaultSz}"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
</w:styles>`
  );

  let docPrId = 1;
  const bodyContent = blocks
    .map((b) => {
      if (b.type === 'p') return renderParagraphXml(b.spec, defaultFont);
      if (b.type === 'table') return renderTableXml(b.spec, defaultFont);
      if (b.type === 'strip') return renderStripBannerXml(b.spec, defaultFont);
      if (b.type === 'pageBreak') {
        return '<w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr><w:r><w:br w:type="page"/></w:r></w:p>';
      }
      return renderImageXml(b.spec, docPrId++);
    })
    .join('\n');

  // Default Russian Word A4 portrait margins: top 20mm (1134), right 15mm (850), bottom 20mm (1134), left 30mm (1701)
  // Calibration sheet overrides to symmetric 20mm/20mm so Side 1 and Side 2 alignment marks match 1:1 through paper
  const pgMar = margins ?? { topTwips: 1134, rightTwips: 850, bottomTwips: 1134, leftTwips: 1701 };
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyContent}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="${pgMar.topTwips}" w:right="${pgMar.rightTwips}" w:bottom="${pgMar.bottomTwips}" w:left="${pgMar.leftTwips}" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  zip.file('word/document.xml', documentXml);
  return zip.generateAsync({ type: 'arraybuffer' });
}

export async function createSampleDocx(
  sampleId: SampleDocId
): Promise<{ fileName: string; buffer: ArrayBuffer; isCalibration?: boolean }> {
  if (sampleId === 'calibration-2p') {
    const [frontPng, backPng] = await Promise.all([
      createCalibrationFrontDiagramPng(),
      createCalibrationBackDiagramPng(),
    ]);

    const blocks: DocxBlock[] = [
      // Side 1: Front — fixed-width 3-cell strip matching Side 2 and diagram ▲ ticks 1:1
      {
        type: 'strip',
        spec: {
          text: 'ВЕРХ ЛИСТА (ЭТИМ КРАЕМ В ЛОТОК)',
          fill: 'EFF6FF',
          borderColor: '1D4ED8',
          textColor: '1E3A8A',
        },
      },
      { type: 'p', spec: { text: 'ПРОБНЫЙ ЛИСТ — СТОРОНА 1 (ЛИЦЕВАЯ)', bold: true, sizePt: 17, align: 'center', spaceAfterPt: 8 } },
      {
        type: 'img',
        spec: {
          rId: 'rId2',
          fileName: 'cal_front.png',
          data: frontPng,
          widthMm: 166,
          heightMm: 101,
        },
      },
      {
        type: 'table',
        spec: {
          headers: ['◄  ЛЕВЫЙ КРАЙ ЛИСТА', 'ЧТО ПРОВЕРИТЬ НА ЭТОМ ЛИСТЕ', 'ПРАВЫЙ КРАЙ  ►'],
          rows: [
            ['1. Рамка слева видна целиком', 'Держите лист перед собой, переверните НА ДРУГУЮ (чистую) сторону, не крутите по кругу', 'Рамка справа видна целиком'],
            ['2. Для длинного документа', 'Дождитесь всей пачки из Прохода 1, затем вставьте всю стопку в лоток ОДИН раз', 'По 1 листу вставлять НЕ нужно'],
          ],
        },
      },
      { type: 'pageBreak' },
      // Side 2: Back — identical fixed-width 3-cell strip & ▲ alignment with Side 1
      {
        type: 'strip',
        spec: {
          text: 'ВЕРХ ОБОРОТА (СОВМЕСТИТЕ НА ПРОСВЕТ)',
          fill: 'ECFDF5',
          borderColor: '15803D',
          textColor: '14532D',
        },
      },
      { type: 'p', spec: { text: 'ПРОБНЫЙ ЛИСТ — СТОРОНА 2 (ОБОРОТ)', bold: true, sizePt: 17, align: 'center', spaceAfterPt: 8 } },
      {
        type: 'img',
        spec: {
          rId: 'rId3',
          fileName: 'cal_back.png',
          data: backPng,
          widthMm: 166,
          heightMm: 78,
        },
      },
      {
        type: 'table',
        spec: {
          headers: ['Итог проверки на просвет', 'Что нажать в приложении'],
          rows: [
            ['Стрелки ▲ ВЕРХ совпадают, текст читается прямо', 'Всё отлично! Сохраните настройки в «Профиль принтера»'],
            ['Сторона 2 напечатана вверх ногами', 'Включите кнопку «Вверх ногами (180°)»'],
            ['Края рамки напечатаны не полностью', 'Включите кнопку «Обрезало края (94%)»'],
          ],
        },
      },
    ];

    return {
      fileName: 'Пробный_тестовый_лист.docx',
      buffer: await buildDocxBuffer(blocks, 'Calibri', {
        topTwips: 850,
        rightTwips: 1134,
        bottomTwips: 850,
        leftTwips: 1134,
      }),
      isCalibration: true,
    };
  }

  if (sampleId === 'contract-5p') {
    // Authentic Russian PC Word contract: Times New Roman 12pt, pure black #000000
    const blocks: DocxBlock[] = [
      { type: 'p', spec: { text: 'ДОГОВОР ОКАЗАНИЯ УСЛУГ № 42-ИТ/2026', bold: true, sizePt: 14, align: 'center', spaceAfterPt: 8 } },
      { type: 'p', spec: { text: 'г. Москва                                                                      17 ноября 2026 г.', sizePt: 12, align: 'both', spaceAfterPt: 14 } },
      { type: 'p', spec: { text: 'Общество с ограниченной ответственностью «Северный Вектор», именуемое в дальнейшем «Заказчик», в лице генерального директора Соколова Андрея Викторовича, действующего на основании Устава, с одной стороны, и Индивидуальный предприниматель Крылова Елена Сергеевна, именуемая в дальнейшем «Исполнитель», с другой стороны, заключили настоящий Договор о нижеследующем:', sizePt: 12, align: 'both', spaceAfterPt: 10 } },
      { type: 'p', spec: { text: '1. ПРЕДМЕТ ДОГОВОРА', bold: true, sizePt: 12, spaceBeforePt: 8, spaceAfterPt: 6 } },
      { type: 'p', spec: { text: '1.1. Исполнитель обязуется по заданию Заказчика оказать услуги по проектированию, настройке документооборота и подготовке макетов для полиграфической печати, а Заказчик обязуется принять и оплатить указанные услуги.', sizePt: 12, align: 'both', spaceAfterPt: 6 } },
      { type: 'p', spec: { text: '1.2. Перечень этапов, контрольные сроки и итоговая стоимость работ фиксируются в Приложении № 1, являющемся неотъемлемой частью настоящего Договора.', sizePt: 12, align: 'both', spaceAfterPt: 10 } },
      {
        type: 'table',
        spec: {
          headers: ['Этап', 'Наименование работ', 'Срок', 'Стоимость, руб.'],
          rows: [
            ['1', 'Аудит шаблонов Microsoft Word и шрифтовых наборов', '5 рабочих дней', '45 000'],
            ['2', 'Вёрстка и фиксация отступов под двухстороннюю печать', '7 рабочих дней', '68 000'],
            ['3', 'Тестовый тираж и передача исходных файлов', '3 рабочих дня', '27 000'],
          ],
        },
      },
      // Page 2
      { type: 'p', spec: { text: '2. ПРАВА И ОБЯЗАННОСТИ СТОРОН', bold: true, sizePt: 12, spaceAfterPt: 8, pageBreakBefore: true } },
      { type: 'p', spec: { text: '2.1. Исполнитель обязан обеспечивать точное соответствие макетов требованиям ГОСТ Р 7.0.97-2016 и сохранение линейных размеров таблиц при печати на офисных устройствах формата A4.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      { type: 'p', spec: { text: '2.2. При выявлении смещения полей или разрыва таблиц Исполнитель обязуется устранить замечания в течение 24 часов с момента получения уведомления от Заказчика.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      { type: 'p', spec: { text: '2.3. Заказчик обязуется своевременно предоставить логотипы, реквизиты и утверждённые формулировки в электронном формате .docx.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      // Page 3
      { type: 'p', spec: { text: '3. ПОРЯДОК РАСЧЁТОВ И ПРИЁМКИ', bold: true, sizePt: 12, spaceAfterPt: 8, pageBreakBefore: true } },
      { type: 'p', spec: { text: '3.1. Общая стоимость услуг по настоящему Договору составляет 140 000 (Сто сорок тысяч) рублей 00 копеек, НДС не облагается на основании применения УСН.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      { type: 'p', spec: { text: '3.2. Оплата производится путём безналичного перечисления: 50% авансом в течение 3 банковских дней после подписания и 50% после подписания Акта сдачи-приёмки оказанных услуг.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      { type: 'p', spec: { text: '3.3. Мотивированный отказ от подписания Акта направляется в письменном виде с указанием конкретных пунктов технического задания.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      // Page 4
      { type: 'p', spec: { text: '4. ОТВЕТСТВЕННОСТЬ И КОНФИДЕНЦИАЛЬНОСТЬ', bold: true, sizePt: 12, spaceAfterPt: 8, pageBreakBefore: true } },
      { type: 'p', spec: { text: '4.1. За нарушение сроков оказания услуг Исполнитель уплачивает неустойку в размере 0,1% от стоимости невыполненного этапа за каждый день просрочки, но не более 10% от суммы этапа.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      { type: 'p', spec: { text: '4.2. Все материалы, переданные Сторонами в ходе исполнения настоящего Договора, являются конфиденциальной информацией и не подлежат разглашению третьим лицам.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      { type: 'p', spec: { text: '4.3. Срок действия обязательств по неразглашению составляет 3 (три) года с момента прекращения действия Договора.', sizePt: 12, align: 'both', spaceAfterPt: 8 } },
      // Page 5
      { type: 'p', spec: { text: '5. РЕКВИЗИТЫ И ПОДПИСИ СТОРОН', bold: true, sizePt: 12, spaceAfterPt: 10, pageBreakBefore: true } },
      {
        type: 'table',
        spec: {
          headers: ['ЗАКАЗЧИК', 'ИСПОЛНИТЕЛЬ'],
          rows: [
            ['ООО «Северный Вектор»', 'ИП Крылова Елена Сергеевна'],
            ['ИНН 7704123456 / КПП 770401001', 'ИНН 772898765432'],
            ['р/с 40702810100000123456 в ПАО Сбербанк', 'р/с 40802810400000654321 в АО Тинькофф'],
            ['Подпись: ________________ / Соколов А.В. /', 'Подпись: ________________ / Крылова Е.С. /'],
          ],
        },
      },
      { type: 'p', spec: { text: 'М.П.                                                                              Без печати', sizePt: 11, spaceBeforePt: 12 } },
    ];

    return {
      fileName: 'Договор_оказания_услуг_5стр.docx',
      buffer: await buildDocxBuffer(blocks, 'Times New Roman'),
    };
  }

  // Modern Calibri 11pt Quarterly Report (4 pages)
  const blocks: DocxBlock[] = [
    { type: 'p', spec: { text: 'КВАРТАЛЬНЫЙ ОТЧЁТ ПО ПРОИЗВОДСТВУ', bold: true, sizePt: 16, align: 'left', spaceAfterPt: 4 } },
    { type: 'p', spec: { text: 'III квартал 2026 года · Сводная аналитическая записка', sizePt: 11, align: 'left', spaceAfterPt: 16, color: '595959' } },
    { type: 'p', spec: { text: 'За отчётный период объём выполненных заказов вырос на 18,4% по сравнению со II кварталом. Основной прирост обеспечили корпоративные клиенты и переход на стандартизированную двухстороннюю печать документации.', sizePt: 11, align: 'both', spaceAfterPt: 12 } },
    {
      type: 'table',
      spec: {
        headers: ['Показатель', 'II кв. 2026', 'III кв. 2026', 'Динамика'],
        rows: [
          ['Выпущено комплектов документов', '1 240 шт.', '1 468 шт.', '+18,4%'],
          ['Средний расход бумаги на заказ', '9,2 листа', '5,1 листа', '-44,6%'],
          ['Доля брака при совмещении сторон', '2,1%', '0,3%', '-1,8 п.п.'],
        ],
      },
    },
    // Page 2
    { type: 'p', spec: { text: 'РАЗДЕЛ 1. ЭКОНОМИЯ РАСХОДНЫХ МАТЕРИАЛОВ', bold: true, sizePt: 12, spaceAfterPt: 8, pageBreakBefore: true } },
    { type: 'p', spec: { text: 'Внедрение ручного двухстороннего режима с автоматической проверкой пустого оборота позволило сократить расход офисной бумаги формата A4 почти вдвое без приобретения новых принтеров с дуплекс-модулем.', sizePt: 11, align: 'both', spaceAfterPt: 10 } },
    { type: 'p', spec: { text: 'Все таблицы и отступы сохранялись в масштабе 1:1 относительно исходных шаблонов Microsoft Word.', sizePt: 11, align: 'both', spaceAfterPt: 10 } },
    // Page 3
    { type: 'p', spec: { text: 'РАЗДЕЛ 2. ПЛАН НА IV КВАРТАЛ', bold: true, sizePt: 12, spaceAfterPt: 8, pageBreakBefore: true } },
    { type: 'p', spec: { text: 'В следующем квартале запланирована унификация бланков договоров и актов, а также перевод мобильных сотрудников на печать напрямую со смартфонов iPhone через AirPrint.', sizePt: 11, align: 'both', spaceAfterPt: 10 } },
    // Page 4
    { type: 'p', spec: { text: 'РАЗДЕЛ 3. ЗАКЛЮЧЕНИЕ И ПОДПИСЬ ОТВЕТСТВЕННОГО ЛИЦА', bold: true, sizePt: 12, spaceAfterPt: 10, pageBreakBefore: true } },
    { type: 'p', spec: { text: 'Показатели эффективности признаны удовлетворительными. Рекомендовано закрепить регламент двухсторонней печати во всех подразделениях.', sizePt: 11, align: 'both', spaceAfterPt: 18 } },
    { type: 'p', spec: { text: 'Руководитель отдела документооборота: ________________ / Морозов Д.А. /', bold: true, sizePt: 11, spaceAfterPt: 6 } },
  ];

  return {
    fileName: 'Квартальный_отчёт_4стр.docx',
    buffer: await buildDocxBuffer(blocks, 'Calibri'),
  };
}
