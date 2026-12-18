import { useId, useState, type CSSProperties } from "react";
import { isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { usePreferences } from "../../shared/model/store";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { Sheet } from "../../shared/ui/ui";
import { IChevR, ICompress } from "../../shared/ui/icons";

const DELAYS = [0, 3, 5, 10] as const;

function rangeFill(transparency: number): CSSProperties {
  return { "--settings-range-fill": `${(transparency - 10) * 100 / 80}%` } as CSSProperties;
}

/**
 * 闲置时自动隐藏控件：
 * - 桌面端：保持原有整行摊开布局（分段按钮 + 滑块）完全不变。
 * - Android：收拢为「紧凑摘要行 + 底部弹窗」，与跳过片头片尾同款交互；
 *   底层数值仍实时生效（与原逻辑一致，无草稿/回滚）。
 */
export default function IdleControlsSetting() {
  const id = useId();
  const { fsIdleSecs, setFsIdleSecs, idleControlsTransparency, setIdleControlsTransparency } = usePreferences();
  const [open, setOpen] = useState(false);

  if (!isMobile) {
    return <div className="ios-settings-row flex-wrap">
      <span className="ios-setting-icon" aria-hidden="true"><ICompress size={16} /></span>
      <div className="flex-1 text-[14px] text-on">{tr("settings.autoHideIdlePlaybackControls")}</div>
      <SegmentedControl className="is-compact" aria-label={tr("settings.autoHideIdlePlaybackControls")}
        activeIndex={DELAYS.findIndex(secs => secs === fsIdleSecs)}>
        {DELAYS.map(secs => <Button key={secs} type="button" aria-pressed={fsIdleSecs === secs}
          onClick={() => setFsIdleSecs(secs)}>{secs === 0 ? tr("common.off") : tr("settings.s", secs)}</Button>)}
      </SegmentedControl>
      {fsIdleSecs > 0 && <div className="ios-settings-slider">
        <div className="ios-settings-slider-heading">
          <label htmlFor={id}>{tr("settings.fadeTransparency")}</label>
          <span aria-hidden="true">{idleControlsTransparency}%</span>
        </div>
        <Input id={id} type="range" min={10} max={90} step={1} value={idleControlsTransparency}
          aria-valuetext={`${idleControlsTransparency}%`}
          onChange={event => setIdleControlsTransparency(event.currentTarget.valueAsNumber)}
          className="ios-settings-range" style={rangeFill(idleControlsTransparency)} />
      </div>}
    </div>;
  }

  const subtitle = fsIdleSecs === 0
    ? tr("common.disabled")
    : `${tr("settings.s", fsIdleSecs)} · ${tr("settings.transparencyValue", idleControlsTransparency)}`;

  return <>
    <Button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog"
      className="ios-settings-row text-left pressable">
      <span className="ios-setting-icon" aria-hidden="true"><ICompress size={16} /></span>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-on">{tr("settings.autoHideIdlePlaybackControls")}</div>
        <div className="text-[12px] text-mut truncate">{subtitle}</div>
      </div>
      <IChevR size={15} className="text-mut" />
    </Button>

    {open && (
      <Sheet open={open} onClose={() => setOpen(false)} label={tr("settings.autoHideIdlePlaybackControls")}>
        <div className="flex items-center justify-between gap-3 p-4" style={{ borderBottom: "1px solid var(--ios-edge)" }}>
          <h2 className="m-0 text-[18px] font-bold leading-[1.35] text-on">{tr("settings.autoHideIdlePlaybackControls")}</h2>
        </div>
        <div className="flex flex-col gap-5 p-4">
          <SegmentedControl className="w-full" aria-label={tr("settings.autoHideIdlePlaybackControls")}
            activeIndex={DELAYS.findIndex(secs => secs === fsIdleSecs)}>
            {DELAYS.map(secs => <Button key={secs} type="button" aria-pressed={fsIdleSecs === secs}
              onClick={() => setFsIdleSecs(secs)}>{secs === 0 ? tr("common.off") : tr("settings.s", secs)}</Button>)}
          </SegmentedControl>
          {fsIdleSecs > 0 && <div className="ios-settings-slider">
            <div className="ios-settings-slider-heading ios-settings-slider-heading-inline">
              <label htmlFor={id}>{tr("settings.fadeTransparency")}</label>
              <span aria-hidden="true">{idleControlsTransparency}%</span>
            </div>
            <Input id={id} type="range" min={10} max={90} step={1} value={idleControlsTransparency}
              aria-valuetext={`${idleControlsTransparency}%`}
              onChange={event => setIdleControlsTransparency(event.currentTarget.valueAsNumber)}
              className="ios-settings-range" style={rangeFill(idleControlsTransparency)} />
          </div>}
        </div>
        <div className="flex gap-3 p-4">
          <Button variant="secondary" onClick={() => setOpen(false)} className="flex-1">{tr("common.done")}</Button>
        </div>
      </Sheet>
    )}
  </>;
}
