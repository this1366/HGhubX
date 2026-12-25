import { useEffect, useId, useState, type CSSProperties } from "react";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Modal } from "../../shared/ui/ui";
import { tr } from "../../shared/i18n";
import { isAndroid } from "../../shared/api/api";
import { formatSleepRemaining, startSleepTimer, stopSleepTimer, useSleepTimer } from "../../shared/model/sleepTimer";
import { SLEEP_TIMER_MAX_MINUTES } from "../../shared/storage/storage";

const QUICK_MINUTES = [0, 30, 60, 90] as const;
const MIN = 1;
const STEP = 5;

function clampMinutes(raw: number): number {
  return Number.isFinite(raw) ? Math.max(0, Math.min(SLEEP_TIMER_MAX_MINUTES, Math.round(raw))) : 0;
}

/**
 * 「定时关闭」设置弹窗（受控）：由「首页 > 播放设置 > 定时关闭」磁贴短按打开。
 * 视觉与结构沿用「跳过头尾」弹窗：标题 + 右上「重置」+ 底部等宽「取消 / 保存」。
 * 保存即按所选分钟数起倒计时并持久化；选 0 或点「重置」即刻关闭定时。
 */
export default function SleepTimerSetting({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { running, remainingMs, minutes } = useSleepTimer();
  const [draft, setDraft] = useState(minutes);
  const sliderId = useId();
  const inputId = useId();

  useEffect(() => {
    if (open) setDraft(minutes);
  }, [open, minutes]);

  const pct = draft <= 0 ? 0 : Math.round((Math.min(draft, SLEEP_TIMER_MAX_MINUTES) * 100) / SLEEP_TIMER_MAX_MINUTES);

  const handleSave = () => {
    startSleepTimer(draft);
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} label={tr("settings.sleepTimer")} className="ios-skip-sheet" width={360}>
      <div
        className="ios-skip-sheet-head flex items-center justify-between gap-3 p-3.5"
        style={isAndroid ? undefined : { borderBottom: "1px solid var(--ios-edge)" }}
      >
        <h2 className="m-0 text-[18px] font-bold leading-[1.35] text-on">{tr("settings.sleepTimer")}</h2>
        <Button
          type="button"
          variant="secondary"
          className="ios-skip-reset"
          onClick={() => {
            stopSleepTimer();
            setDraft(0);
          }}
        >
          {tr("settings.reset")}
        </Button>
      </div>
      <div className="ios-skip-sheet-body flex flex-col gap-4 p-3.5">
        {running && (
          <p role="status" className="m-0 text-[13px] text-mut">{tr("settings.sleepTimerRemaining", formatSleepRemaining(remainingMs))}</p>
        )}
        <div className="flex flex-wrap gap-2" role="group" aria-label={tr("settings.sleepTimer")}>
          {QUICK_MINUTES.map((value) => (
            <Button
              key={value}
              type="button"
              aria-pressed={draft === value}
              className="ios-filter-pill shrink-0"
              onClick={() => setDraft(value)}
            >
              {value === 0 ? tr("settings.sleepTimerOff") : tr("settings.sleepTimerMinutes", value)}
            </Button>
          ))}
        </div>
        <div className="ios-settings-slider">
          <div className="ios-settings-slider-heading ios-settings-slider-heading-inline">
            <label htmlFor={sliderId}>{tr("settings.sleepTimerCustom")}</label>
            <Input
              id={inputId}
              type="number"
              min={MIN}
              max={SLEEP_TIMER_MAX_MINUTES}
              step={STEP}
              value={draft}
              aria-label={tr("settings.sleepTimerMinutesLabel")}
              onChange={(event) => setDraft(clampMinutes(event.currentTarget.valueAsNumber))}
              className="w-[76px] text-right"
            />
          </div>
          <Input
            id={sliderId}
            type="range"
            min={MIN}
            max={SLEEP_TIMER_MAX_MINUTES}
            step={STEP}
            value={clampMinutes(Math.max(MIN, draft))}
            aria-valuetext={draft <= 0 ? tr("settings.sleepTimerOff") : tr("settings.sleepTimerMinutes", draft)}
            onChange={(event) => setDraft(clampMinutes(event.currentTarget.valueAsNumber))}
            className="ios-settings-range"
            style={{ "--settings-range-fill": `${pct}%` } as CSSProperties}
          />
        </div>
      </div>
      <div className="ios-skip-sheet-foot flex gap-3 p-3.5">
        <Button variant="secondary" onClick={onClose} className="ios-skip-cancel flex-1">
          {tr("common.cancel")}
        </Button>
        <Button variant="secondary" onClick={handleSave} className="ios-skip-save flex-1">
          {tr("common.save")}
        </Button>
      </div>
    </Modal>
  );
}
