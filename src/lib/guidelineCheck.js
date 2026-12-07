function guidelineFinding({
  severity = "warning",
  location = "提出要領との照合",
  groupKey,
  title,
  original,
  suggestion,
  reason,
}) {
  return {
    id: crypto.randomUUID(),
    category: "提出要領との照合",
    severity,
    location,
    section: null,
    groupKey: groupKey || `guideline::${title}`,
    title,
    original,
    suggestion,
    reason,
  };
}

function detectPaperSizeName(pageSetup) {
  if (!pageSetup?.widthMm || !pageSetup?.heightMm) return null;
  const [shortSide, longSide] = [pageSetup.widthMm, pageSetup.heightMm].sort((a, b) => a - b);
  if (Math.abs(shortSide - 210) <= 4 && Math.abs(longSide - 297) <= 4) return "A4";
  if (
    (Math.abs(shortSide - 182) <= 4 && Math.abs(longSide - 257) <= 4) ||
    (Math.abs(shortSide - 176) <= 4 && Math.abs(longSide - 250) <= 4)
  ) {
    return "B5";
  }
  return `${pageSetup.widthMm}×${pageSetup.heightMm}mm`;
}

function getPrimaryBodyFont(meta) {
  if (!meta) return null;
  const entries = Object.entries(meta.fontCounts ?? {}).sort((a, b) => b[1] - a[1]);
  if (entries.length > 0 && entries[0][1] >= 2) return entries[0][0];
  return meta.defaultFont || (entries[0]?.[0] ?? null);
}

function getPrimaryBodyFontSize(meta) {
  if (!meta) return null;
  const entries = Object.entries(meta.fontSizeCounts ?? {}).sort((a, b) => b[1] - a[1]);
  if (entries.length > 0 && entries[0][1] >= 2) return Number(entries[0][0]);
  return meta.defaultFontSize ?? (entries[0] ? Number(entries[0][0]) : null);
}

function fontMatchesFamily(fontName, expectedFamily) {
  const lower = String(fontName ?? "").toLowerCase();
  if (expectedFamily === "mincho") {
    return /明朝|mincho|serif|ryumin|shippori/.test(lower);
  }
  if (expectedFamily === "gothic") {
    return /ゴシック|gothic|meiryo|メイリオ|sans|yu gothic|hiragino/.test(lower);
  }
  return true;
}

export function checkGuidelineCompliance(document, guidelines) {
  if (!guidelines) return [];
  const findings = [];
  const passed = [];
  const manualReminders = [];
  const meta = document.metadata;
  const sourceLabel = guidelines.sourceName ? `提出要領（${guidelines.sourceName}）` : "提出要領";

  // 1. 文字数（下限・上限）
  const chars = document.stats?.characters ?? 0;
  const minChars = Number(guidelines.minCharacters);
  const maxChars = Number(guidelines.maxCharacters);
  if (Number.isFinite(minChars) && minChars > 0) {
    if (chars < minChars) {
      findings.push(
        guidelineFinding({
          severity: "important",
          groupKey: "guideline::min-characters",
          title: `提出要領の文字数下限に約${(minChars - chars).toLocaleString()}文字不足しています`,
          original: `論文の本文文字数：${chars.toLocaleString()}文字\n${sourceLabel}の指定：${minChars.toLocaleString()}文字以上`,
          suggestion: "図表や参考文献を含めるかは要領の計算基準を確認し、不足している場合は考察や説明を補ってください。",
          reason: "読み込んだ提出要領の文字数条件と、Word本文から抽出した文字数を比較しています。",
        }),
      );
    } else {
      passed.push(`文字数下限（${chars.toLocaleString()}字 ≥ ${minChars.toLocaleString()}字）`);
    }
  }
  if (Number.isFinite(maxChars) && maxChars > 0) {
    if (chars > maxChars) {
      findings.push(
        guidelineFinding({
          severity: "warning",
          groupKey: "guideline::max-characters",
          title: `提出要領の文字数上限を約${(chars - maxChars).toLocaleString()}文字超えています`,
          original: `論文の本文文字数：${chars.toLocaleString()}文字\n${sourceLabel}の指定：${maxChars.toLocaleString()}文字以内`,
          suggestion: "重複する説明や冗長な表現を整理し、指定文字数内に収まるか確認してください。",
          reason: "読み込んだ提出要領の文字数上限と比較しています。",
        }),
      );
    } else {
      passed.push(`文字数上限（${chars.toLocaleString()}字 ≤ ${maxChars.toLocaleString()}字）`);
    }
  }

  // 2. 用紙サイズ
  if (guidelines.paperSize && meta?.pageSetup) {
    const actualPaper = detectPaperSizeName(meta.pageSetup);
    if (actualPaper && actualPaper !== guidelines.paperSize) {
      findings.push(
        guidelineFinding({
          severity: "important",
          groupKey: "guideline::paper-size",
          title: `用紙サイズが提出要領と異なります（現在：${actualPaper}／指定：${guidelines.paperSize}）`,
          original: `Wordのページ設定：${actualPaper}（${meta.pageSetup.widthMm}×${meta.pageSetup.heightMm}mm）`,
          suggestion: `Wordの「レイアウト」→「サイズ」から ${guidelines.paperSize} に変更してください。`,
          reason: "提出要領で指定された用紙サイズと、Wordファイルのセクション設定を照合しています。",
        }),
      );
    } else if (actualPaper === guidelines.paperSize) {
      passed.push(`用紙サイズ（${actualPaper}）`);
    }
  }

  // 3. 余白
  if (guidelines.marginsMm && meta?.pageSetup?.marginsMm) {
    const labels = { top: "上", bottom: "下", left: "左", right: "右" };
    const diffs = [];
    for (const [side, expected] of Object.entries(guidelines.marginsMm)) {
      if (expected === null || expected === undefined) continue;
      const actual = meta.pageSetup.marginsMm[side];
      if (actual === null || actual === undefined) continue;
      if (Math.abs(actual - expected) > 2) {
        diffs.push(`${labels[side]}：現在 ${actual}mm（要領 ${expected}mm）`);
      }
    }
    if (diffs.length > 0) {
      findings.push(
        guidelineFinding({
          severity: "warning",
          groupKey: "guideline::margins",
          title: "余白設定が提出要領と異なる可能性があります",
          original: diffs.join("\n"),
          suggestion: "Wordの「レイアウト」→「余白」→「ユーザー設定の余白」から、要領通りのmm設定になっているか確認してください。",
          reason: "Wordの余白設定（±2mmの端数誤差を許容）と提出要領の指定値を比較しています。",
        }),
      );
    } else {
      passed.push("余白設定");
    }
  }

  // 4. 本文フォント
  if (guidelines.preferredFont) {
    const primaryFont = getPrimaryBodyFont(meta);
    if (primaryFont) {
      if (!fontMatchesFamily(primaryFont, guidelines.preferredFont)) {
        findings.push(
          guidelineFinding({
            severity: "warning",
            groupKey: "guideline::font",
            title: `本文フォントが提出要領と異なる可能性（現在：${primaryFont}／指定：${guidelines.preferredFontLabel || guidelines.preferredFont}）`,
            original: `検出された主な本文フォント：${primaryFont}`,
            suggestion: `Wordの「標準」スタイルまたは本文全体のフォントを、要領の指定（${guidelines.preferredFontLabel || guidelines.preferredFont}）に合わせてください。`,
            reason: "Wordの既定スタイルおよび本文段落のフォント設定と、提出要領の書体指定を照合しています。",
          }),
        );
      } else {
        passed.push(`本文フォント（${primaryFont}）`);
      }
    }
  }

  // 5. 本文文字サイズ
  if (guidelines.preferredFontSize) {
    const primarySize = getPrimaryBodyFontSize(meta);
    if (primarySize !== null) {
      if (Math.abs(primarySize - guidelines.preferredFontSize) >= 0.5) {
        findings.push(
          guidelineFinding({
            severity: "warning",
            groupKey: "guideline::font-size",
            title: `本文の文字サイズが提出要領と異なる可能性（現在：${primarySize}pt／指定：${guidelines.preferredFontSize}pt）`,
            original: `検出された主な本文文字サイズ：${primarySize}pt`,
            suggestion: `Wordの「標準」スタイルまたは本文の文字サイズを ${guidelines.preferredFontSize}pt に揃えてください。`,
            reason: "Wordの既定スタイルおよび本文段落の文字サイズと、提出要領の指定を照合しています。",
          }),
        );
      } else {
        passed.push(`本文文字サイズ（${primarySize}pt）`);
      }
    }
  }

  // 6. 必須要素
  const req = guidelines.requiredItems ?? {};
  const earlyText = (document.paragraphs ?? []).slice(0, 20).map((p) => p.text).join("\n");
  const allHeadingsText = (document.headings ?? []).map((h) => h.text).join("\n");

  if (req.pageNumbers && meta) {
    if (meta.hasPageNumbers) {
      passed.push("ページ番号設定");
    } else {
      findings.push(
        guidelineFinding({
          severity: "warning",
          groupKey: "guideline::page-numbers",
          title: "提出要領にある「ページ番号」が検出されませんでした",
          original: "ヘッダー・フッター内にWordのページ番号フィールドが見つかりませんでした。",
          suggestion: "Wordの「挿入」→「ページ番号」でページ番号を設定してください（表紙のみ非表示にする指定も要領で確認してください）。",
          reason: "提出要領にページ番号に関する記載があるため確認しています。",
        }),
      );
    }
  }

  if (req.toc) {
    const hasToc = Boolean(meta?.hasToc) || /目次|table\s+of\s+contents/i.test(`${allHeadingsText}\n${earlyText}`);
    if (hasToc) {
      passed.push("目次");
    } else {
      findings.push(
        guidelineFinding({
          severity: "warning",
          groupKey: "guideline::toc",
          title: "提出要領にある「目次」が検出されませんでした",
          original: "目次フィールドや「目次」の見出しが見つかりませんでした。",
          suggestion: "提出要領で目次が必要な場合は、Wordの「参考資料」→「目次」から自動生成してください。",
          reason: "提出要領に「目次」の記載があるため確認しています。",
        }),
      );
    }
  }

  if (req.abstract) {
    const hasAbstract = /要旨|要約|アブストラクト|\babstract\b/i.test(`${allHeadingsText}\n${earlyText}`);
    if (hasAbstract) {
      passed.push("要旨・要約");
    } else {
      findings.push(
        guidelineFinding({
          severity: "warning",
          groupKey: "guideline::abstract",
          title: "提出要領にある「要旨・要約」が検出されませんでした",
          original: "文書冒頭や見出しに「要旨」「要約」「Abstract」が見つかりませんでした。",
          suggestion: "要旨が別ファイル提出か本文冒頭に含めるかを要領で確認し、必要であれば追加してください。",
          reason: "提出要領に要旨・要約に関する記載があるため確認しています。",
        }),
      );
    }
  }

  if (req.references) {
    if ((document.references?.length ?? 0) > 0) {
      passed.push("参考文献一覧");
    } else {
      findings.push(
        guidelineFinding({
          severity: "important",
          groupKey: "guideline::references",
          title: "提出要領にある「参考文献一覧」が検出されませんでした",
          original: "参考文献の見出し以降に文献情報が見つかりませんでした。",
          suggestion: "末尾に「参考文献」の見出しを設け、参照した文献を一覧にしてください。",
          reason: "提出要領に参考文献に関する記載があるため確認しています。",
        }),
      );
    }
  }

  if (req.titlePage) {
    manualReminders.push("表紙（タイトル・学籍番号・氏名・指導教員名・提出年度などの記載要件）");
  }
  if (guidelines.citationStyle) {
    manualReminders.push(`引用・参考文献の指定形式（${guidelines.citationStyle}）への準拠`);
  }

  if (manualReminders.length > 0) {
    findings.push(
      guidelineFinding({
        severity: "info",
        groupKey: "guideline::manual-items",
        title: "提出要領に記載があり、目視確認が必要な項目",
        original: manualReminders.map((item) => `・${item}`).join("\n"),
        suggestion: "これらの項目は自動判定できないため、提出前に要領と照らし合わせて自分で確認してください。",
        reason: `${sourceLabel}から抽出した確認項目です。`,
      }),
    );
  }

  if (passed.length > 0) {
    findings.push(
      guidelineFinding({
        severity: "info",
        groupKey: "guideline::passed-summary",
        title: `提出要領との適合を確認できた項目（${passed.length}項目）`,
        original: passed.map((item) => `✓ ${item}`).join("\n"),
        suggestion: "上記の項目は読み込んだ提出要領の条件を満たしています。",
        reason: `${sourceLabel}から自動抽出した条件との照合結果です。抽出されなかった細部（行間・提出ファイル名など）は要領の原文も確認してください。`,
      }),
    );
  }

  return findings;
}
