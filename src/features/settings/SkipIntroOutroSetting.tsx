import { useEffect, useId, useState, type CSSProperties } from "react";
import { IChevR, IClock } from "../../shared/ui/icons";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Modal } from "../../shared/ui/ui";
import { tr } from "../../shared/i18n";
import { isAndroid } from "../../shared/api/api";
import { usePreferences } from "../../shared/model/store";

const MIN = 0;
const MAX = 180;
const STEP = 5;

function clampSecs(raw: number): number {
  return Number.isFinite(raw) ? Math.max(MIN, Math.min(MAX, Math.round(raw))) : 0;
}

function SkipSliderRow({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (secs: number) => void;
}) {
  const pct = value <= MIN ? 0 : Math.round(((value - MIN) * 100) / (MAX - MIN));
  return (
    <div className="ios-settings-slider">
      <div className="ios-settings-slider-heading ios-settings-slider-heading-inline">
        <label htmlFor={id}>{label}</label>
        <span aria-hidden="true">{`${value}s`}</span>
      </div>
      <Input
        id={id}
        type="range"
        min={MIN}
        max={MAX}
        step={STEP}
        value={clampSecs(value)}
        aria-valuetext={value <= MIN ? tr("common.disabled") : tr("settings.introOutroValueS", value)}
        onChange={(event) => onChange(clampSecs(event.currentTarget.valueAsNumber))}
        className="ios-settings-range"
        style={{ "--settings-range-fill": `${pct}%` } as CSSProperties}
      />
    </div>
  );
}

/** Merged intro/outro skip entry: tap to open a slider sheet; storage fields unchanged. */
export default function SkipIntroOutroSetting() {
  const { skipIntroSecs, setSkipIntroSecs, skipOutroSecs, setSkipOutroSecs } = usePreferences();
  const [open, setOpen] = useState(false);
  const [draftIntro, setDraftIntro] = useState(skipIntroSecs);
  const [draftOutro, setDraftOutro] = useState(skipOutroSecs);
  const introId = useId();
  const outroId = useId();

  useEffect(() => {
    if (open) {
      setDraftIntro(skipIntroSecs);
      setDraftOutro(skipOutroSecs);
    }
  }, [open, skipIntroSecs, skipOutroSecs]);

  const handleSave = () => {
    setSkipIntroSecs(draftIntro);
    setSkipOutroSecs(draftOutro);
    setOpen(false);
  };

  const parts = [
    skipIntroSecs > 0 && tr("settings.introS", skipIntroSecs),
    skipOutroSecs > 0 && tr("settings.outroS", skipOutroSecs),
  ].filter(Boolean);
  const subtitle = parts.length > 0 ? parts.join(" · ") : tr("common.disabled");

  return (
    <>
      <Button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className="ios-settings-row text-left pressable"
      >
        <span className="ios-setting-icon" aria-hidden="true"><IClock size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("settings.skipIntroOutro")}</div>
          <div className="text-[12px] text-mut">{subtitle}</div>
        </div>
        <IChevR size={15} className="text-mut" />
      </Button>

      {open && (
        <Modal open={open} onClose={() => setOpen(false)} label={tr("settings.skipIntroOutro")} className="ios-skip-sheet" width={360}>
          <div
            className="ios-skip-sheet-head flex items-center justify-between gap-3 p-3.5"
            style={isAndroid ? undefined : { borderBottom: "1px solid var(--ios-edge)" }}
          >
            <h2 className="m-0 text-[18px] font-bold leading-[1.35] text-on">{tr("settings.skipIntroOutro")}</h2>
            <Button
              type="button"
              variant="secondary"
              className="ios-skip-reset"
              onClick={() => {
                setDraftIntro(0);
                setDraftOutro(0);
              }}
            >
              {tr("settings.reset")}
            </Button>
          </div>
          <div className="ios-skip-sheet-body flex flex-col gap-4 p-3.5">
            <SkipSliderRow
              id={introId}
              label={tr("settings.skipIntro")}
              value={draftIntro}
              onChange={setDraftIntro}
            />
            <SkipSliderRow
              id={outroId}
              label={tr("settings.skipOutro")}
              value={draftOutro}
              onChange={setDraftOutro}
            />
          </div>
          <div className="ios-skip-sheet-foot flex gap-3 p-3.5">
            <Button variant="secondary" onClick={() => setOpen(false)} className="ios-skip-cancel flex-1">
              {tr("common.cancel")}
            </Button>
            <Button variant="secondary" onClick={handleSave} className="ios-skip-save flex-1">
              {tr("common.save")}
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
