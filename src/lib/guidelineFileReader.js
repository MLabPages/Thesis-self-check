import JSZip from "jszip";

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MAX_GUIDELINE_FILE_SIZE = 20 * 1024 * 1024;
const MAX_PDF_PAGES = 30;

async function extractDocxPlainText(file) {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const documentEntry = zip.file("word/document.xml");
  if (!documentEntry) throw new Error("有効なWordファイルではありません。");
  const xmlText = await documentEntry.async("text");
  const xml = new DOMParser().parseFromString(xmlText, "application/xml");
  if (xml.querySelector("parsererror")) {
    throw new Error("WordファイルのXMLを読み取れませんでした。");
  }
  const paragraphs = [...xml.getElementsByTagNameNS(WORD_NS, "p")];
  const lines = [];
  for (const paragraph of paragraphs) {
    let line = "";
    for (const child of paragraph.getElementsByTagNameNS(WORD_NS, "*")) {
      if (child.localName === "t") line += child.textContent ?? "";
      if (child.localName === "tab") line += " ";
      if (child.localName === "br" || child.localName === "cr") line += "\n";
    }
    const trimmed = line.trim();
    if (trimmed) lines.push(trimmed);
  }
  return lines.join("\n");
}

async function extractPdfPlainText(file) {
  const pdfjs = await import("pdfjs-dist");
  if (!globalThis.pdfjsWorker) {
    globalThis.pdfjsWorker = await import("pdfjs-dist/build/pdf.worker.mjs");
  }
  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjs.getDocument({
    data,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  let pdf = null;
  try {
    pdf = await loadingTask.promise;
    const pages = Math.min(pdf.numPages, MAX_PDF_PAGES);
    const chunks = [];
    for (let pageNum = 1; pageNum <= pages; pageNum += 1) {
      const page = await pdf.getPage(pageNum);
      try {
        const content = await page.getTextContent();
        let text = "";
        let previousY = null;
        for (const item of content.items) {
          if (!("str" in item) || typeof item.str !== "string") continue;
          const y = item.transform?.[5];
          if (
            previousY !== null &&
            typeof y === "number" &&
            Math.abs(y - previousY) > 3 &&
            !text.endsWith("\n")
          ) {
            text += "\n";
          }
          text += `${item.str}${item.hasEOL ? "\n" : " "}`;
          if (typeof y === "number") previousY = y;
        }
        const cleaned = text
          .split("\n")
          .map((line) => line.replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .join("\n");
        if (cleaned) chunks.push(cleaned);
      } finally {
        if (typeof page.cleanup === "function") page.cleanup();
      }
    }
    return chunks.join("\n");
  } finally {
    try {
      if (loadingTask && typeof loadingTask.destroy === "function") {
        await loadingTask.destroy();
      } else if (pdf && typeof pdf.destroy === "function") {
        await pdf.destroy();
      }
    } catch {
      /* 破棄時のエラーは無視する */
    }
  }
}

export async function readGuidelineFile(file) {
  if (!file) throw new Error("提出要領ファイルを選択してください。");
  if (file.size > MAX_GUIDELINE_FILE_SIZE) {
    throw new Error("提出要領ファイルは20MB以下にしてください。");
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".pdf") || file.type === "application/pdf") {
    const text = await extractPdfPlainText(file);
    if (!text.trim()) {
      throw new Error("PDFから文字を読み取れませんでした（画像のみのPDFは未対応です）。テキストを貼り付けてご利用ください。");
    }
    return text;
  }
  if (
    lower.endsWith(".docx") ||
    file.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return extractDocxPlainText(file);
  }
  if (lower.endsWith(".txt") || lower.endsWith(".md") || file.type.startsWith("text/")) {
    return file.text();
  }
  throw new Error("提出要領は .pdf / .docx / .txt 形式に対応しています。");
}
