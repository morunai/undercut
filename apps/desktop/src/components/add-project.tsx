import { FolderPlus, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useApp } from "@/state/context";

/**
 * "Add project" when there is no native folder picker (browser / Vite dev; the Tauri app opens the macOS picker
 * instead, see AppStore.requestAddProject). The daemon decides the kind: a git repository, or a folder whose
 * children are repositories (workspace, ADR 0003).
 */
export function AddProjectDialog() {
  const [state, store] = useApp();
  const open = state.ui.addProjectOpen;
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setPath("");
    setError(null);
    setBusy(false);
  }, [open]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    const err = await store.addProject(path);
    setBusy(false);
    setError(err);
    if (err) input.current?.focus();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => store.setAddProjectOpen(o)}>
      <DialogContent
        aria-describedby="add-project-help"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          input.current?.focus();
        }}
      >
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3 p-4">
          <DialogTitle className="flex items-center gap-2 ccx-text-heading">
            <FolderPlus className="size-4 text-text-secondary" /> Add project
          </DialogTitle>
          <DialogDescription id="add-project-help" className="text-base text-text-secondary">
            A git repository, or a folder of repositories (workspace: Claude runs at the folder root and the worktrees
            it creates show up as lanes).
          </DialogDescription>
          <input
            ref={input}
            aria-label="Folder path"
            value={path}
            onChange={(e) => {
              setPath(e.target.value);
              setError(null);
            }}
            placeholder="/Users/me/code/my-repo"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            className="h-(--ccx-size-control-md) rounded-sm border border-border-control bg-surface-sunken px-2.5 font-mono text-md text-text-primary outline-none placeholder:text-text-tertiary focus:border-border-focus"
          />
          {error && (
            <p role="alert" className="text-sm text-status-failed-fg">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="md" onClick={() => store.setAddProjectOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="md" disabled={busy || !path.trim()}>
              {busy && <Loader2 className="animate-spin" />} Add
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
