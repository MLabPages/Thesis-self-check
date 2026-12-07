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
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      "pdfjs-dist/build/pdf.worker.min.mjs",
      import.meta.url,
    ).toString();
  }
  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjs.getDocument({ data });
  const pdf = await loadingTask.promise;
  try {
    const pages = Math.min(pdf.numPages, MAX_PDF_PAGES);
    const chunks = [];
    for (let pageNum = 1; pageNum <= pages; pageNum += 1) {
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text) chunks.push(text);
    }
    return chunks.join("\n");
  } finally {
    await pdf.destroy();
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
