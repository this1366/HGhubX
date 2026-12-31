import { useRef, useState } from "react";
import { api } from "../../shared/api/api";
import type { HubUploadResult } from "../../shared/api/types";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr } from "../../shared/i18n";
import { useToast } from "../../shared/model/store";
import { Button, Input, TextArea } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { DialogHeader, Modal } from "../../shared/ui/ui";

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** 上传单源包到源广场；PoW 挑战与提交由 Rust 侧固定 origin 完成。 */
export default function HubUploadModal({
  open,
  onClose,
  onUploaded,
}: {
  open: boolean;
  onClose: () => void;
  onUploaded: () => void;
}) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [input, setInput] = useState("");
  const [fileName, setFileName] = useState("");
  const [authorNote, setAuthorNote] = useState("");
  const [manageToken, setManageToken] = useState("");
  const [isAdult, setIsAdult] = useState(false);
  const [allowReplaceSignature, setAllowReplaceSignature] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<HubUploadResult | null>(null);

  const pickFile = async (file?: File) => {
    if (!file || busy) return;
    setError("");
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(tr("hub.uploadTooLarge"));
      return;
    }
    try {
      setInput(await file.text());
      setFileName(file.name);
      setResult(null);
    } catch {
      setError(tr("error.hubUploadFailed"));
    }
  };

  const submit = async () => {
    const text = input.trim();
    if (!text) {
      setError(tr("hub.uploadEmpty"));
      return;
    }
    if (new TextEncoder().encode(text).length > MAX_UPLOAD_BYTES) {
      setError(tr("hub.uploadTooLarge"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await api.hubUploadSource({
        packageInput: text,
        authorNote: authorNote.trim(),
        manageToken: manageToken.trim(),
        isAdult,
        allowReplaceSignature,
      });
      setResult(res);
      toast(
        res.status === "public"
          ? tr("hub.uploadSuccess", res.slug ?? "", res.version ?? "")
          : tr("hub.uploadPending", res.slug ?? "", res.version ?? ""),
        "ok",
      );
      onUploaded();
    } catch (err) {
      const message = formatUserError(err);
      setError(message);
      if (message === tr("error.hubSignatureOverrideNeeded")) setAllowReplaceSignature(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} label={tr("hub.uploadTitle")} width={520} dismissible={!busy}>
      <DialogHeader title={tr("hub.uploadTitle")} onClose={onClose} closeDisabled={busy} />
      <div className="p-4 flex flex-col gap-3">
        <input
          ref={fileRef}
          type="file"
          accept=".json,.hgsrc,.txt"
          className="hidden"
          onChange={(e) => void pickFile(e.target.files?.[0])}
        />
        <div className="flex items-center gap-2 flex-wrap">
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="min-h-[32px] text-[12px]"
          >
            {tr("hub.uploadPickFile")}
          </Button>
          {fileName && <span className="text-[11px] text-mut truncate max-w-[260px]">{fileName}</span>}
        </div>
        <TextArea
          value={input}
          onChange={(e) => { setInput(e.target.value); setFileName(""); setResult(null); }}
          placeholder={tr("hub.uploadInputPlaceholder")}
          aria-label={tr("hub.uploadInputPlaceholder")}
          disabled={busy}
          rows={5}
          className="text-[12px]"
        />
        <Input
          type="password"
          autoComplete="off"
          value={manageToken}
          onChange={(e) => setManageToken(e.target.value)}
          placeholder={tr("hub.uploadManageToken")}
          aria-label={tr("hub.uploadManageToken")}
          disabled={busy}
          className="text-[12px]"
        />
        <Input
          type="text"
          value={authorNote}
          onChange={(e) => setAuthorNote(e.target.value)}
          placeholder={tr("hub.uploadAuthorNote")}
          aria-label={tr("hub.uploadAuthorNote")}
          disabled={busy}
          className="text-[12px]"
        />
        <div className="flex items-center gap-2 flex-wrap">
          <Button
            type="button"
            variant={isAdult ? "primary" : "secondary"}
            aria-pressed={isAdult}
            disabled={busy}
            onClick={() => setIsAdult((v) => !v)}
            className="min-h-[30px] text-[12px]"
          >
            {tr("hub.uploadAdult")}
          </Button>
          <Button
            type="button"
            variant={allowReplaceSignature ? "primary" : "secondary"}
            aria-pressed={allowReplaceSignature}
            disabled={busy}
            onClick={() => setAllowReplaceSignature((v) => !v)}
            className="min-h-[30px] text-[12px]"
          >
            {tr("hub.uploadAllowReplaceSignature")}
          </Button>
        </div>
        {error && <p role="alert" className="text-[12px] text-danger break-words m-0">{error}</p>}
        {result && !error && (
          <p role="status" className="text-[12px] text-primary break-words m-0">
            {result.status === "public"
              ? tr("hub.uploadSuccess", result.slug ?? "", result.version ?? "")
              : tr("hub.uploadPending", result.slug ?? "", result.version ?? "")}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {tr("common.close")}
          </Button>
          <Button variant="primary" disabled={busy || !input.trim()} onClick={() => void submit()}>
            {busy ? <Loader className="w-4 h-4" /> : tr("hub.uploadSubmit")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
