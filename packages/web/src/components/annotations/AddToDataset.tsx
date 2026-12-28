import { Button, Input } from "@getloopscale/ui";
import { NativeSelect } from "loopzero-ui/native-select";
import { useState } from "react";
import { Plus } from "lucide-react";
import { useDatasets } from "../../hooks/useDatasets.js";

/**
 * Per-executions-row "Add to Dataset" control (M26d D5): a small popover to pick an
 * existing dataset OR type a new name → add the trace (create-or-get then add-item).
 * `stopPropagation` so a click never expands the row's inline span-tree. No modal
 * framework — KISS. Reflects a transient "Added ✓" after a successful write.
 */
export function AddToDataset({ traceId }: { traceId: string }) {
  const { query, create, addItem } = useDatasets();
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [newName, setNewName] = useState("");
  const [added, setAdded] = useState(false);
  const [failed, setFailed] = useState(false);

  const datasets = query.data?.datasets ?? [];
  const canAdd = newName.trim().length > 0 || selectedId.length > 0;

  const stop = (e: React.MouseEvent) => e.stopPropagation();

  const onAdd = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!canAdd) return;
    setFailed(false);
    try {
      // Fail-clear (Rule 8): a rejected create/add MUST surface, never an unhandled
      // promise rejection that silently leaves the popover open with no feedback.
      const trimmed = newName.trim();
      const datasetId =
        trimmed.length > 0 ? (await create.mutateAsync(trimmed)).id : selectedId;
      await addItem.mutateAsync({ datasetId, traceId });
      setAdded(true);
      setOpen(false);
      setNewName("");
      setSelectedId("");
    } catch {
      setFailed(true);
    }
  };

  if (!open) {
    return (
      <Button
        variant="secondary"
        size="sm"
        type="button"
        aria-label={`add trace ${traceId} to a dataset`}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <Plus className="size-3" aria-hidden />
        {added ? "Added" : "Dataset"}
      </Button>
    );
  }

  return (
    <span className="inline-flex items-center gap-1" onClick={stop}>
      <NativeSelect
        size="sm"
        aria-label="choose a dataset"
        value={selectedId}
        onChange={(e) => setSelectedId(e.target.value)}
        className="w-auto"
      >
        <option value="">— pick —</option>
        {datasets.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </NativeSelect>
      <Input
        size="sm"
        type="text"
        aria-label="new dataset name"
        placeholder="or new name"
        value={newName}
        maxLength={120}
        onChange={(e) => setNewName(e.target.value)}
        className="w-28"
      />
      <Button
        variant="secondary"
        size="sm"
        type="button"
        aria-label="confirm add to dataset"
        disabled={!canAdd}
        onClick={onAdd}
      >
        Add
      </Button>
      {failed ? (
        <span role="alert" className="text-xs text-destructive">
          failed
        </span>
      ) : null}
    </span>
  );
}
