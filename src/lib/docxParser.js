import JSZip from "jszip";

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

function parseXml(text) {
  const xml = new DOMParser().parseFromString(text, "application/xml");
  const error = xml.querySelector("parsererror");
  if (error) throw new Error("Word文書のXMLを読み取れませんでした。");
  return xml;
}

function descendants(node, localName) {
  if (!node) return [];
  return [...node.getElementsByTagNameNS(WORD_NS, localName)];
}

function first(node, localName) {
  if (!node) return null;
  return node.getElementsByTagNameNS(WORD_NS, localName)[0] ?? null;
}

function attr(node, name) {
  return node?.getAttributeNS(WORD_NS, name) ?? node?.getAttribute(`w:${name}`) ?? "";
}

function nodeText(node, noteOffsets) {
  let text = "";
  for (const child of node.getElementsByTagNameNS(WORD_NS, "*")) {
    if (child.localName === "t") text += child.textContent ?? "";
    if (child.localName === "tab") text += "\t";
    if (child.localName === "br" || child.localName === "cr") text += "\n";
    if (child.localName === "footnoteReference" || child.localName === "endnoteReference") {
      noteOffsets?.push(text.length);
    }
  }
  const trimmed = text.trim();
  if (noteOffsets?.length) {
    const leadingSpace = text.length - text.trimStart().length;
    for (let index = 0; index < noteOffsets.length; index += 1) {
      noteOffsets[index] = Math.min(trimmed.length, noteOffsets[index] - leadingSpace);
    }
  }
  return trimmed;
}

function buildStyleMap(stylesXml) {
  if (!stylesXml) return new Map();
  const xml = parseXml(stylesXml);
  const styles = new Map();
  for (const style of descendants(xml, "style")) {
    const id = attr(style, "styleId");
    const name = attr(first(style, "name"), "val");
    if (id) styles.set(id, name || id);
  }
  return styles;
}

function extractDefaultBodyStyle(stylesXml) {
  if (!stylesXml) return { defaultFont: null, defaultFontSize: null };
  const xml = parseXml(stylesXml);
  let defaultFont = null;
  let defaultFontSize = null;

  const readRPr = (rPr) => {
    if (!rPr) return;
    const rFonts = first(rPr, "rFonts");
    if (rFonts) {
      const font =
        attr(rFonts, "eastAsia") ||
        attr(rFonts, "ascii") ||
        attr(rFonts, "hAnsi");
      if (font) defaultFont = font.trim();
    }
    const sz = first(rPr, "sz");
    const szVal = attr(sz, "val");
    if (szVal) {
      const pt = Number(szVal) / 2;
      if (Number.isFinite(pt) && pt > 0) defaultFontSize = pt;
    }
  };

  const docDefaults = first(xml, "docDefaults");
  if (docDefaults) {
    readRPr(first(first(docDefaults, "rPrDefault"), "rPr"));
  }

  for (const style of descendants(xml, "style")) {
    if (attr(style, "type") !== "paragraph") continue;
    const styleId = attr(style, "styleId");
    const isDefault = attr(style, "default") === "1";
    if (isDefault || /^normal$/i.test(styleId)) {
      readRPr(first(style, "rPr"));
    }
  }

  return { defaultFont, defaultFontSize };
}

export function isDocumentTitleStyle(styleId, styleName) {
  return [styleId, styleName].some((value) =>
    /^(title|タイトル)$/i.test(String(value).trim()),
  );
}

function paragraphFormatting(node) {
  const fonts = new Set();
  const fontSizes = new Set();
  for (const run of descendants(node, "r")) {
    const runText = descendants(run, "t")
      .map((item) => item.textContent ?? "")
      .join("")
      .trim();
    if (!runText) continue;
    const rPr = first(run, "rPr");
    if (!rPr) continue;
    const rFonts = first(rPr, "rFonts");
    if (rFonts) {
      const font =
        attr(rFonts, "eastAsia") ||
        attr(rFonts, "ascii") ||
        attr(rFonts, "hAnsi");
      if (font) fonts.add(font.trim());
    }
    const sz = first(rPr, "sz");
    const szVal = attr(sz, "val");
    if (szVal) {
      const pt = Number(szVal) / 2;
      if (Number.isFinite(pt) && pt > 0) fontSizes.add(pt);
    }
  }
  return {
    fonts: [...fonts],
    fontSizes: [...fontSizes],
  };
}

function paragraphInfo(node, index, styleMap) {
  const noteOffsets = [];
  const text = nodeText(node, noteOffsets);
  const styleId = attr(first(first(node, "pPr"), "pStyle"), "val");
  const styleName = styleMap.get(styleId) || styleId || "";
  const outlineValue = attr(first(first(node, "pPr"), "outlineLvl"), "val");
  const outlineLevel = outlineValue === "" ? null : Number(outlineValue);
  // Word の「タイトル」スタイルは表紙用であることが多く、章見出しとは区別する
  const isDocumentTitle = isDocumentTitleStyle(styleId, styleName);
  const isHeading =
    !isDocumentTitle &&
    (/heading|見出し/i.test(`${styleId} ${styleName}`) ||
      (outlineLevel !== null &&
        Number.isFinite(outlineLevel) &&
        outlineLevel >= 0 &&
        outlineLevel <= 8));
  const levelMatch = `${styleId} ${styleName}`.match(/(?:heading|見出し)\s*([1-9])/i);
  const { fonts, fontSizes } = paragraphFormatting(node);

  return {
    id: `p${index + 1}`,
    index: index + 1,
    text,
    noteOffsets,
    styleId,
    styleName,
    isHeading,
    headingLevel: levelMatch
      ? Number(levelMatch[1])
      : isHeading
        ? outlineLevel === null
          ? 1
          : outlineLevel + 1
        : null,
    fonts,
    fontSizes,
  };
}

function tableInfo(node, index) {
  const rows = [...node.children]
    .filter((child) => child.localName === "tr")
    .map((row) =>
      [...row.children]
        .filter((child) => child.localName === "tc")
        .map((cell) => nodeText(cell)),
    );
  return {
    id: `table${index + 1}`,
    index: index + 1,
    rows,
    text: rows.map((row) => row.join(" | ")).join("\n"),
  };
}

function extractFootnotes(xmlText) {
  if (!xmlText) return [];
  const xml = parseXml(xmlText);
  return descendants(xml, "footnote")
    .filter((node) => {
      const type = attr(node, "type");
      return !type || type === "normal";
    })
    .map((node, index) => ({
      id: attr(node, "id") || String(index + 1),
      text: nodeText(node),
    }))
    .filter((item) => item.text);
}

function extractComments(xmlText) {
  if (!xmlText) return [];
  const xml = parseXml(xmlText);
  return descendants(xml, "comment")
    .map((node, index) => ({
      id: attr(node, "id") || String(index + 1),
      author: attr(node, "author") || "",
      text: nodeText(node),
    }))
    .filter((item) => item.text);
}

function extractTrackedChanges(body) {
  const insertions = descendants(body, "ins");
  const deletions = descendants(body, "del");
  const samples = [];
  for (const node of insertions.slice(0, 3)) {
    const text = nodeText(node);
    if (text) samples.push(`挿入：「${text.slice(0, 40)}」`);
  }
  for (const node of deletions.slice(0, 3)) {
    const text = descendants(node, "delText")
      .map((item) => item.textContent ?? "")
      .join("")
      .trim();
    if (text) samples.push(`削除：「${text.slice(0, 40)}」`);
  }
  return {
    insertions: insertions.length,
    deletions: deletions.length,
    count: insertions.length + deletions.length,
    samples: samples.slice(0, 5),
  };
}

function hasFieldInstruction(node, pattern) {
  for (const instr of descendants(node, "instrText")) {
    if (pattern.test(instr.textContent ?? "")) return true;
  }
  for (const fld of descendants(node, "fldSimple")) {
    if (pattern.test(attr(fld, "instr"))) return true;
  }
  return false;
}

async function detectPageNumbers(zip) {
  const headerFooterFiles = Object.keys(zip.files).filter((name) =>
    /^word\/(?:header|footer)\d*\.xml$/i.test(name),
  );
  if (headerFooterFiles.length === 0) return false;
  const xmlList = await Promise.all(
    headerFooterFiles.map((name) => zip.file(name)?.async("text")),
  );
  for (const xmlText of xmlList) {
    if (!xmlText) continue;
    try {
      const xml = parseXml(xmlText);
      if (
        descendants(xml, "pgNum").length > 0 ||
        hasFieldInstruction(xml, /\bPAGE\b/i)
      ) {
        return true;
      }
    } catch {
      // 一部のヘッダー/フッターXMLが解析できなくても処理を継続する
    }
  }
  return false;
}

function twipsToMm(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.round((number / 1440) * 25.4);
}

function extractPageSetup(body) {
  const sections = descendants(body, "sectPr");
  const lastSect = sections[sections.length - 1];
  if (!lastSect) return null;
  const pgSz = first(lastSect, "pgSz");
  const pgMar = first(lastSect, "pgMar");
  return {
    widthMm: twipsToMm(attr(pgSz, "w")),
    heightMm: twipsToMm(attr(pgSz, "h")),
    marginsMm: pgMar
      ? {
          top: twipsToMm(attr(pgMar, "top")),
          bottom: twipsToMm(attr(pgMar, "bottom")),
          left: twipsToMm(attr(pgMar, "left")),
          right: twipsToMm(attr(pgMar, "right")),
        }
      : null,
  };
}

function summarizeBodyFormatting(bodyParagraphs) {
  const fontCounts = {};
  const fontSizeCounts = {};
  for (const paragraph of bodyParagraphs) {
    if (!paragraph.text || paragraph.isHeading) continue;
    for (const font of paragraph.fonts ?? []) {
      fontCounts[font] = (fontCounts[font] ?? 0) + 1;
    }
    for (const size of paragraph.fontSizes ?? []) {
      const key = String(size);
      fontSizeCounts[key] = (fontSizeCounts[key] ?? 0) + 1;
    }
  }
  return { fontCounts, fontSizeCounts };
}

const REFERENCE_HEADING =
  /^\s*(?:第\s*[0-9０-９一二三四五六七八九十]{1,3}\s*[章節]|[0-9０-９]{1,2}|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅰⅱⅲⅳⅴⅵⅶⅷⅸⅹ]+)?\s*[．.，,、:：]?\s*(?:参考・引用文献|参考文献|引用文献|文献一覧|参考資料|references|bibliography)\s*(?:一覧)?\s*$/i;

// 参考文献の後に置かれる付録や謝辞まで文献として数えない
const REFERENCE_END_HEADING =
  /^\s*(?:第\s*[0-9０-９一二三四五六七八九十]{1,3}\s*[章節]|[0-9０-９]{1,2}|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅰⅱⅲⅳⅴⅵⅶⅷⅸⅹ]+)?\s*[．.，,、:：]?\s*(?:付録|補遺|謝辞|あとがき|索引|用語集|appendix|acknowledg(?:e)?ments?)\s*$/i;
const NAMED_APPENDIX_HEADING =
  /^\s*(?:付録|補遺|appendix)\s*[A-ZＡ-Ｚ0-9０-９一二三四五六七八九十]?\s*(?:[.．:：\-－]\s*)?(?:\S.{0,48})?$/i;
const REFERENCE_SECTION_LABEL = /^本文\s*(?:[①-⑳㉑-㉟㊱-㊿]|[0-9０-９]+|[Ⅰ-Ⅻⅰ-ⅻ])\s*[:：]?$/;

export function isReferenceEndParagraph(paragraph) {
  const text = paragraph.text.trim();
  if (REFERENCE_END_HEADING.test(text)) return true;
  if (!NAMED_APPENDIX_HEADING.test(text)) return false;
  // 文献名が偶然 Appendix で始まるケースを避け、短い見出しらしい段落だけを対象にする
  return paragraph.isHeading || !/(?:19|20)\d{2}|https?:|doi\b/i.test(text);
}

function splitReferences(paragraphs) {
  const start = paragraphs.findIndex((paragraph) =>
    REFERENCE_HEADING.test(paragraph.text),
  );
  if (start < 0) return { bodyParagraphs: paragraphs, references: [] };

  const endOffset = paragraphs
    .slice(start + 1)
    .findIndex(isReferenceEndParagraph);
  const referenceParagraphs =
    endOffset < 0 ? paragraphs.slice(start + 1) : paragraphs.slice(start + 1, start + 1 + endOffset);
  const paragraphsAfterReferences =
    endOffset < 0 ? [] : paragraphs.slice(start + 1 + endOffset);

  return {
    bodyParagraphs: [...paragraphs.slice(0, start), ...paragraphsAfterReferences],
    references: referenceParagraphs
      .filter(({ text }) => text && !REFERENCE_SECTION_LABEL.test(text))
      .map((paragraph, index) => ({
        id: `ref${index + 1}`,
        paragraphId: paragraph.id,
        text: paragraph.text,
      })),
  };
}

function collectBlocks(node, paragraphs, tables, styleMap) {
  for (const child of node.children) {
    if (child.localName === "p") {
      paragraphs.push(paragraphInfo(child, paragraphs.length, styleMap));
    } else if (child.localName === "tbl") {
      tables.push(tableInfo(child, tables.length));
    } else if (child.localName === "sdt" || child.localName === "sdtContent") {
      // 目次などのコンテンツコントロール内の段落も本文として扱う
      collectBlocks(child, paragraphs, tables, styleMap);
    }
  }
}

function createSections(paragraphs) {
  const sections = [];
  let current = { id: "section-0", heading: "本文", level: 0, paragraphs: [] };
  sections.push(current);

  for (const paragraph of paragraphs) {
    if (paragraph.isHeading && paragraph.text) {
      current = {
        id: `section-${sections.length}`,
        heading: paragraph.text,
        level: paragraph.headingLevel || 1,
        paragraphs: [],
      };
      sections.push(current);
    } else if (paragraph.text) {
      current.paragraphs.push(paragraph);
    }
  }
  return sections.filter((section) => section.heading !== "本文" || section.paragraphs.length);
}

export async function parseDocx(file) {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const documentEntry = zip.file("word/document.xml");
  if (!documentEntry) throw new Error("有効なWord文書ではありません。");

  const [documentXml, stylesXml, footnotesXml, commentsXml, hasPageNumbers] = await Promise.all([
    documentEntry.async("text"),
    zip.file("word/styles.xml")?.async("text"),
    zip.file("word/footnotes.xml")?.async("text"),
    zip.file("word/comments.xml")?.async("text"),
    detectPageNumbers(zip),
  ]);

  const styleMap = buildStyleMap(stylesXml);
  const { defaultFont, defaultFontSize } = extractDefaultBodyStyle(stylesXml);
  const xml = parseXml(documentXml);
  const body = first(xml, "body");
  if (!body) throw new Error("Word文書の本文を読み取れませんでした。");

  const paragraphs = [];
  const tables = [];
  collectBlocks(body, paragraphs, tables, styleMap);
  const figureCount =
    descendants(body, "drawing").length + descendants(body, "pict").length;

  const { bodyParagraphs, references } = splitReferences(paragraphs);
  const footnotes = extractFootnotes(footnotesXml);
  const comments = extractComments(commentsXml);
  const trackedChanges = extractTrackedChanges(body);
  const hasToc = hasFieldInstruction(body, /\bTOC\b/i);
  const pageSetup = extractPageSetup(body);
  const { fontCounts, fontSizeCounts } = summarizeBodyFormatting(bodyParagraphs);
  const sections = createSections(bodyParagraphs);

  return {
    fileName: file.name,
    paragraphs: bodyParagraphs,
    sections,
    headings: bodyParagraphs.filter((paragraph) => paragraph.isHeading && paragraph.text),
    tables,
    footnotes,
    references,
    metadata: {
      comments,
      trackedChanges,
      hasToc,
      hasPageNumbers,
      pageSetup,
      defaultFont,
      defaultFontSize,
      fontCounts,
      fontSizeCounts,
    },
    stats: {
      characters: bodyParagraphs.reduce((sum, paragraph) => sum + paragraph.text.length, 0),
      paragraphs: bodyParagraphs.filter((paragraph) => paragraph.text).length,
      headings: bodyParagraphs.filter((paragraph) => paragraph.isHeading && paragraph.text).length,
      tables: tables.length,
      figures: figureCount,
      footnotes: footnotes.length,
      references: references.length,
    },
  };
}
