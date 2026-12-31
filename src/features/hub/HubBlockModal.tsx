import { useState } from "react";
import { tr } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { IClose, IEyeOff } from "../../shared/ui/icons";
import { DialogHeader, Modal } from "../../shared/ui/ui";
import { dedupeRules, type BlockKind, type BlockRule } from "./blockRules";

const KINDS: readonly BlockKind[] = ["author", "name", "topic"];

const kindLabel = (kind: BlockKind) =>
  kind === "author" ? tr("hub.blockKindAuthor")
    : kind === "name" ? tr("hub.blockKindName")
      : tr("hub.blockKindTopic");

const kindPlaceholder = (kind: BlockKind) =>
  kind === "author" ? tr("hub.blockAuthorPlaceholder")
    : kind === "name" ? tr("hub.blockNamePlaceholder")
      : tr("hub.blockTopicPlaceholder");

/** 管理本地屏蔽规则：作者 / 源名称 / 标签，命中项不出现在源广场目录。 */
export default function HubBlockModal({
  open,
  onClose,
  rules,
  onChange,
}: {
  open: boolean;
  onClose: () => void;
  rules: BlockRule[];
  onChange: (next: BlockRule[]) => void;
}) {
  const [kind, setKind] = useState<BlockKind>("author");
  const [text, setText] = useState("");

  const add = () => {
    const value = text.trim();
    if (!value) return;
    const next = dedupeRules([...rules, { kind, value, label: value }]);
    onChange(next);
    setText("");
  };

  const remove = (rule: BlockRule) => {
    onChange(rules.filter((r) => !(r.kind === rule.kind && r.value === rule.value)));
  };

  return (
    <Modal open={open} onClose={onClose} label={tr("hub.blockTitle")} width={480}>
      <DialogHeader title={tr("hub.blockTitle")} onClose={onClose} />
      <div className="p-4 flex flex-col gap-3">
        <p className="text-[12px] text-mut m-0">{tr("hub.blockHint")}</p>
        <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={tr("hub.blockTitle")}>
          {KINDS.map((k) => (
            <Button
              key={k}
              type="button"
              variant={kind === k ? "primary" : "secondary"}
              aria-pressed={kind === k}
              onClick={() => setKind(k)}
              className="min-h-[30px] text-[12px] px-2.5"
            >
              {kindLabel(k)}
            </Button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") add(); }}
            placeholder={kindPlaceholder(kind)}
            aria-label={kindLabel(kind)}
            className="flex-1 min-w-0 text-[13px]"
          />
          <Button type="button" variant="primary" disabled={!text.trim()} onClick={add} className="shrink-0 text-[12px]">
            {tr("hub.blockAdd")}
          </Button>
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-[12px] font-semibold text-on">{tr("hub.blockList", rules.length)}</span>
          {rules.length > 0 && (
            <Button type="button" variant="ghost" onClick={() => onChange([])} className="min-h-[28px] text-[12px]">
              {tr("hub.blockClearAll")}
            </Button>
          )}
        </div>

        {rules.length === 0 ? (
          <p className="text-[12px] text-mut py-4 text-center">{tr("hub.blockEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-1.5 list-none p-0 m-0 max-h-[42vh] overflow-y-auto scroll-y">
            {rules.map((rule) => (
              <li
                key={`${rule.kind}:${rule.value}`}
                className="flex items-center gap-2 justify-between rounded-(--r-sm) bg-s3 px-3 py-2"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <IEyeOff size={14} className="shrink-0 text-mut" />
                  <span className="text-[11px] text-mut shrink-0">{kindLabel(rule.kind)}</span>
                  <span className="text-[12.5px] text-on truncate">{rule.label}</span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => remove(rule)}
                  aria-label={tr("hub.blockRemove")}
                  title={tr("hub.blockRemove")}
                  className="ios-icon-button ios-dialog-header-close shrink-0"
                >
                  <IClose size={14} />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
