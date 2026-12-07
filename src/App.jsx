import { useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Books,
  CaretDown,
  CaretRight,
  Check,
  ClipboardText,
  Clock,
  DownloadSimple,
  FileDoc,
  FileMagnifyingGlass,
  Funnel,
  GearSix,
  Info,
  ListChecks,
  LockKey,
  MagnifyingGlass,
  Quotes,
  ShieldCheck,
  Table,
  TextAa,
  TreeStructure,
  UploadSimple,
  Warning,
  X,
  ChartBar,
} from "@phosphor-icons/react";
import { parseDocx } from "./lib/docxParser";
import { runLocalChecks } from "./lib/localChecks";
import { requestAiReview } from "./lib/aiClient";
import { verifyBibliography } from "./lib/bibliographyClient";
import { analyzeSections } from "./lib/structureAnalysis";
import { buildReviewPrompt } from "./lib/reviewPrompt";
import { readGuidelineFile } from "./lib/guidelineFileReader";
import { parseGuidelinesText } from "./lib/guidelinesParser";
import { exportCommentedDocx, getExportableFindings } from "./lib/docxCommentExporter";
import {
  clearAllSavedGuidelines,
  loadSavedGuidelinesState,
  persistSavedGuidelinesState,
  removeSavedGuideline,
  upsertSavedGuideline,
} from "./lib/guidelineStorage";

const MAX_FILE_SIZE = 100 * 1024 * 1024;

const CHECKS = [
  {
    id: "format",
    label: "書式・提出形式",
    short: "書式",
    description: "見出し構造、Wordコメント・変更履歴の残り、ページ番号やフォント混在を確認",
    details: [
      "未削除のWordコメント・変更履歴の検出",
      "見出しスタイルの有無、見出しレベル・章節番号の飛び",
      "ページ番号フィールドの有無、本文フォント・文字サイズの混在",
      "提出要件（最低文字数）との照合（任意設定時）",
      "表紙・余白・目次内容など提出要項の細部は本人が確認",
    ],
    icon: FileDoc,
  },
  {
    id: "writing",
    label: "誤字脱字・文章表現",
    short: "文章",
    description: "未完成メモ、句読点・括弧の崩れ、口語表現、表記ゆれ、文体の混在などを確認",
    details: [
      "TODO・（仮）・〇〇など未完成メモの消し忘れ候補",
      "句読点（、。／，．）や文体（です・ます／である）の混在・指定違反",
      "括弧の全角半角不一致・閉じ忘れ、助詞・句読点の重複、同じ文の繰り返し",
      "口語・話し言葉表現、登録した用語の表記ゆれ、構造が複雑な文の候補",
    ],
    icon: TextAa,
  },
  {
    id: "logic",
    label: "構成・論理展開",
    short: "構成",
    description: "研究目的・結論の有無、RQや仮説の回収、章ごとの分量バランスを確認",
    details: [
      "研究目的・結論に関する記述の有無",
      "前半で立てたRQ・仮説・研究課題が後半で回収されているか",
      "先行研究と結果・考察の章別文字数バランス",
      "論理展開の説得力・妥当性は本人が確認",
    ],
    icon: TreeStructure,
  },
  {
    id: "figures",
    label: "図表",
    short: "図表",
    description: "図表キャプションと本文参照の対応、欠番、出典表記を確認",
    details: [
      "キャプションと本文参照の双方向突合（未参照の図表・キャプション漏れ）",
      "本文中の図表番号の欠番候補（章別番号は対象外）",
      "キャプション前後の出典・自作表記",
      "図表の配置・見やすさ・数値の正確さは本人が確認",
    ],
    icon: ChartBar,
  },
  {
    id: "citations",
    label: "引用・参考文献",
    short: "引用",
    description: "本文引用と参考文献一覧の突合、出典不足候補、書誌情報・Web原典の照合",
    details: [
      "本文中の引用（著者・年）と参考文献一覧の双方向突合",
      "定義や先行研究・議論を紹介する文の出典不足候補、発行年の記載確認",
      "Crossref・CiNii Researchとの書誌情報照合（外部送信あり）",
      "URL付きWeb資料・PDFの題名、発行元、年を原典と比較（n.d.対応）",
      "一致を確認できなくても、文献が存在しないとは判定しません",
    ],
    icon: Quotes,
  },
  {
    id: "ethics",
    label: "研究倫理・個人情報",
    short: "倫理",
    description: "メールアドレス・電話番号・学籍番号の候補を検出",
    details: [
      "メールアドレス・電話番号・学籍番号の候補",
      "氏名・掲載同意・匿名化の適切さは本人が確認",
      "剽窃・転載許可・生成AI利用の申告は自動判定しません",
    ],
    icon: ShieldCheck,
  },
  {
    id: "completion",
    label: "研究内容・妥当性",
    short: "妥当性",
    description: "調査設計の不足要素、考察と先行研究の接続、限界の記述、過大一般化を確認",
    details: [
      "調査設計の5要素（対象・人数・時期・手続き・分析手法）の不足特定",
      "考察での先行研究との照合、研究の限界・今後の課題への言及有無",
      "断定的・過大一般化表現、背景の数値主張に対する出典漏れ候補",
      "箇条書きや個人的経験の表現に関する確認候補",
      "研究内容の正しさ・新規性・妥当性は自動判定しません",
    ],
    icon: ClipboardText,
  },
];

function Checkbox({ checked, onChange, label }) {
  return (
    <button
      className={`checkbox ${checked ? "is-checked" : ""}`}
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation();
        onChange();
      }}
    >
      {checked && <Check size={17} weight="bold" />}
    </button>
  );
}

function SiteHeader() {
  return (
    <header className="site-header">
      <div className="brand">
        <h1>論文セルフチェック</h1>
        <p>提出前に、自分の論文を客観的にチェックできます。</p>
      </div>
      <div className="header-privacy">
        <ShieldCheck size={29} />
        <p>
          <strong>プライバシー保護：</strong>
          Wordファイルはブラウザ内で解析し、
          <br />
          元ファイルを外部へ送信・保存しません。
        </p>
      </div>
    </header>
  );
}

function CopyButton({
  text,
  label = "原文をコピー",
  title = "コピーした文をWordの検索（Ctrl+F）に貼り付けると該当箇所へ移動できます",
  className = "copy-button",
  getText,
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className={className}
      type="button"
      title={title}
      onClick={async () => {
        try {
          const content = typeof getText === "function" ? getText() : text;
          await navigator.clipboard.writeText(content);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 2000);
        } catch {
          /* クリップボードが使えない環境では何もしない */
        }
      }}
    >
      <ClipboardText size={14} />
      {copied ? "コピーしました" : label}
    </button>
  );
}

function HighlightedText({ text, ranges }) {
  if (!Array.isArray(ranges) || ranges.length === 0) return text;
  const parts = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end > text.length) continue;
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <mark className="finding-highlight" key={start}>
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts;
}

function ApaReference({ apa }) {
  return (
    <section className="apa-reference" aria-label="APA第7版の記載例">
      <div className="comparison-label">
        <b>APA第7版の記載例</b>
        <CopyButton text={apa.text} label="APA形式をコピー" title="引用例をテキストとしてコピーします" />
      </div>
      <p>{apa.prefix}<em>{apa.journal}</em>{apa.tail}{apa.doi && <> <a href={apa.doi} target="_blank" rel="noreferrer">{apa.doi}</a></>}</p>
      {apa.paginationUnknown && <small>掲載ページ・記事番号は取得できませんでした。</small>}
    </section>
  );
}

function ResultGuidance({ findings, resolvedCount, pending, incomplete }) {
  const important = findings.filter((finding) => finding.severity === "important").length;
  const warnings = findings.filter((finding) => finding.severity === "warning").length;
  const infos = findings.filter((finding) => finding.severity === "info").length;
  const actionable = findings.filter((finding) => finding.severity !== "info");
  const priorityCategories = [...new Set(
    actionable
      .sort((left, right) => (left.severity === "important" ? 0 : 1) - (right.severity === "important" ? 0 : 1))
      .map((finding) => finding.category),
  )].slice(0, 3);

  return (
    <section className="result-guidance">
      <div>
        <span className="guidance-icon">
          <Check size={22} weight="bold" />
        </span>
      </div>
      <div>
        <h3>{pending ? "基本結果を表示しています" : incomplete ? "照合済みの範囲の結果を表示しています" : findings.length === 0 ? "選択したチェックでは指摘がありません" : actionable.length === 0 ? "補足情報・照合結果を確認してください" : "一度に全部直さなくて大丈夫です"}</h3>
        <p>
          {findings.length === 0
            ? (pending ? "基本チェックでは指摘がありません。追加チェックの完了まで、結果は更新されます。" : "自動検出できる範囲での結果です。未選択の分類や、ページ番号・引用の対応・研究内容などは自分で確認してください。")
            : `まずは優先確認 ${important}件、次に修正候補 ${warnings}件を見ます。補足情報 ${infos}件は、余裕があるときに確認してください。${resolvedCount > 0 ? `（確認済み ${resolvedCount} / ${findings.length}件）` : ""}`}
        </p>
        {priorityCategories.length > 0 && (
          <p className="guidance-next">
            先に見るとよい順番：
            <strong>{priorityCategories.join(" → ")}</strong>
          </p>
        )}
      </div>
    </section>
  );
}

function SectionOverview({ sections, findings, activeSection, onSelectSection }) {
  const [open, setOpen] = useState(true);
  const realSections = sections.filter((section) => section.heading !== "本文");
  if (realSections.length === 0) return null;

  const countBySection = new Map();
  for (const finding of findings) {
    if (!finding.section) continue;
    countBySection.set(finding.section, (countBySection.get(finding.section) ?? 0) + 1);
  }

  return (
    <section className="section-overview" aria-label="章ごとの分量と指摘状況">
      <div className="section-overview-header">
        <button
          type="button"
          className="section-overview-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? <CaretDown size={16} /> : <CaretRight size={16} />}
          <TreeStructure size={18} />
          <strong>章ごとの分量と指摘件数</strong>
          <span>章をクリックするとその章の指摘だけに絞り込めます</span>
        </button>
        {activeSection && (
          <button
            type="button"
            className="section-clear-button"
            onClick={() => onSelectSection(null)}
          >
            章の絞り込みを解除
          </button>
        )}
      </div>
      {open && (
        <div className="section-bars">
          {realSections.map((section) => {
            const count = countBySection.get(section.heading) ?? 0;
            const percent = Math.round(section.ratio * 100);
            const isActive = activeSection === section.heading;
            return (
              <button
                type="button"
                key={section.id}
                className={`section-bar-row ${isActive ? "is-active" : ""}`}
                onClick={() => onSelectSection(isActive ? null : section.heading)}
              >
                <span className="section-bar-name" title={section.heading}>
                  {section.heading}
                </span>
                <span className="section-bar-track" aria-hidden="true">
                  <i style={{ width: `${Math.max(2, percent)}%` }} />
                </span>
                <span className="section-bar-chars">
                  {section.characters.toLocaleString()}字 ({percent}%)
                </span>
                <span className={`section-bar-count ${count > 0 ? "has-issues" : ""}`}>
                  {count}件
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function FindingCard({ finding, isResolved, onToggleResolved }) {
  return (
    <article className={`finding-card severity-${finding.severity} ${isResolved ? "is-resolved" : ""}`}>
      <div className="finding-meta">
        <span>{finding.category}</span>
        <span className="severity-label">
          {finding.bibliography?.status === "source_verified"
            ? "照合済み"
            : { important: "優先確認", warning: "修正候補", info: "補足情報" }[finding.severity] ?? "補足情報"}
        </span>
        <b>{finding.location}</b>
        <button
          type="button"
          className={`resolve-button ${isResolved ? "is-done" : ""}`}
          onClick={() => onToggleResolved(finding.id)}
          aria-pressed={isResolved}
        >
          <Check size={13} weight="bold" />
          {isResolved ? "確認済み" : "確認済みにする"}
        </button>
      </div>
      <h4>{finding.title}</h4>
      <div className="comparison">
        <div>
          <div className="comparison-label">
            <span>確認した箇所</span>
            <CopyButton text={finding.original} />
          </div>
          <p>
            <HighlightedText text={finding.original} ranges={finding.ranges} />
          </p>
        </div>
        <ArrowRight size={20} />
        <div>
          <span>{finding.suggestionLabel ?? "次にやること"}</span>
          <p>{finding.suggestion}</p>
        </div>
      </div>
      {finding.bibliography?.comparisons?.length > 0 && (
        <div className="source-comparisons" aria-label="書誌情報の比較">
          {finding.bibliography.comparisons.map((row) => (
            <div className={`source-comparison state-${row.state}`} key={row.field}>
              <div className="source-comparison-heading">
                <b>{row.field}</b>
                <span>{{ match: "一致", different: "差異あり", unknown: "要確認", supplement: "追記候補" }[row.state]}</span>
              </div>
              <dl>
                <div><dt>参考文献の記載</dt><dd>{row.provided}</dd></div>
                <div>
                  <dt>{finding.suggestionLabel ?? "原典から取得"}</dt>
                  <dd>{row.source}{row.evidence && <small>根拠：{row.evidence}</small>}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>
      )}
      {finding.bibliography?.apa && <ApaReference apa={finding.bibliography.apa} />}
      <p className="finding-reason">
        <Info size={16} />
        {finding.reason}
      </p>
      {finding.bibliography?.links && (
        <div className="bibliography-links">
          {finding.bibliography.links.source && finding.bibliography.links.source !== finding.bibliography.links.doi && (
            <a href={finding.bibliography.links.source} target="_blank" rel="noreferrer">
              {finding.bibliography.bestMatch?.originalUrl || finding.bibliography.status === "manual_source" || finding.bibliography.status?.startsWith("source_") ? "原典を開く" : "原典候補"}
              <ArrowRight size={15} />
            </a>
          )}
          {finding.bibliography.links.doi && (
            <a href={finding.bibliography.links.doi} target="_blank" rel="noreferrer">
              DOIを確認
              <ArrowRight size={15} />
            </a>
          )}
          {finding.bibliography.links.cinii && (
            <a href={finding.bibliography.links.cinii} target="_blank" rel="noreferrer">
              CiNii Research
              <ArrowRight size={15} />
            </a>
          )}
          {finding.bibliography.links.scholar && (
            <a href={finding.bibliography.links.scholar} target="_blank" rel="noreferrer">
              Google Scholarで手動確認
              <ArrowRight size={15} />
            </a>
          )}
        </div>
      )}
    </article>
  );
}

const BATCH_REPLACE_KEYS = new Set([
  "writing::variant-spelling",
  "writing::punctuation-comma-mix",
  "writing::punctuation-period-mix",
  "writing::punctuation-style",
  "writing::ascii-comma",
]);

function CompactFindingRow({ finding, isResolved, onToggleResolved }) {
  const [expanded, setExpanded] = useState(false);
  const severityLabel =
    finding.bibliography?.status === "source_verified"
      ? "照合済み"
      : { important: "優先確認", warning: "修正候補", info: "補足情報" }[finding.severity] ?? "補足情報";

  return (
    <div className={`compact-row severity-${finding.severity} ${isResolved ? "is-resolved" : ""}`}>
      <div className="compact-row-main">
        <button
          type="button"
          className="compact-row-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? <CaretDown size={15} /> : <CaretRight size={15} />}
          <span className="compact-severity">{severityLabel}</span>
          <span className="compact-category">{finding.category}</span>
          <strong className="compact-title">{finding.title}</strong>
          <span className="compact-location">{finding.location}</span>
        </button>
        <button
          type="button"
          className={`resolve-button ${isResolved ? "is-done" : ""}`}
          onClick={() => onToggleResolved(finding.id)}
          aria-pressed={isResolved}
        >
          <Check size={13} weight="bold" />
          {isResolved ? "済" : "確認"}
        </button>
      </div>
      {expanded && (
        <div className="compact-row-detail">
          <FindingCard
            finding={finding}
            isResolved={isResolved}
            onToggleResolved={onToggleResolved}
          />
        </div>
      )}
    </div>
  );
}

function ResultsScreen({ file, documentData, findings, checkedIds, guidelines, bibliography, stageText, onStop, onBack }) {
  const [filter, setFilter] = useState("すべて");
  const [sectionFilter, setSectionFilter] = useState(null);
  const [onlyImportant, setOnlyImportant] = useState(false);
  const [onlyUnresolved, setOnlyUnresolved] = useState(false);
  const [viewMode, setViewMode] = useState("compact");
  const [groupSimilar, setGroupSimilar] = useState(true);
  const [openGroups, setOpenGroups] = useState({});
  const [resolvedIds, setResolvedIds] = useState(() => new Set());
  const [exportState, setExportState] = useState({ busy: false, message: "", error: "" });

  const pending = bibliography.status === "running" || Boolean(stageText);
  const incomplete = ["cancelled", "failed"].includes(bibliography.status);
  const severityOrder = { important: 0, warning: 1, info: 2 };
  const categories = ["すべて", ...new Set(findings.map((finding) => finding.category))];
  const sectionSummaries = useMemo(() => analyzeSections(documentData), [documentData]);
  const exportableCount = useMemo(
    () => getExportableFindings(findings, resolvedIds).length,
    [findings, resolvedIds],
  );
  const batchReplaceFindings = useMemo(
    () => findings.filter((f) => BATCH_REPLACE_KEYS.has(f.groupKey) && !resolvedIds.has(f.id)),
    [findings, resolvedIds],
  );

  const visible = findings
    .filter(
      (finding) =>
        (filter === "すべて" || finding.category === filter) &&
        (!sectionFilter || finding.section === sectionFilter) &&
        (!onlyImportant || finding.severity === "important") &&
        (!onlyUnresolved || !resolvedIds.has(finding.id)),
    )
    .sort((left, right) => (severityOrder[left.severity] ?? 2) - (severityOrder[right.severity] ?? 2));

  const groupedVisible = useMemo(() => {
    if (!groupSimilar) return null;
    const map = new Map();
    for (const finding of visible) {
      const key = finding.groupKey || `${finding.category}::${finding.title}`;
      if (!map.has(key)) {
        map.set(key, { key, items: [] });
      }
      map.get(key).items.push(finding);
    }
    return [...map.values()];
  }, [groupSimilar, visible]);

  const important = findings.filter((finding) => finding.severity === "important").length;
  const resolvedCount = findings.filter((finding) => resolvedIds.has(finding.id)).length;

  function toggleResolved(id) {
    setResolvedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function resolveMany(ids, markDone = true) {
    setResolvedIds((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (markDone) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function handleExportDocx() {
    if (!file) return;
    setExportState({ busy: true, message: "", error: "" });
    try {
      const { blob, fileName, findingCount } = await exportCommentedDocx(
        file,
        documentData,
        findings,
        resolvedIds,
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      setExportState({
        busy: false,
        message: `${findingCount}件の未確認指摘をコメントに付けたWord（${fileName}）を保存しました。`,
        error: "",
      });
    } catch (err) {
      setExportState({
        busy: false,
        message: "",
        error: err.message || "コメント付きWordの作成に失敗しました。",
      });
    }
  }

  return (
    <div className="app-shell">
      <SiteHeader />
      <main className="results-page">
        <div className="results-toolbar">
          <button className="back-button" type="button" onClick={onBack}>
            <ArrowLeft size={19} />
            設定に戻る
          </button>
          <div className="results-toolbar-actions">
            {file && (
              <button
                className="export-docx-button"
                type="button"
                disabled={exportState.busy || exportableCount === 0}
                title="未確認の指摘をWordの吹き出しコメントとして本文の該当箇所に挿入した .docx をブラウザ内で生成します（外部送信なし）"
                onClick={handleExportDocx}
              >
                <DownloadSimple size={17} weight="bold" />
                {exportState.busy
                  ? "Wordを作成中…"
                  : `コメント付きWordを保存（${exportableCount}件）`}
              </button>
            )}
            <CopyButton
              className="print-button"
              label="詳細レビュー用テキストをコピー"
              title="個人情報候補をマスクした章構成・抜粋と4観点の確認プロンプトをコピーします（手元のレビューや相談メモに活用できます）"
              getText={() => buildReviewPrompt(documentData, findings, guidelines)}
            />
            <button
              className="print-button"
              type="button"
              onClick={() => {
                setFilter("すべて");
                setSectionFilter(null);
                setOnlyImportant(false);
                setOnlyUnresolved(false);
                setGroupSimilar(false);
                setViewMode("cards");
                window.setTimeout(() => window.print(), 100);
              }}
            >
              <FileDoc size={17} />
              結果を印刷 / PDFに保存
            </button>
          </div>
        </div>

        {exportState.message && (
          <div className="export-feedback is-success" role="status">
            <Check size={16} weight="bold" />
            {exportState.message}
          </div>
        )}
        {exportState.error && (
          <div className="export-feedback is-error" role="alert">
            <Warning size={16} weight="fill" />
            {exportState.error}
          </div>
        )}

        <div className="results-heading">
          <div>
            <span className="eyebrow">{pending ? "基本チェック完了・追加チェック中" : incomplete ? "基本チェック完了・書誌照合は未完了" : "チェック完了"}</span>
            <h2>{documentData.fileName}</h2>
            <p>元のWordファイルは外部へ送信されていません。</p>
          </div>
          <div className="result-kpis">
            <div>
              <strong>{findings.length}</strong>
              <span>指摘・確認事項</span>
            </div>
            <div>
              <strong>{important}</strong>
              <span>優先して確認</span>
            </div>
            <div>
              <strong>{documentData.stats.characters.toLocaleString()}</strong>
              <span>本文文字数</span>
            </div>
          </div>
        </div>

        <section className="document-overview">
          {[
            [TreeStructure, "見出し", documentData.stats.headings],
            [TextAa, "本文段落", documentData.stats.paragraphs],
            [ChartBar, "図", documentData.stats.figures ?? 0],
            [Table, "表", documentData.stats.tables],
            [Info, "脚注", documentData.stats.footnotes],
            [Books, "参考文献", documentData.stats.references],
          ].map(([Icon, label, value]) => (
            <div key={label}>
              <Icon size={22} />
              <span>{label}</span>
              <strong>{value}</strong>
            </div>
          ))}
        </section>

        <SectionOverview
          sections={sectionSummaries}
          findings={findings}
          activeSection={sectionFilter}
          onSelectSection={setSectionFilter}
        />

        <section className="checked-scope">
          <strong>今回実行した分類：</strong>
          {CHECKS.filter((item) => checkedIds.includes(item.id)).map((item) => item.label).join("・")}
          {guidelines && (
            <>
              <br />
              <strong>照合した提出要領：</strong>
              {guidelines.sourceName || "入力した提出要領"}
              {guidelines.extractedNotes?.length > 0
                ? `（${guidelines.extractedNotes.map((n) => `${n.label}: ${n.value}`).join("／")}）`
                : ""}
            </>
          )}
          <p>自動チェックは修正・確認の候補を提示します。指摘がないことは、提出要件の充足や研究内容の正しさを保証するものではありません。</p>
        </section>

        {bibliography.status !== "idle" && (
          <section className="bibliography-progress" aria-live="polite">
            <p>
              {bibliography.status === "running"
                ? `参考文献を照合しています… ${bibliography.done} / ${bibliography.total}件。基本結果は下で確認できます。`
                : bibliography.status === "cancelled"
                  ? "参考文献の照合を中止しました。未照合の文献が残っています。表示済みの結果は確認できます。"
                  : bibliography.status === "failed"
                    ? "参考文献の照合を完了できませんでした。基本結果と表示済みの照合結果を確認してください。"
                    : "参考文献の照合処理が終了しました。一致・未確認・接続エラーの扱いは各確認事項をご覧ください。"}
            </p>
            {bibliography.status === "running" && <button type="button" onClick={onStop}>照合を中止</button>}
          </section>
        )}
        {stageText && <p className="parsing-note" aria-live="polite">{stageText}</p>}

        <ResultGuidance findings={findings} resolvedCount={resolvedCount} pending={pending} incomplete={incomplete} />

        <div className="results-layout">
          <aside className="filter-panel">
            <div className="filter-title">
              <Funnel size={20} />
              表示する項目
            </div>
            <label className="priority-filter">
              <input type="checkbox" checked={onlyImportant} onChange={(event) => setOnlyImportant(event.target.checked)} />
              優先確認だけ表示
            </label>
            <label className="priority-filter">
              <input type="checkbox" checked={onlyUnresolved} onChange={(event) => setOnlyUnresolved(event.target.checked)} />
              未確認だけ表示（残 {findings.length - resolvedCount}）
            </label>
            <label className="priority-filter">
              <input type="checkbox" checked={groupSimilar} onChange={(event) => setGroupSimilar(event.target.checked)} />
              同じ種類の指摘をまとめる
            </label>
            {categories.map((category) => (
              <button
                className={filter === category ? "is-active" : ""}
                type="button"
                key={category}
                onClick={() => setFilter(category)}
              >
                {category}
                <span>
                  {category === "すべて"
                    ? findings.length
                    : findings.filter((finding) => finding.category === category).length}
                </span>
              </button>
            ))}
            <div className="ai-note">
              <ShieldCheck size={20} />
              <p>
                基本チェックは端末内で実行します。「引用・参考文献」を選ぶと、参考文献の記載を本サービスのサーバーへ送信します。論文・書籍はCrossref・CiNii Researchへ照会します。確認済みのDOIやWeb資料・PDFの記載URLから原典へ接続する場合があります。原典サイトへ参考文献の記載全体は送信しません。元のWordファイルは送信しません。
              </p>
            </div>
          </aside>

          <section className="finding-list">
            <div className="finding-list-title">
              <ListChecks size={23} />
              <h3>{sectionFilter ? `${filter}（${sectionFilter}）` : filter}</h3>
              <span>{visible.length}件</span>
              <div className="view-mode-switch" role="group" aria-label="表示形式の切り替え">
                <button
                  type="button"
                  className={viewMode === "compact" ? "is-active" : ""}
                  onClick={() => setViewMode("compact")}
                >
                  一覧表
                </button>
                <button
                  type="button"
                  className={viewMode === "cards" ? "is-active" : ""}
                  onClick={() => setViewMode("cards")}
                >
                  カード
                </button>
              </div>
            </div>

            {batchReplaceFindings.length > 0 && (
              <div className="batch-replace-banner">
                <div>
                  <strong>Wordの置換（Ctrl+H）で一括修正できる項目が {batchReplaceFindings.length}件あります</strong>
                  <p>
                    {[...new Set(batchReplaceFindings.map((f) => f.title))].slice(0, 4).join(" ／ ")}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => resolveMany(batchReplaceFindings.map((f) => f.id), true)}
                >
                  まとめて確認済みにする
                </button>
              </div>
            )}

            {visible.length === 0 ? (
              <div className="empty-findings">
                <Check size={28} weight="bold" />
                <strong>{onlyImportant || onlyUnresolved || sectionFilter ? "この表示条件に該当する指摘はありません" : pending ? "現在、この分類の指摘はありません" : "この分類で指摘はありません"}</strong>
                <p>最終確認は必ず学生本人と指導教員が行ってください。</p>
              </div>
            ) : groupSimilar && groupedVisible ? (
              groupedVisible.map((group) => {
                if (group.items.length === 1) {
                  const finding = group.items[0];
                  return viewMode === "compact" ? (
                    <CompactFindingRow
                      key={finding.id}
                      finding={finding}
                      isResolved={resolvedIds.has(finding.id)}
                      onToggleResolved={toggleResolved}
                    />
                  ) : (
                    <FindingCard
                      key={finding.id}
                      finding={finding}
                      isResolved={resolvedIds.has(finding.id)}
                      onToggleResolved={toggleResolved}
                    />
                  );
                }
                const first = group.items[0];
                const isOpen = Boolean(openGroups[group.key]);
                const allGroupResolved = group.items.every((item) => resolvedIds.has(item.id));
                return (
                  <div className={`finding-group severity-${first.severity} ${allGroupResolved ? "is-resolved" : ""}`} key={group.key}>
                    <div className="finding-group-bar">
                      <button
                        type="button"
                        className="finding-group-header"
                        aria-expanded={isOpen}
                        onClick={() =>
                          setOpenGroups((current) => ({ ...current, [group.key]: !isOpen }))
                        }
                      >
                        {isOpen ? <CaretDown size={18} /> : <CaretRight size={18} />}
                        <span className="finding-group-category">{first.category}</span>
                        <strong>{first.title}</strong>
                        <span className="finding-group-count">{group.items.length}件</span>
                      </button>
                      <button
                        type="button"
                        className={`resolve-button group-resolve-button ${allGroupResolved ? "is-done" : ""}`}
                        onClick={() =>
                          resolveMany(
                            group.items.map((item) => item.id),
                            !allGroupResolved,
                          )
                        }
                      >
                        <Check size={13} weight="bold" />
                        {allGroupResolved ? "一括解除" : "まとめて確認済み"}
                      </button>
                    </div>
                    {isOpen && (
                      <div className="finding-group-items">
                        {group.items.map((finding) =>
                          viewMode === "compact" ? (
                            <CompactFindingRow
                              key={finding.id}
                              finding={finding}
                              isResolved={resolvedIds.has(finding.id)}
                              onToggleResolved={toggleResolved}
                            />
                          ) : (
                            <FindingCard
                              key={finding.id}
                              finding={finding}
                              isResolved={resolvedIds.has(finding.id)}
                              onToggleResolved={toggleResolved}
                            />
                          ),
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              visible.map((finding) =>
                viewMode === "compact" ? (
                  <CompactFindingRow
                    key={finding.id}
                    finding={finding}
                    isResolved={resolvedIds.has(finding.id)}
                    onToggleResolved={toggleResolved}
                  />
                ) : (
                  <FindingCard
                    key={finding.id}
                    finding={finding}
                    isResolved={resolvedIds.has(finding.id)}
                    onToggleResolved={toggleResolved}
                  />
                ),
              )
            )}
          </section>
        </div>
      </main>
      <footer>
        <ShieldCheck size={18} />
        解析結果はブラウザを閉じると消去されます
      </footer>
    </div>
  );
}

const DEFAULT_REQUIREMENTS = {
  minCharacters: "",
  maxCharacters: "",
  paperSize: "",
  preferredFontSize: "",
  preferredStyle: "auto",
  preferredPunctuation: "auto",
};

export function App() {
  const inputRef = useRef(null);
  const guidelineInputRef = useRef(null);
  const reviewControllerRef = useRef(null);
  const [checkedIds, setCheckedIds] = useState([]);
  const [bibliography, setBibliography] = useState({ status: "idle", done: 0, total: 0 });
  const [file, setFile] = useState(null);
  const [selected, setSelected] = useState(() => CHECKS.map((item) => item.id));
  const [expanded, setExpanded] = useState([]);
  const [showRequirements, setShowRequirements] = useState(false);
  const [savedGuidelines, setSavedGuidelines] = useState(() => loadSavedGuidelinesState());
  const [rememberGuideline, setRememberGuideline] = useState(true);
  const [guidelineText, setGuidelineText] = useState("");
  const [guidelineError, setGuidelineError] = useState("");
  const [guidelineLoading, setGuidelineLoading] = useState(false);
  const [isGuidelineDragging, setIsGuidelineDragging] = useState(false);
  const [guidelines, setGuidelines] = useState(() => {
    const initial = loadSavedGuidelinesState();
    const active = initial.items.find((item) => item.id === initial.activeId);
    return active?.guidelines ?? null;
  });
  const [requirements, setRequirements] = useState(() => {
    const initial = loadSavedGuidelinesState();
    const active = initial.items.find((item) => item.id === initial.activeId);
    return active?.requirements ? { ...DEFAULT_REQUIREMENTS, ...active.requirements } : { ...DEFAULT_REQUIREMENTS };
  });
  const [isDragging, setIsDragging] = useState(false);
  const [status, setStatus] = useState("idle");
  const [stageText, setStageText] = useState("");
  const [error, setError] = useState("");
  const [documentData, setDocumentData] = useState(null);
  const [findings, setFindings] = useState([]);
  const [useAi, setUseAi] = useState(false);
  const aiEnabled = import.meta.env.VITE_AI_REVIEW_ENABLED === "true";

  const allSelected = selected.length === CHECKS.length;
  const selectedChecks = useMemo(
    () => CHECKS.filter((item) => selected.includes(item.id)),
    [selected],
  );

  async function chooseFile(nextFile) {
    if (!nextFile) return;
    setError("");
    setStatus("parsing");
    setStageText("");
    setDocumentData(null);
    setFile(null);
    setFindings([]);

    const isDocx =
      nextFile.name.toLowerCase().endsWith(".docx") ||
      nextFile.type ===
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

    if (!isDocx) {
      setError("Wordファイル（.docx）を選択してください。");
      setStatus("idle");
      return;
    }
    if (nextFile.size > MAX_FILE_SIZE) {
      setError("ファイルサイズは100MB以下にしてください。");
      setStatus("idle");
      return;
    }
    try {
      const parsed = await parseDocx(nextFile);
      setFile(nextFile);
      setDocumentData(parsed);
      setStatus("ready");
    } catch (parseError) {
      setFile(null);
      setStatus("idle");
      setError(parseError.message || "Wordファイルを解析できませんでした。");
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  function toggleCheck(id) {
    setSelected((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id],
    );
    setStatus("idle");
  }

  function toggleAll() {
    setSelected(allSelected ? [] : CHECKS.map((item) => item.id));
    setStatus("idle");
  }

  function toggleDetails(id) {
    setExpanded((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id],
    );
  }

  function applyParsedGuidelines(parsed) {
    const nextRequirements = {
      ...DEFAULT_REQUIREMENTS,
      minCharacters: parsed.minCharacters ? String(parsed.minCharacters) : "",
      maxCharacters: parsed.maxCharacters ? String(parsed.maxCharacters) : "",
      paperSize: parsed.paperSize || "",
      preferredFontSize: parsed.preferredFontSize ? String(parsed.preferredFontSize) : "",
      preferredStyle: parsed.preferredStyle !== "auto" ? parsed.preferredStyle : "auto",
      preferredPunctuation:
        parsed.preferredPunctuation !== "auto" ? parsed.preferredPunctuation : "auto",
    };
    setGuidelines(parsed);
    setRequirements(nextRequirements);
    if (rememberGuideline) {
      setSavedGuidelines((current) => {
        const next = upsertSavedGuideline(current, {
          name: parsed.sourceName,
          guidelines: parsed,
          requirements: nextRequirements,
        });
        persistSavedGuidelinesState(next);
        return next;
      });
    }
  }

  function selectSavedGuideline(entry) {
    setGuidelineError("");
    setGuidelines(entry.guidelines);
    setRequirements({ ...DEFAULT_REQUIREMENTS, ...(entry.requirements ?? {}) });
    setSavedGuidelines((current) => {
      const next = { ...current, activeId: entry.id };
      persistSavedGuidelinesState(next);
      return next;
    });
  }

  function deleteSavedGuideline(id) {
    setSavedGuidelines((current) => {
      const wasActive = current.activeId === id;
      const next = removeSavedGuideline(current, id);
      persistSavedGuidelinesState(next);
      if (wasActive) {
        setGuidelines(null);
        setRequirements({ ...DEFAULT_REQUIREMENTS });
      }
      return next;
    });
  }

  function deleteAllSavedGuidelines() {
    const empty = clearAllSavedGuidelines();
    setSavedGuidelines(empty);
    setGuidelines(null);
    setGuidelineText("");
    setRequirements({ ...DEFAULT_REQUIREMENTS });
  }

  async function chooseGuidelineFile(nextFile) {
    if (!nextFile) return;
    setGuidelineError("");
    setGuidelineLoading(true);
    try {
      const text = await readGuidelineFile(nextFile);
      setGuidelineText(text);
      const parsed = parseGuidelinesText(text, nextFile.name);
      applyParsedGuidelines(parsed);
    } catch (readError) {
      setGuidelineError(readError.message || "提出要領ファイルを読み取れませんでした。");
    } finally {
      setGuidelineLoading(false);
      if (guidelineInputRef.current) guidelineInputRef.current.value = "";
    }
  }

  function parsePastedGuidelines() {
    setGuidelineError("");
    if (!guidelineText.trim()) {
      setGuidelineError("提出要領のテキストを貼り付けてください。");
      return;
    }
    const parsed = parseGuidelinesText(guidelineText, "貼り付けた提出要領");
    applyParsedGuidelines(parsed);
  }

  function clearGuidelines() {
    setGuidelines(null);
    setGuidelineText("");
    setGuidelineError("");
    setRequirements({ ...DEFAULT_REQUIREMENTS });
    setSavedGuidelines((current) => {
      const next = { ...current, activeId: null };
      persistSavedGuidelinesState(next);
      return next;
    });
  }

  async function startCheck() {
    if (!file) {
      setError("チェックするWordファイルを選択してください。");
      inputRef.current?.focus();
      return;
    }
    if (selected.length === 0) {
      setError("チェック項目を1つ以上選択してください。");
      return;
    }

    setError("");
    if (!documentData) {
      setError("Wordファイルの解析が完了していません。");
      return;
    }
    reviewControllerRef.current?.abort();
    const controller = new AbortController();
    reviewControllerRef.current = controller;
    const isCurrent = () => reviewControllerRef.current === controller && !controller.signal.aborted;
    const runIds = [...selected];
    setCheckedIds(runIds);
    const effectiveGuidelines =
      guidelines ||
      requirements.maxCharacters ||
      requirements.paperSize ||
      requirements.preferredFontSize
        ? {
            ...(guidelines ?? { sourceName: "手動指定の提出要件", requiredItems: {}, extractedNotes: [] }),
            minCharacters: requirements.minCharacters ? Number(requirements.minCharacters) : null,
            maxCharacters: requirements.maxCharacters ? Number(requirements.maxCharacters) : null,
            paperSize: requirements.paperSize || null,
            preferredFontSize: requirements.preferredFontSize ? Number(requirements.preferredFontSize) : null,
            preferredStyle: requirements.preferredStyle,
            preferredPunctuation: requirements.preferredPunctuation,
          }
        : null;
    const checkOptions = {
      minCharacters: requirements.minCharacters ? Number(requirements.minCharacters) : null,
      preferredStyle: requirements.preferredStyle,
      preferredPunctuation: requirements.preferredPunctuation,
      guidelines: effectiveGuidelines,
    };
    setFindings(runLocalChecks(documentData, runIds, checkOptions));
    const shouldVerify = runIds.includes("citations") && documentData.references.length > 0;
    setBibliography({ status: shouldVerify ? "running" : "idle", done: 0, total: documentData.references.length });
    setStageText("");
    setStatus("complete");
    window.scrollTo({ top: 0 });

    if (shouldVerify) {
      try {
        await verifyBibliography(documentData.references, {
          signal: controller.signal,
          onFinding: (finding) => {
            if (isCurrent()) setFindings((current) => [...current, finding]);
          },
          onProgress: (done, total) => {
            if (isCurrent()) setBibliography({ status: "running", done, total });
          },
        });
        if (isCurrent()) setBibliography((current) => ({ ...current, status: "done" }));
      } catch {
        if (isCurrent()) setBibliography((current) => ({ ...current, status: "failed" }));
      }
    }
    if (!isCurrent()) return;
    if (useAi && aiEnabled) {
      setStageText("AI詳細チェックを実行しています…（数十秒かかることがあります）");
      try {
        const aiResult = await requestAiReview(documentData, runIds, controller.signal);
        if (isCurrent()) setFindings((current) => [...current, ...(aiResult.findings ?? [])]);
      } catch (aiError) {
        if (isCurrent()) setFindings((current) => [...current, {
          id: crypto.randomUUID(),
          category: "AI詳細チェック",
          severity: "info",
          location: "文書全体",
          title: "AI詳細チェックを実行できませんでした",
          original: aiError.message,
          suggestion: "基本チェックの結果を確認し、公開環境のAPI設定を管理者へ確認してください。",
          reason: "元のWordファイルは外部へ送信されていません。",
        }]);
      } finally {
        if (isCurrent()) setStageText("");
      }
    }
  }

  function stopReview() {
    reviewControllerRef.current?.abort();
    reviewControllerRef.current = null;
    setBibliography((current) => current.status === "running" ? { ...current, status: "cancelled" } : current);
    setStageText("");
  }

  if (status === "complete") {
    return (
      <ResultsScreen
        file={file}
        documentData={documentData}
        findings={findings}
        checkedIds={checkedIds}
        guidelines={guidelines}
        bibliography={bibliography}
        stageText={stageText}
        onStop={stopReview}
        onBack={() => { stopReview(); setStatus("ready"); }}
      />
    );
  }

  return (
    <div className="app-shell">
      <SiteHeader />

      <main className="workspace">
        <section className="main-column">
          <div className="section-heading">
            <span>1.</span>
            <h2>Wordファイルを選択</h2>
          </div>

          <input
            ref={inputRef}
            className="visually-hidden"
            type="file"
            accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            onChange={(event) => chooseFile(event.target.files?.[0])}
          />

          <div
            className={`drop-zone ${isDragging ? "is-dragging" : ""} ${file ? "has-file" : ""}`}
            onDragEnter={(event) => {
              event.preventDefault();
              setIsDragging(true);
            }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={(event) => {
              event.preventDefault();
              if (event.currentTarget === event.target) setIsDragging(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setIsDragging(false);
              chooseFile(event.dataTransfer.files?.[0]);
            }}
          >
            {file ? (
              <div className="file-selected">
                <span className="file-icon">
                  <FileDoc size={32} />
                </span>
                <div>
                  <strong>{file.name}</strong>
                  <span>{(file.size / 1024 / 1024).toFixed(2)} MB</span>
                </div>
                <button
                  className="icon-button"
                  type="button"
                  aria-label="選択したファイルを削除"
                  onClick={() => {
                    setFile(null);
                    setStatus("idle");
                    setDocumentData(null);
                    setFindings([]);
                    if (inputRef.current) inputRef.current.value = "";
                  }}
                >
                  <X size={22} />
                </button>
              </div>
            ) : (
              <>
                <UploadSimple size={49} weight="light" />
                <p>
                  ここに Word ファイル（.docx）をドラッグ＆ドロップ
                  <br />
                  または
                </p>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => inputRef.current?.click()}
                >
                  ファイルを選択
                </button>
              </>
            )}
          </div>

          <div className="file-help">
            <Info size={18} />
            <span>対応形式：.docx（Word 2013以降）</span>
            <i />
            <span>ファイルサイズ：100MBまで</span>
          </div>

          {status === "parsing" && (
            <div className="parsing-note" aria-live="polite">
              <MagnifyingGlass size={19} />
              Wordファイルをブラウザ内で解析しています…
            </div>
          )}

          {documentData && (
            <div className="parsed-summary">
              <strong>文書を読み取りました</strong>
              <span>本文 {documentData.stats.paragraphs}段落</span>
              <span>見出し {documentData.stats.headings}件</span>
              <span>図 {documentData.stats.figures ?? 0}件</span>
              <span>表 {documentData.stats.tables}件</span>
              <span>脚注 {documentData.stats.footnotes}件</span>
              <span>参考文献 {documentData.stats.references}件</span>
            </div>
          )}

          {aiEnabled && documentData && (
            <label className="ai-consent">
              <input
                type="checkbox"
                checked={useAi}
                onChange={(event) => setUseAi(event.target.checked)}
              />
              <span>
                <strong>AIによる詳細チェックを利用する</strong>
                <small>
                  元のWordではなく、個人情報候補をマスクした本文の抽出テキストを外部AIへ送信します。
                  引用・参考文献を選んだ場合は参考文献一覧も対象です。
                </small>
              </span>
            </label>
          )}

          <div className="section-heading checks-heading">
            <span>2.</span>
            <h2>チェック項目を選択</h2>
            <p>（初期状態はすべて選択）</p>
          </div>

          <div className="master-row">
            <div className="master-control">
              <Checkbox checked={allSelected} onChange={toggleAll} label="すべてチェック" />
              <strong>すべてチェック</strong>
            </div>
            <button
              className="details-control"
              type="button"
              onClick={() =>
                setExpanded(
                  expanded.length === CHECKS.length ? [] : CHECKS.map((item) => item.id),
                )
              }
            >
              <GearSix size={21} />
              詳細を調整
            </button>
          </div>

          <div className="check-list">
            {CHECKS.map((item) => {
              const Icon = item.icon;
              const isSelected = selected.includes(item.id);
              const isExpanded = expanded.includes(item.id);
              return (
                <div className="check-item" key={item.id}>
                  <div
                    className="check-item-main"
                    role="button"
                    tabIndex={0}
                    onClick={() => toggleCheck(item.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        toggleCheck(item.id);
                      }
                    }}
                  >
                    <Checkbox
                      checked={isSelected}
                      onChange={() => toggleCheck(item.id)}
                      label={`${item.label}をチェック`}
                    />
                    <span className="category-icon">
                      <Icon size={28} />
                    </span>
                    <strong>{item.label}</strong>
                    <p>{item.description}</p>
                    <button
                      className="expand-button"
                      type="button"
                      aria-label={`${item.label}の詳細`}
                      aria-expanded={isExpanded}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleDetails(item.id);
                      }}
                    >
                      {isExpanded ? <CaretDown size={20} /> : <CaretRight size={20} />}
                    </button>
                  </div>
                  {isExpanded && (
                    <div className="check-details">
                      {item.details.map((detail) => (
                        <span key={detail}>
                          <Check size={14} weight="bold" />
                          {detail}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <section className="requirements-panel">
            <button
              type="button"
              className="requirements-toggle"
              aria-expanded={showRequirements}
              onClick={() => setShowRequirements((current) => !current)}
            >
              {showRequirements ? <CaretDown size={17} /> : <CaretRight size={17} />}
              <GearSix size={18} />
              <strong>大学の提出要領を読み込む・要件を指定（任意）</strong>
              <span>
                {guidelines
                  ? `読込済み：${guidelines.sourceName || "提出要領"}（${guidelines.extractedNotes.length}条件）`
                  : "PDF / Word / テキストから自動照合"}
              </span>
            </button>
            {showRequirements && (
              <div className="requirements-body">
                <div
                  className={`guideline-loader ${isGuidelineDragging ? "is-dragging" : ""}`}
                  onDragEnter={(event) => {
                    event.preventDefault();
                    setIsGuidelineDragging(true);
                  }}
                  onDragOver={(event) => event.preventDefault()}
                  onDragLeave={(event) => {
                    event.preventDefault();
                    if (!event.currentTarget.contains(event.relatedTarget)) {
                      setIsGuidelineDragging(false);
                    }
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    setIsGuidelineDragging(false);
                    chooseGuidelineFile(event.dataTransfer.files?.[0]);
                  }}
                >
                  <div className="guideline-loader-header">
                    <div>
                      <strong>提出要領を読み込む（ブラウザ内解析・外部非送信）</strong>
                      <p>大学の卒論要領（.pdf / .docx / .txt）をここにドラッグ＆ドロップ、またはファイル選択・テキスト貼り付けで自動抽出して照合します。</p>
                    </div>
                    <div className="guideline-loader-actions">
                      <input
                        ref={guidelineInputRef}
                        className="visually-hidden"
                        type="file"
                        accept=".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
                        onChange={(event) => chooseGuidelineFile(event.target.files?.[0])}
                      />
                      <button
                        type="button"
                        className="guideline-file-button"
                        disabled={guidelineLoading}
                        onClick={() => guidelineInputRef.current?.click()}
                      >
                        <UploadSimple size={15} />
                        {guidelineLoading ? "読み取り中…" : "要領ファイルを選択"}
                      </button>
                      {(guidelines || guidelineText) && (
                        <button
                          type="button"
                          className="guideline-clear-button"
                          onClick={clearGuidelines}
                        >
                          クリア
                        </button>
                      )}
                    </div>
                  </div>
                  {isGuidelineDragging && (
                    <div className="guideline-drop-hint">
                      <UploadSimple size={18} />
                      ここに提出要領ファイル（.pdf / .docx / .txt）をドロップ
                    </div>
                  )}

                  <div className="guideline-paste-row">
                    <textarea
                      rows={3}
                      placeholder="または提出要領のテキストをここに貼り付け（例：A4判、余白上下左右30mm、MS明朝10.5pt、20,000字以上、である調、要旨・目次・ページ番号必須 など）"
                      value={guidelineText}
                      onChange={(event) => setGuidelineText(event.target.value)}
                    />
                    <button
                      type="button"
                      className="guideline-parse-button"
                      onClick={parsePastedGuidelines}
                    >
                      条件を抽出
                    </button>
                  </div>

                  {savedGuidelines.items.length > 0 && (
                    <div className="saved-guidelines">
                      <div className="saved-guidelines-header">
                        <span>このブラウザに記憶した提出要領（クリックで切替）</span>
                        <button
                          type="button"
                          className="saved-guidelines-clear"
                          onClick={deleteAllSavedGuidelines}
                        >
                          記憶をすべて消去
                        </button>
                      </div>
                      <div className="saved-guideline-list">
                        {savedGuidelines.items.map((entry) => {
                          const isActive = savedGuidelines.activeId === entry.id && guidelines;
                          return (
                            <div
                              className={`saved-guideline-chip ${isActive ? "is-active" : ""}`}
                              key={entry.id}
                            >
                              <button
                                type="button"
                                className="saved-guideline-select"
                                onClick={() => selectSavedGuideline(entry)}
                              >
                                {isActive && <Check size={13} weight="bold" />}
                                <span>{entry.name}</span>
                              </button>
                              <button
                                type="button"
                                className="saved-guideline-remove"
                                aria-label={`${entry.name} の記憶を削除`}
                                onClick={() => deleteSavedGuideline(entry.id)}
                              >
                                <X size={13} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <label className="remember-guideline-toggle">
                    <input
                      type="checkbox"
                      checked={rememberGuideline}
                      onChange={(event) => setRememberGuideline(event.target.checked)}
                    />
                    <span>読み込んだ提出要領の条件をこのブラウザに記憶する（論文本文は保存しません／共用PCでは外してください）</span>
                  </label>

                  {guidelineError && (
                    <p className="guideline-error" role="alert">{guidelineError}</p>
                  )}

                  {guidelines && (
                    <div className="guideline-summary">
                      <strong>
                        <Check size={14} weight="bold" />
                        {guidelines.sourceName || "提出要領"} から
                        {guidelines.extractedNotes.length > 0
                          ? ` ${guidelines.extractedNotes.length}件の条件を抽出しました`
                          : "自動抽出できる定型条件は見つかりませんでした（下の項目を手動設定できます）"}
                      </strong>
                      {guidelines.extractedNotes.length > 0 && (
                        <div className="guideline-chips">
                          {guidelines.extractedNotes.map((note) => (
                            <span key={note.key} title={note.snippet || undefined}>
                              <b>{note.label}：</b>{note.value}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="requirements-grid">
                  <label>
                    <span>最低文字数（目安）</span>
                    <input
                      type="number"
                      min="0"
                      step="1000"
                      placeholder="例：20000"
                      value={requirements.minCharacters}
                      onChange={(event) =>
                        setRequirements((current) => ({ ...current, minCharacters: event.target.value }))
                      }
                    />
                  </label>
                  <label>
                    <span>上限文字数（任意）</span>
                    <input
                      type="number"
                      min="0"
                      step="1000"
                      placeholder="例：30000"
                      value={requirements.maxCharacters}
                      onChange={(event) =>
                        setRequirements((current) => ({ ...current, maxCharacters: event.target.value }))
                      }
                    />
                  </label>
                  <label>
                    <span>用紙サイズ</span>
                    <select
                      value={requirements.paperSize}
                      onChange={(event) =>
                        setRequirements((current) => ({ ...current, paperSize: event.target.value }))
                      }
                    >
                      <option value="">指定なし</option>
                      <option value="A4">A4</option>
                      <option value="B5">B5</option>
                    </select>
                  </label>
                  <label>
                    <span>本文文字サイズ（pt）</span>
                    <input
                      type="number"
                      min="8"
                      max="16"
                      step="0.5"
                      placeholder="例：10.5"
                      value={requirements.preferredFontSize}
                      onChange={(event) =>
                        setRequirements((current) => ({ ...current, preferredFontSize: event.target.value }))
                      }
                    />
                  </label>
                  <label>
                    <span>文体の指定</span>
                    <select
                      value={requirements.preferredStyle}
                      onChange={(event) =>
                        setRequirements((current) => ({ ...current, preferredStyle: event.target.value }))
                      }
                    >
                      <option value="auto">指定なし（混在のみ検出）</option>
                      <option value="plain">である調に統一</option>
                      <option value="polite">です・ます調に統一</option>
                    </select>
                  </label>
                  <label>
                    <span>句読点の指定</span>
                    <select
                      value={requirements.preferredPunctuation}
                      onChange={(event) =>
                        setRequirements((current) => ({ ...current, preferredPunctuation: event.target.value }))
                      }
                    >
                      <option value="auto">指定なし（混在のみ検出）</option>
                      <option value="ten-maru">「、」「。」に統一</option>
                      <option value="comma-period">「，」「．」に統一</option>
                    </select>
                  </label>
                </div>
              </div>
            )}
          </section>

          {error && (
            <div className="error-message" role="alert">
              <Warning size={19} weight="fill" />
              {error}
            </div>
          )}

          {status === "processing" && (
            <div className="processing" aria-live="polite">
              <div>
                <FileMagnifyingGlass size={22} />
                <strong>{stageText || "文書をチェックしています…"}</strong>
              </div>
              <div className="progress-track">
                <div className="progress-indeterminate" />
              </div>
              <p>ファイルはこのブラウザのメモリ上だけで処理されています。</p>
            </div>
          )}

          <div className="external-disclosure">
            <ShieldCheck size={20} />
            <p><strong>データの処理について</strong><br />
              基本チェックは端末内で実行し、元のWordファイルは送信しません。
              「引用・参考文献」を選ぶと、参考文献の記載を本サービスのサーバーへ送信します。論文・書籍はCrossref・CiNii Researchへ照会します。確認済みのDOIやWeb資料・PDFの記載URLから原典へ接続する場合があります。原典サイトへ参考文献の記載全体は送信しません。本文は書誌照合のために送信しません。
            </p>
          </div>

          <button
            className="primary-button run-button"
            type="button"
            disabled={status === "processing" || status === "parsing"}
            onClick={startCheck}
          >
            <FileMagnifyingGlass size={29} />
            チェックを開始
            <ArrowRight size={25} />
          </button>
          <p className="duration-note">基本チェックは端末内で処理されます。</p>
        </section>

        <aside className="summary-panel">
          <div className="summary-title">
            <ClipboardText size={31} />
            <h2>今回のチェック</h2>
          </div>

          <div className="selected-summary">
            <span>選択中のチェック項目</span>
            <div>
              <strong>{selected.length}</strong>
              <b>/ {CHECKS.length} 項目</b>
            </div>
            <p>
              {selected.length === CHECKS.length
                ? "すべての項目をチェックします。"
                : selected.length === 0
                  ? "チェック項目が選択されていません。"
                  : `${selectedChecks.map((item) => item.short).join("・")}をチェックします。`}
            </p>
          </div>

          <div className="summary-section privacy-section">
            <span className="summary-icon">
              <LockKey size={28} />
            </span>
            <div>
              <h3>Wordファイルは外部へ送りません</h3>
              <p>
                Wordファイルはこのブラウザのメモリ上で展開・解析され、
                サーバーへアップロードされません。
                <br />
                ブラウザを閉じると解析内容も消去されます。
              </p>
            </div>
          </div>

          <div className="summary-section flow-section">
            <span className="summary-icon">
              <Clock size={28} />
            </span>
            <div className="flow-content">
              <h3>チェックの流れ（目安・基本チェック時）</h3>
              <div className="flow-steps">
                {[
                  ["1", "ファイル選択", "数秒"],
                  ["2", "自動チェック", "数秒〜1分"],
                  ["3", "結果の表示", "すぐ"],
                ].map(([number, label, time], index) => (
                  <div className="flow-step" key={number}>
                    <span>{number}</span>
                    <strong>{label}</strong>
                    <small>{time}</small>
                    {index < 2 && <ArrowRight className="flow-arrow" size={22} />}
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="summary-section return-section">
            <span className="summary-icon">
              <FileDoc size={27} />
            </span>
            <div>
              <h3>サイト上に表示される内容</h3>
              <ul>
                <li>
                  <span className="mark correction" />
                  <strong>修正候補</strong>
                  <p>表記ゆれや誤りに対する修正案を表示</p>
                </li>
                <li>
                  <span className="mark comment" />
                  <strong>コメント</strong>
                  <p>理由や補足説明を指摘ごとに表示</p>
                </li>
                <li>
                  <Warning className="warning-mark" size={21} weight="fill" />
                  <strong>確認が必要な箇所</strong>
                  <p>実在性を確認できない文献などをハイライト</p>
                </li>
              </ul>
            </div>
          </div>

          <div className="notice">
            <Info size={21} weight="bold" />
            <div>
              <strong>ご利用にあたっての注意</strong>
              <p>
                本サービスは、客観的な観点からのチェック結果を提供するものです。
                研究内容の妥当性や新規性、学術的な評価など、主観的な判断を要する
                事項については、あくまで提案としてご活用ください。
                <br />
                最終的な責任は著者ご自身にあります。
              </p>
            </div>
          </div>
        </aside>
      </main>

      <footer>
        <ShieldCheck size={18} />
        Wordファイルはブラウザ内だけで解析されます
      </footer>
    </div>
  );
}
