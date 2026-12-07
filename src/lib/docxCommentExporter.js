import JSZip from "jszip";

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const COMMENTS_REL_TYPE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";
const COMMENTS_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml";

const SEVERITY_LABELS = {
  important: "優先確認",
  warning: "修正候補",
  info: "補足情報",
};

export function getExportableFindings(findings, resolvedIds = new Set()) {
  return (findings ?? []).filter((finding) => {
    if (resolvedIds.has(finding.id)) return false;
    if (finding.bibliography?.status === "source_verified") return false;
    if (finding.groupKey === "guideline::passed-summary") return false;
    return true;
  });
}

export function resolveTargetParagraphId(finding, documentData) {
  if (finding.paragraphId) return finding.paragraphId;
  const location = String(finding.location ?? "");
  const bodyMatch = location.match(/本文\s*(\d+)段落/);
  if (bodyMatch) return `p${bodyMatch[1]}`;
  const refMatch = location.match(/参考文献\s*(\d+)/);
  if (refMatch) {
    const idx = Number(refMatch[1]) - 1;
    const ref = documentData?.references?.[idx];
    if (ref?.paragraphId) return ref.paragraphId;
  }
  if (finding.section) {
    const heading = (documentData?.headings ?? []).find((h) => h.text === finding.section);
    if (heading?.id) return heading.id;
  }
  return null;
}

function parseXml(text) {
  const xml = new DOMParser().parseFromString(text, "application/xml");
  if (xml.querySelector("parsererror")) {
    throw new Error("Word文書のXMLを読み取れませんでした。");
  }
  return xml;
}

function collectParagraphNodes(node, out) {
  for (const child of node.children) {
    if (child.localName === "p") {
      out.push(child);
    } else if (child.localName === "sdt" || child.localName === "sdtContent") {
      collectParagraphNodes(child, out);
    }
  }
}

// ranges をもとに、前後文脈付きのリッチテキスト（赤太字セグメント）を作成する
export function buildSnippetSegments(original, ranges) {
  if (!original || !Array.isArray(ranges) || ranges.length === 0) return null;
  const text = String(original);
  const validRanges = ranges
    .filter(([s, e]) => Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > s && e <= text.length)
    .sort((a, b) => a[0] - b[0])
    .slice(0, 4);
  if (validRanges.length === 0) return null;

  const segments = [{ text: "該当箇所：", highlight: false }];
  validRanges.forEach(([start, end], index) => {
    if (index > 0) segments.push({ text: " ／ ", highlight: false });
    const ctxStart = Math.max(0, start - 12);
    const ctxEnd = Math.min(text.length, end + 12);
    const prefix = (ctxStart > 0 ? "…" : "") + text.slice(ctxStart, start);
    const hit = text.slice(start, end);
    const suffix = text.slice(end, ctxEnd) + (ctxEnd < text.length ? "…" : "");
    if (prefix) segments.push({ text: prefix, highlight: false });
    segments.push({ text: hit, highlight: true });
    if (suffix) segments.push({ text: suffix, highlight: false });
  });
  return segments;
}

function buildCommentParagraphs(finding) {
  const severity = SEVERITY_LABELS[finding.severity] ?? "確認";
  const paragraphs = [
    [{ text: `[${severity} / ${finding.category}] ${finding.title}`, highlight: false }],
  ];
  const snippetSegments = buildSnippetSegments(finding.original, finding.ranges);
  if (snippetSegments) {
    paragraphs.push(snippetSegments);
  }
  if (finding.suggestion) {
    paragraphs.push([{ text: `対応案：${finding.suggestion}`, highlight: false }]);
  }
  if (finding.reason) {
    paragraphs.push([{ text: `理由：${finding.reason}`, highlight: false }]);
  }
  return paragraphs;
}

function appendCommentElement(commentsXml, id, richParagraphs, dateIso) {
  const comment = commentsXml.createElementNS(WORD_NS, "w:comment");
  comment.setAttributeNS(WORD_NS, "w:id", String(id));
  comment.setAttributeNS(WORD_NS, "w:author", "論文セルフチェック");
  comment.setAttributeNS(WORD_NS, "w:initials", "SC");
  comment.setAttributeNS(WORD_NS, "w:date", dateIso);

  for (const segments of richParagraphs) {
    const p = commentsXml.createElementNS(WORD_NS, "w:p");
    for (const seg of segments) {
      const r = commentsXml.createElementNS(WORD_NS, "w:r");
      if (seg.highlight) {
        const rPr = commentsXml.createElementNS(WORD_NS, "w:rPr");
        const b = commentsXml.createElementNS(WORD_NS, "w:b");
        const color = commentsXml.createElementNS(WORD_NS, "w:color");
        color.setAttributeNS(WORD_NS, "w:val", "C00000");
        rPr.appendChild(b);
        rPr.appendChild(color);
        r.appendChild(rPr);
      }
      const t = commentsXml.createElementNS(WORD_NS, "w:t");
      t.setAttributeNS(XML_NS, "xml:space", "preserve");
      t.textContent = seg.text;
      r.appendChild(t);
      p.appendChild(r);
    }
    comment.appendChild(p);
  }
  commentsXml.documentElement.appendChild(comment);
}

function runPlainText(runNode) {
  let text = "";
  for (const child of runNode.getElementsByTagNameNS(WORD_NS, "*")) {
    if (child.localName === "t") text += child.textContent ?? "";
    if (child.localName === "tab") text += "\t";
    if (child.localName === "br" || child.localName === "cr") text += "\n";
  }
  return text;
}

// 段落内の ranges に対応する開始ラン・終了ランを特定する（見つからない場合は null）
function findTargetRunSpan(paragraphNode, ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return null;
  const [targetStart, targetEnd] = ranges[0];
  if (!Number.isInteger(targetStart) || !Number.isInteger(targetEnd) || targetEnd <= targetStart) {
    return null;
  }

  const directRuns = [...paragraphNode.children].filter((child) => child.localName === "r");
  if (directRuns.length === 0) return null;

  const rawFull = directRuns.map(runPlainText).join("");
  const leadingTrim = rawFull.length - rawFull.trimStart().length;
  const adjustedStart = targetStart + leadingTrim;
  const adjustedEnd = targetEnd + leadingTrim;

  let cursor = 0;
  let startRun = null;
  let endRun = null;
  for (const run of directRuns) {
    const len = runPlainText(run).length;
    const runStart = cursor;
    const runEnd = cursor + len;
    if (len > 0 && runEnd > adjustedStart && runStart < adjustedEnd) {
      if (!startRun) startRun = run;
      endRun = run;
    }
    cursor = runEnd;
  }
  return startRun && endRun ? { startRun, endRun } : null;
}

function attachCommentToParagraph(docXml, paragraphNode, commentId, ranges = null) {
  const start = docXml.createElementNS(WORD_NS, "w:commentRangeStart");
  start.setAttributeNS(WORD_NS, "w:id", String(commentId));

  const end = docXml.createElementNS(WORD_NS, "w:commentRangeEnd");
  end.setAttributeNS(WORD_NS, "w:id", String(commentId));

  const run = docXml.createElementNS(WORD_NS, "w:r");
  const rPr = docXml.createElementNS(WORD_NS, "w:rPr");
  const rStyle = docXml.createElementNS(WORD_NS, "w:rStyle");
  rStyle.setAttributeNS(WORD_NS, "w:val", "CommentReference");
  rPr.appendChild(rStyle);
  const ref = docXml.createElementNS(WORD_NS, "w:commentReference");
  ref.setAttributeNS(WORD_NS, "w:id", String(commentId));
  run.appendChild(rPr);
  run.appendChild(ref);

  const span = findTargetRunSpan(paragraphNode, ranges);
  if (span) {
    paragraphNode.insertBefore(start, span.startRun);
    paragraphNode.insertBefore(end, span.endRun.nextSibling);
    paragraphNode.insertBefore(run, end.nextSibling);
    return;
  }

  // フォールバック：段落全体をコメント範囲にする
  const firstChild = paragraphNode.firstElementChild;
  if (firstChild && firstChild.localName === "pPr") {
    paragraphNode.insertBefore(start, firstChild.nextSibling);
  } else {
    paragraphNode.insertBefore(start, paragraphNode.firstChild);
  }
  paragraphNode.appendChild(end);
  paragraphNode.appendChild(run);
}

function ensureContentTypesHasComments(contentTypesXml) {
  const overrides = [...contentTypesXml.getElementsByTagNameNS(CONTENT_TYPES_NS, "Override")];
  const exists = overrides.some((el) => el.getAttribute("PartName") === "/word/comments.xml");
  if (exists) return;
  const override = contentTypesXml.createElementNS(CONTENT_TYPES_NS, "Override");
  override.setAttribute("PartName", "/word/comments.xml");
  override.setAttribute("ContentType", COMMENTS_CONTENT_TYPE);
  contentTypesXml.documentElement.appendChild(override);
}

function ensureRelsHasComments(relsXml) {
  const rels = [...relsXml.getElementsByTagNameNS(RELS_NS, "Relationship")];
  const exists = rels.some((el) => el.getAttribute("Type") === COMMENTS_REL_TYPE);
  if (exists) return;
  let maxNum = 0;
  for (const rel of rels) {
    const match = String(rel.getAttribute("Id") ?? "").match(/^rId(\d+)$/i);
    if (match) maxNum = Math.max(maxNum, Number(match[1]));
  }
  const nextRel = relsXml.createElementNS(RELS_NS, "Relationship");
  nextRel.setAttribute("Id", `rId${maxNum + 1}`);
  nextRel.setAttribute("Type", COMMENTS_REL_TYPE);
  nextRel.setAttribute("Target", "comments.xml");
  relsXml.documentElement.appendChild(nextRel);
}

export async function exportCommentedDocx(file, documentData, findings, resolvedIds = new Set()) {
  const targetFindings = getExportableFindings(findings, resolvedIds);
  if (targetFindings.length === 0) {
    throw new Error("Wordに書き出す未確認の指摘がありません。");
  }

  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const documentEntry = zip.file("word/document.xml");
  if (!documentEntry) throw new Error("有効なWord文書ではありません。");

  const [documentXmlText, commentsXmlText, contentTypesText, relsText] = await Promise.all([
    documentEntry.async("text"),
    zip.file("word/comments.xml")?.async("text"),
    zip.file("[Content_Types].xml")?.async("text"),
    zip.file("word/_rels/document.xml.rels")?.async("text"),
  ]);

  const docXml = parseXml(documentXmlText);
  const body = docXml.getElementsByTagNameNS(WORD_NS, "body")[0];
  if (!body) throw new Error("Word文書の本文を読み取れませんでした。");

  const paragraphNodes = [];
  collectParagraphNodes(body, paragraphNodes);
  if (paragraphNodes.length === 0) {
    throw new Error("コメントを挿入できる段落が見つかりませんでした。");
  }

  const paragraphMap = new Map();
  paragraphNodes.forEach((node, index) => {
    paragraphMap.set(`p${index + 1}`, node);
  });
  const firstNonEmptyParagraph =
    paragraphNodes.find((node) => (node.textContent ?? "").trim().length > 0) ?? paragraphNodes[0];

  const commentsXml = commentsXmlText
    ? parseXml(commentsXmlText)
    : parseXml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments xmlns:w="${WORD_NS}"/>`);

  let nextCommentId = 0;
  for (const existing of commentsXml.getElementsByTagNameNS(WORD_NS, "comment")) {
    const idVal = Number(existing.getAttributeNS(WORD_NS, "id") ?? existing.getAttribute("w:id"));
    if (Number.isFinite(idVal)) nextCommentId = Math.max(nextCommentId, idVal + 1);
  }

  const dateIso = new Date().toISOString();
  const documentWideFindings = [];
  let attachedCount = 0;

  for (const finding of targetFindings) {
    const targetId = resolveTargetParagraphId(finding, documentData);
    const targetNode = targetId ? paragraphMap.get(targetId) : null;
    if (!targetNode) {
      documentWideFindings.push(finding);
      continue;
    }
    const commentId = nextCommentId;
    nextCommentId += 1;
    appendCommentElement(commentsXml, commentId, buildCommentParagraphs(finding), dateIso);
    attachCommentToParagraph(docXml, targetNode, commentId, finding.ranges);
    attachedCount += 1;
  }

  // 文書全体の指摘は先頭段落にまとめて読みやすく1件のコメントにする
  if (documentWideFindings.length > 0) {
    const commentId = nextCommentId;
    nextCommentId += 1;
    const summaryParagraphs = [
      [{ text: `【文書全体・提出要領の確認事項（${documentWideFindings.length}件）】`, highlight: false }],
      ...documentWideFindings.map((finding, idx) => {
        const severity = SEVERITY_LABELS[finding.severity] ?? "確認";
        return [{ text: `${idx + 1}. [${severity}] ${finding.title}：${finding.suggestion}`, highlight: false }];
      }),
    ];
    appendCommentElement(commentsXml, commentId, summaryParagraphs, dateIso);
    attachCommentToParagraph(docXml, firstNonEmptyParagraph, commentId);
    attachedCount += 1;
  }

  const serializer = new XMLSerializer();
  zip.file("word/document.xml", serializer.serializeToString(docXml));
  zip.file("word/comments.xml", serializer.serializeToString(commentsXml));

  if (contentTypesText) {
    const contentTypesXml = parseXml(contentTypesText);
    ensureContentTypesHasComments(contentTypesXml);
    zip.file("[Content_Types].xml", serializer.serializeToString(contentTypesXml));
  }

  if (relsText) {
    const relsXml = parseXml(relsText);
    ensureRelsHasComments(relsXml);
    zip.file("word/_rels/document.xml.rels", serializer.serializeToString(relsXml));
  } else {
    zip.file(
      "word/_rels/document.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${RELS_NS}"><Relationship Id="rId1" Type="${COMMENTS_REL_TYPE}" Target="comments.xml"/></Relationships>`,
    );
  }

  const blob = await zip.generateAsync({
    type: "blob",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  const baseName = file.name.replace(/\.docx$/i, "");
  return {
    blob,
    fileName: `${baseName}_セルフチェック済み.docx`,
    commentCount: attachedCount,
    findingCount: targetFindings.length,
  };
}
