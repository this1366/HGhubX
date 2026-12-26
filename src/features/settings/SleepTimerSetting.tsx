import { useEffect, useId, useState, type CSSProperties } from "react";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Modal } from "../../shared/ui/ui";
import { tr } from "../../shared/i18n";
import { isAndroid } from "../../shared/api/api";
import { formatSleepRemaining, startSleepTimer, stopSleepTimer, useSleepTimer } from "../../shared/model/sleepTimer";
import { SLEEP_TIMER_MAX_MINUTES } from "../../shared/storage/storage";

/** 快捷档只留 30 / 60 / 90 分钟；关闭定时由右上「重置」或把滑杆拖到 0 完成，不再重复提供「关闭」档。 */
const QUICK_MINUTES = [30, 60, 90] as const;
const MIN = 0;
const MAX = SLEEP_TIMER_MAX_MINUTES;
const STEP = 5;
/** 从快捷档切到自定义时的起始分钟数。 */
const CUSTOM_FALLBACK = 15;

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

  useEffect(() => {
    if (open) setDraft(minutes);
  }, [open, minutes]);

  const inQuick = (QUICK_MINUTES as readonly number[]).includes(draft);
  const pct = MAX > 0 ? Math.round((Math.min(Math.max(draft, 0), MAX) * 100) / MAX) : 0;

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
              className="ios-filter-pill shrink-0 min-w-[68px] justify-center"
              onClick={() => setDraft(value)}
            >
              {value}
            </Button>
          ))}
          <Button
            type="button"
            aria-pressed={!inQuick}
            className="ios-filter-pill shrink-0 min-w-[68px] justify-center"
            onClick={() => setDraft(inQuick ? CUSTOM_FALLBACK : draft)}
          >
            {tr("settings.sleepTimerCustom")}
          </Button>
        </div>
        <div className="ios-settings-slider">
          <div className="ios-settings-slider-heading ios-settings-slider-heading-inline">
            <label htmlFor={sliderId}>{tr("settings.sleepTimerMinutesLabel")}</label>
            <span aria-hidden="true">{tr("settings.sleepTimerMinutes", draft)}</span>
          </div>
          <Input
            id={sliderId}
            type="range"
            min={MIN}
            max={MAX}
            step={STEP}
            value={clampMinutes(draft)}
            aria-valuetext={draft <= 0 ? tr("common.disabled") : tr("settings.sleepTimerMinutes", draft)}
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
