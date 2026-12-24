import { useEffect, useId, useState, type CSSProperties } from "react";
import { isAndroid, isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { usePreferences } from "../../shared/model/store";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { Modal } from "../../shared/ui/ui";
import { IChevR, ICompress } from "../../shared/ui/icons";

const DELAYS = [0, 3, 5, 10] as const;
const DEFAULT_SECS = 3;
const DEFAULT_TRANSPARENCY = 60;

function rangeFill(transparency: number): CSSProperties {
  return { "--settings-range-fill": `${(transparency - 10) * 100 / 80}%` } as CSSProperties;
}

/**
 * 闲置时自动隐藏控件：
 * - 桌面端：保持原有整行摊开布局（分段按钮 + 滑块）完全不变。
 * - 移动端：居中卡片弹窗（与「跳过头尾」同款 ios-skip-sheet 视觉）——顶栏标题 + 重置胶囊，
 *   分段档位与淡化透明度收在卡片内，底栏取消/保存；草稿态保存后生效。
 *   底层偏好读写与播放器自动隐藏计时逻辑不变。
 */
export default function IdleControlsSetting() {
  const id = useId();
  const { fsIdleSecs, setFsIdleSecs, idleControlsTransparency, setIdleControlsTransparency } = usePreferences();
  const [open, setOpen] = useState(false);
  const [draftSecs, setDraftSecs] = useState(fsIdleSecs);
  const [draftTransparency, setDraftTransparency] = useState(idleControlsTransparency);

  useEffect(() => {
    if (open) {
      setDraftSecs(fsIdleSecs);
      setDraftTransparency(idleControlsTransparency);
    }
  }, [open, fsIdleSecs, idleControlsTransparency]);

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

  const handleReset = () => {
    setDraftSecs(DEFAULT_SECS);
    setDraftTransparency(DEFAULT_TRANSPARENCY);
  };
  const handleSave = () => {
    setFsIdleSecs(draftSecs);
    setIdleControlsTransparency(draftTransparency);
    setOpen(false);
  };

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
      <Modal open={open} onClose={() => setOpen(false)} label={tr("settings.autoHideIdlePlaybackControls")} className="ios-skip-sheet" width={360}>
        <div
          className="ios-skip-sheet-head flex items-center justify-between gap-3 p-3.5"
          style={isAndroid ? undefined : { borderBottom: "1px solid var(--ios-edge)" }}
        >
          <h2 className="m-0 text-[18px] font-bold leading-[1.35] text-on">{tr("settings.autoHideIdlePlaybackControls")}</h2>
          <Button type="button" variant="secondary" className="ios-skip-reset" onClick={handleReset}>
            {tr("settings.reset")}
          </Button>
        </div>
        <div className="ios-skip-sheet-body flex flex-col gap-4 p-3.5">
          <SegmentedControl className="w-full" aria-label={tr("settings.autoHideIdlePlaybackControls")}
            activeIndex={DELAYS.findIndex(secs => secs === draftSecs)}>
            {DELAYS.map(secs => <Button key={secs} type="button" aria-pressed={draftSecs === secs}
              onClick={() => setDraftSecs(secs)}>{secs === 0 ? tr("common.off") : tr("settings.s", secs)}</Button>)}
          </SegmentedControl>
          {draftSecs > 0 && <div className="ios-settings-slider">
            <div className="ios-settings-slider-heading ios-settings-slider-heading-inline">
              <label htmlFor={id}>{tr("settings.fadeTransparency")}</label>
              <span aria-hidden="true">{draftTransparency}%</span>
            </div>
            <Input id={id} type="range" min={10} max={90} step={1} value={draftTransparency}
              aria-valuetext={`${draftTransparency}%`}
              onChange={event => setDraftTransparency(event.currentTarget.valueAsNumber)}
              className="ios-settings-range" style={rangeFill(draftTransparency)} />
          </div>}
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
  </>;
}
