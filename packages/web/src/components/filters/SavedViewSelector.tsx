import { Button, Input } from "@getloopscale/ui";
import { NativeSelect } from "loopzero-ui/native-select";
import { useState } from "react";
import type { ListTracesQuery } from "../../api/types.js";
import {
  listViews,
  saveView,
  deleteView,
  type SavedView,
} from "../../lib/saved-views.js";

/**
 * Saved-view selector (M29b) — pick a saved executions-filter view (applies its
 * query), save the current filters under a name, or delete a view. Persistence is
 * the `saved-views` localStorage util; time is global (not part of a view). Token-
 * styled, labelled for a11y. No raw hex.
 */
const labelCls = "flex flex-col gap-1 text-xs text-muted-foreground";
export function SavedViewSelector({
  query,
  onApply,
}: {
  query: ListTracesQuery;
  onApply: (query: ListTracesQuery) => void;
}) {
  const [views, setViews] = useState<SavedView[]>(listViews);
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");

  function applyByName(viewName: string): void {
    setSelected(viewName);
    const v = views.find((x) => x.name === viewName);
    if (v) onApply({ ...v.query });
  }
  function save(): void {
    const next = saveView(name, query);
    setViews(next);
    setName("");
  }
  function removeSelected(): void {
    if (!selected) return;
    setViews(deleteView(selected));
    setSelected("");
  }

  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className={labelCls}>
        <span>Saved view</span>
        <NativeSelect
          size="sm"
          aria-label="saved views"
          value={selected}
          onChange={(e) => applyByName(e.target.value)}
          className="w-auto"
        >
          <option value="">Apply a saved view…</option>
          {views.map((v) => (
            <option key={v.name} value={v.name}>
              {v.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className={labelCls}>
        <span>Save current as</span>
        <Input
          size="sm"
          type="text"
          aria-label="view name"
          placeholder="view name…"
          value={name}
          maxLength={48}
          onChange={(e) => setName(e.target.value)}
          className="w-40"
        />
      </label>
      <Button
        variant="secondary"
        size="sm"
        type="button"
        onClick={save}
        disabled={name.trim().length === 0}
      >
        Save view
      </Button>
      <Button
        variant="secondary"
        size="sm"
        type="button"
        onClick={removeSelected}
        disabled={selected.length === 0}
        aria-label="delete selected view"
      >
        Delete
      </Button>
    </div>
  );
}
