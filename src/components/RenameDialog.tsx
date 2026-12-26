import { useState } from "react";
import { LoaderCircle } from "lucide-react";
import { Modal } from "./Modal";

interface RenameDialogProps {
  title: string;
  eyebrow: string;
  label: string;
  initialName: string;
  onSave: (name: string) => Promise<void>;
  onClose: () => void;
}

export function RenameDialog({
  title,
  eyebrow,
  label,
  initialName,
  onSave,
  onClose,
}: RenameDialogProps) {
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Enter a name first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave(trimmed);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={title}
      eyebrow={eyebrow}
      onClose={busy ? () => undefined : onClose}
      width="sm"
      footer={
        <>
          <button className="button button-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="button button-primary" onClick={() => void submit()} disabled={busy}>
            {busy ? <LoaderCircle size={16} className="spin" /> : null}
            {busy ? "Saving…" : "Save name"}
          </button>
        </>
      }
    >
      <form
        className="rename-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="field-label" htmlFor="rename-input">
          {label}
        </label>
        <input
          id="rename-input"
          className="text-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={120}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
        />
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
