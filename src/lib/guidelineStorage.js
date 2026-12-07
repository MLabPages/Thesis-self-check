const STORAGE_KEY = "thesis-self-check:saved-guidelines:v1";
const MAX_SAVED_ITEMS = 10;

function safeStorage() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ストレージ制限環境では何もしない
  }
  return null;
}

export function loadSavedGuidelinesState(storage = safeStorage()) {
  if (!storage) return { items: [], activeId: null };
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return { items: [], activeId: null };
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed.items)
      ? parsed.items.filter((item) => item && typeof item.id === "string" && item.guidelines)
      : [];
    const activeId =
      typeof parsed.activeId === "string" && items.some((item) => item.id === parsed.activeId)
        ? parsed.activeId
        : null;
    return { items, activeId };
  } catch {
    return { items: [], activeId: null };
  }
}

export function persistSavedGuidelinesState(state, storage = safeStorage()) {
  if (!storage) return;
  try {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        items: (state.items ?? []).slice(0, MAX_SAVED_ITEMS),
        activeId: state.activeId ?? null,
      }),
    );
  } catch {
    // 容量超過やプライベートモード制限時は無視する
  }
}

export function upsertSavedGuideline(state, { name, guidelines, requirements }) {
  const cleanName = String(name || guidelines?.sourceName || "保存した提出要領").trim();
  const existing = (state.items ?? []).find((item) => item.name === cleanName);
  const id = existing?.id || `guide-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const entry = {
    id,
    name: cleanName,
    savedAt: new Date().toISOString(),
    guidelines: { ...guidelines, sourceName: cleanName },
    requirements: { ...requirements },
  };
  const rest = (state.items ?? []).filter((item) => item.id !== id);
  return {
    items: [entry, ...rest].slice(0, MAX_SAVED_ITEMS),
    activeId: id,
  };
}

export function removeSavedGuideline(state, id) {
  const items = (state.items ?? []).filter((item) => item.id !== id);
  const activeId = state.activeId === id ? null : state.activeId;
  return { items, activeId };
}

export function clearAllSavedGuidelines(storage = safeStorage()) {
  if (!storage) return { items: [], activeId: null };
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // 無視する
  }
  return { items: [], activeId: null };
}
